import { Router, Request, Response } from 'express';
import { query, queryOne, transaction } from '../db/index.js';
import { authenticate, requireHR, isHRTier } from '../middleware/auth.js';
import { InterviewRound } from '../types/index.js';
import { createInterviewCalendarEvent } from '../services/calendarService.js';
import { sendAssignmentEmail } from '../services/gmailService.js';
import { FEEDBACK_DUE_ACTION_TYPES, NOT_SCHEDULED_ACTION_TYPES, STAGE_SLA_ACTION_TYPES } from '../jobs/slaChecker.js';
import { STAGE_ORDER } from '../types/index.js';
import { getSlaHours } from './applications.js';
import { assertRoleVisible, hiddenRoleIdsOf } from '../utils/roleAccess.js';
import { loadRestrictedRoles, RoleAccessUnavailableError } from '../services/roleAccess.js';

const router = Router();
router.use(authenticate);

// ─── GET /api/interviews?application_id=A001 ─────────────────────────────────
router.get('/', async (req: Request, res: Response) => {
  const { application_id } = req.query;
  if (!application_id) { res.status(400).json({ error: 'application_id required' }); return; }

  // An application on a role the caller may not see answers exactly like an application that does not exist: no rounds. (This
  // route has never 404'd for an unknown id, so the hidden answer is the same empty list, decided by the same single statement.)
  const hidden = hiddenRoleIdsOf(req);
  const rounds = hidden.length
    ? await query<InterviewRound>(
        `SELECT * FROM interview_rounds
         WHERE application_id=$1
           AND NOT EXISTS (SELECT 1 FROM applications ha WHERE ha.id = interview_rounds.application_id AND COALESCE(ha.role_id, '') = ANY($2::text[]))
         ORDER BY round_number`,
        [application_id, hidden]
      )
    : await query<InterviewRound>(
        'SELECT * FROM interview_rounds WHERE application_id=$1 ORDER BY round_number',
        [application_id]
      );
  res.json({ rounds });
});

// ─── POST /api/interviews — create / schedule a round ────────────────────────
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Shared by both the initial send (POST / on round creation) and the retry
// path (POST /:id/assignment-send, which now only fires for a round that
// never sent successfully) — so the send-attempt/state-update/activity-log
// logic exists exactly once. Never throws; always resolves to a status the
// caller can surface, same graceful-degradation contract as Calendar sync.
const NO_EMAIL_MESSAGE = 'Candidate has no email on file.';

// ─── Restricted roles (roles.is_restricted / role_access) ────────────────────────────────────────────────────────────────
/** The role an application is on (null: no such application, or none set). */
async function roleIdOfApplication(applicationId: string): Promise<string | null> {
  const row = await queryOne<{ role_id: string | null }>('SELECT role_id FROM applications WHERE id=$1', [applicationId]);
  return row?.role_id ?? null;
}

/**
 * A by-round route: the round's application's role must be one the caller may see, else the SAME 404 as an unknown round, before
 * any write or side effect and before any persona rule (so a 403 can never confirm the round exists). Persona, and the
 * "feedback is open to any persona on a round with no interviewers listed" rule, never lift it: only the allow-list does.
 * Costs a query only for a caller who has hidden roles at all.
 */
async function roundVisibleToCaller(req: Request, res: Response, applicationId: string): Promise<boolean> {
  if (!hiddenRoleIdsOf(req).length) return true;
  return assertRoleVisible(req, res, await roleIdOfApplication(applicationId), 'round');
}

/**
 * For a RESTRICTED role, every interviewer and every cc must be an active person on its allow-list: a Calendar invite or an
 * assignment e-mail names the role and the candidate, so sending one to anyone else would hand them what the restriction hides.
 * Called only by a caller who may already see the role (the 404 guard runs first). Sends the response and returns { ok: false }
 * when a recipient is off the list or the lookup fails (503, fail closed); `restricted` tells the caller the role is restricted
 * (the shared hr@ inbox is then not added to a Calendar invite). Not restricted: { ok: true, restricted: false }, nothing queried.
 */
async function checkRestrictedRecipients(res: Response, roleId: string | null, emails: string[]): Promise<{ ok: boolean; restricted: boolean }> {
  if (!roleId) return { ok: true, restricted: false };
  try {
    const role = (await loadRestrictedRoles()).find(r => r.id === roleId);
    if (!role) return { ok: true, restricted: false };
    const allowedEmails = new Set<string>();
    if (role.allowed.length) {
      const rows = await query<{ email: string | null }>(
        'SELECT lower(email) AS email FROM users WHERE id = ANY($1::uuid[]) AND is_active = true', [role.allowed]
      );
      for (const r of rows) if (r.email) allowedEmails.add(r.email.trim().toLowerCase());
    }
    const off = emails.find(e => !allowedEmails.has(e.trim().toLowerCase()));
    if (off !== undefined) {
      res.status(400).json({ error: `"${off}" is not on the access list for this role, so it cannot be invited or copied.` });
      return { ok: false, restricted: true };
    }
    return { ok: true, restricted: true };
  } catch (err) {
    if (err instanceof RoleAccessUnavailableError) { res.status(503).json({ error: 'Could not verify role access' }); return { ok: false, restricted: true }; }
    throw err;
  }
}

async function attemptAssignmentEmail(
  round: InterviewRound,
  app: { candidate_email: string | null; candidate_name: string; role_title: string },
  fields: { mail_body_content: string; cc?: string[]; assignment_link: string; supporting_documentation?: string },
  user: { userId: string; name: string }
): Promise<{ sent: boolean; error?: string }> {
  const app2 = await queryOne<{ candidate_id: string; role_id: string }>(
    'SELECT candidate_id, role_id FROM applications WHERE id=$1', [round.application_id]
  );

  // A blank or whitespace-only address counts as none. One message is used
  // for the stored column, the activity log and the response, so the three
  // never disagree; a failed send writes the same "Assignment Email Failed"
  // row.
  if (!app.candidate_email || !app.candidate_email.trim()) {
    await query(
      `UPDATE interview_rounds SET assignment_email_error=$1, updated_at=NOW() WHERE id=$2`,
      [NO_EMAIL_MESSAGE, round.id]
    );
    round.assignment_email_error = NO_EMAIL_MESSAGE;
    await query(
      `INSERT INTO activity_log (application_id, candidate_id, role_id, event_type, event_detail, new_value, performed_by, performed_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [round.application_id, app2?.candidate_id, app2?.role_id,
       'Assignment Email Failed', NO_EMAIL_MESSAGE, null, user.userId, user.name]
    );
    return { sent: false, error: NO_EMAIL_MESSAGE };
  }

  const subject = `DigitalPaani ${app.role_title} Assignment - ${app.candidate_name}`;
  const text = `${fields.mail_body_content}\n\nAssignment Link: ${fields.assignment_link}` +
    (fields.supporting_documentation ? `\nSupporting Documentation: ${fields.supporting_documentation}` : '');

  try {
    await sendAssignmentEmail({ to: app.candidate_email, cc: fields.cc, subject, text });
    const deadline = new Date(Date.now() + 60 * 60 * 1000 * 60); // 60 hours, same as before
    await query(
      `UPDATE interview_rounds SET assignment_send_date=NOW(), assignment_deadline=$1, assignment_email_error=NULL, updated_at=NOW() WHERE id=$2`,
      [deadline.toISOString(), round.id]
    );
    // Keep the caller's in-memory round in sync with what was just persisted
    // — mirrors createInterviewCalendarEvent's callers patching
    // calendar_event_id/calendar_event_link on success, so the immediate
    // HTTP response reflects the send rather than the pre-send row.
    round.assignment_send_date = new Date().toISOString();
    round.assignment_deadline = deadline.toISOString();
    round.assignment_email_error = undefined;
    // The send just set assignment_send_date, so "Assignment Not Sent" no
    // longer applies — resolve it now rather than waiting for the next
    // SLA-check pass.
    await query(
      `UPDATE pending_actions SET resolved=true, resolved_at=NOW()
       WHERE application_id=$1 AND action_type='Assignment Not Sent' AND resolved=false`,
      [round.application_id]
    );
    await query(
      `UPDATE applications SET sla_breach=false WHERE id=$1 AND sla_breach=true`,
      [round.application_id]
    );
    await query(
      `INSERT INTO activity_log (application_id, candidate_id, role_id, event_type, event_detail, new_value, performed_by, performed_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [round.application_id, app2?.candidate_id, app2?.role_id,
       'Assignment Email Sent',
       `Sent to ${app.candidate_email}${fields.cc?.length ? ` (cc: ${fields.cc.join(', ')})` : ''}`,
       deadline.toISOString(), user.userId, user.name]
    );
    return { sent: true };
  } catch (err) {
    const message = (err as Error).message;
    console.error(`[Gmail] Failed to send assignment email for round ${round.id}:`, message);
    await query(
      `UPDATE interview_rounds SET assignment_email_error=$1, updated_at=NOW() WHERE id=$2`,
      [message.slice(0, 500), round.id]
    );
    round.assignment_email_error = message.slice(0, 500);
    await query(
      `INSERT INTO activity_log (application_id, candidate_id, role_id, event_type, event_detail, new_value, performed_by, performed_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [round.application_id, app2?.candidate_id, app2?.role_id,
       'Assignment Email Failed', message.slice(0, 500), null, user.userId, user.name]
    );
    return { sent: false, error: 'Assignment round saved, but the email failed to send — you can retry from the round row.' };
  }
}

router.post('/', requireHR, async (req: Request, res: Response) => {
  const {
    application_id, round_name, round_type = 'Standard',
    round_number, interviewer_emails, scheduled_date,
    interview_mode = 'Video', focus_areas, duration_minutes = 60,
    mail_body_content, cc, assignment_link, supporting_documentation,
  } = req.body;

  if (!application_id || !round_name) {
    res.status(400).json({ error: 'application_id and round_name required' });
    return;
  }

  if (interviewer_emails != null) {
    if (!Array.isArray(interviewer_emails) || !interviewer_emails.every((e: unknown) => typeof e === 'string')) {
      res.status(400).json({ error: 'interviewer_emails must be an array of strings' });
      return;
    }
    const invalid = interviewer_emails.find((e: string) => !EMAIL_RE.test(e));
    if (invalid) { res.status(400).json({ error: `"${invalid}" is not a valid email address` }); return; }
  }

  // Assignment rounds are created exclusively through the "Send Assignment"
  // form now — there's no other way to create one, so these are required at
  // creation time rather than left to a later separate send step.
  if (round_type === 'Assignment') {
    if (!mail_body_content || !assignment_link) {
      res.status(400).json({ error: 'mail_body_content and assignment_link are required for Assignment rounds' });
      return;
    }
    if (cc != null) {
      if (!Array.isArray(cc) || !cc.every((e: unknown) => typeof e === 'string')) {
        res.status(400).json({ error: 'cc must be an array of strings' });
        return;
      }
      const invalidCc = cc.find((e: string) => !EMAIL_RE.test(e));
      if (invalidCc) { res.status(400).json({ error: `"${invalidCc}" is not a valid email address` }); return; }
    }
  }

  const app = await queryOne<{ candidate_id: string; role_id: string; candidate_name: string; candidate_email: string | null; role_title: string; candidate_resume_link: string | null }>(
    `SELECT a.candidate_id, a.role_id, c.full_name AS candidate_name, c.email AS candidate_email,
            r.title AS role_title, c.resume_drive_link AS candidate_resume_link
     FROM applications a
     JOIN candidates c ON c.id = a.candidate_id
     JOIN roles r ON r.id = a.role_id
     WHERE a.id = $1`,
    [application_id]
  );
  if (!app) { res.status(404).json({ error: 'Application not found' }); return; }
  // A hidden role answers exactly like an unknown application, before the round is written and before any Calendar/Gmail call.
  if (!assertRoleVisible(req, res, app.role_id, 'application')) return;
  // A restricted role: only people on its allow-list may be invited or copied (checked before anything is written or sent).
  const recipients = await checkRestrictedRecipients(
    res, app.role_id,
    [...(Array.isArray(interviewer_emails) ? interviewer_emails : []), ...(round_type === 'Assignment' && Array.isArray(cc) ? cc : [])]
  );
  if (!recipients.ok) return;

  const round = await transaction(async (client) => {
    const r = await client.query(
      `INSERT INTO interview_rounds
         (application_id, round_name, round_type, round_number,
          interviewer_emails, scheduled_date, interview_mode, focus_areas, duration_minutes,
          assignment_mail_body, assignment_cc, assignment_link, assignment_supporting_docs)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [application_id, round_name, round_type,
       round_number || 1, interviewer_emails || null, scheduled_date, interview_mode,
       focus_areas || [], duration_minutes,
       mail_body_content || null, cc || null, assignment_link || null, supporting_documentation || null]
    );

    // Stage no longer auto-advances here — the application must already be
    // sitting in the correct stage (Interview Round 1/2, Founders Round, or
    // Assignment Round) for this button to have been reachable at all, via
    // POST /applications/:id/stage, which already owns stage_entry_time and
    // sla_hours. Scheduling a round is purely additive.

    // A Standard round created WITH a real scheduled_date resolves whichever
    // "Not Scheduled" breach applied (mutually exclusive by construction, so
    // resolving the whole family is safe). A round left "TBD" (no
    // scheduled_date) doesn't count as actioned yet — nothing to resolve.
    // 'Schedule interview' (applications.ts, raised for HR on reaching
    // recruiter_screening_status='HM Shortlisted', always "Round 1" by
    // description) rides along here too (2026-09-09) — it previously had no
    // resolve path here at all, so it stayed open forever the moment
    // scheduling actually happened. Resolving it whenever ANY Standard round
    // gets scheduled is safe for the same "whole family" reasoning: by the
    // time Round 2/Founders is scheduled, Round 1 must already be done.
    if (round_type === 'Standard' && scheduled_date) {
      await client.query(
        `UPDATE pending_actions SET resolved=true, resolved_at=NOW()
         WHERE application_id=$1 AND action_type = ANY($2::text[]) AND resolved=false`,
        [application_id, [...NOT_SCHEDULED_ACTION_TYPES, 'Schedule interview']]
      );
      await client.query(
        `UPDATE applications SET sla_breach=false WHERE id=$1 AND sla_breach=true`,
        [application_id]
      );
    }

    await client.query(
      `INSERT INTO activity_log (application_id, candidate_id, role_id, event_type, event_detail, new_value, performed_by, performed_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [application_id, app.candidate_id, app.role_id,
       'Interview Round Scheduled', `${round_name} scheduled for ${scheduled_date || 'TBD'}`,
       JSON.stringify({ round: round_name, interviewer_emails: interviewer_emails || null }),
       req.user!.userId, req.user!.name]
    );

    return r.rows[0] as InterviewRound;
  });

  // Synchronous, gracefully-degrading Calendar sync — deliberately not async
  // fire-and-forget like ResumeIQ. A missing ResumeIQ score still degrades to
  // a usable profile-only result; a failed calendar invite means the
  // interviewer never finds out about the meeting at all (the invite email
  // IS the notification), so HR needs to know immediately, not silently.
  // Only attempted for Standard rounds with an actual date + attendees —
  // Assignment rounds have no meeting to put on a calendar.
  let calendar: { synced: boolean; event_link?: string; error?: string } | undefined;

  if (
    round.round_type === 'Standard' && round.scheduled_date &&
    Array.isArray(round.interviewer_emails) && round.interviewer_emails.length > 0
  ) {
    // The organizer's own calendar is already blocked without being listed
    // here — the event is inserted directly onto their primary calendar via
    // impersonation (calendarService.ts's calendarId: 'primary'), so they're
    // the owner, not just an invitee. Attendees are everyone else who needs
    // their time held: interviewers, the candidate, and HR (always cc'd on
    // every interview invite regardless of who scheduled it). Deduped via
    // Set in case one of those addresses happens to already be hr@'s own.
    const attendees = [...new Set([
      ...round.interviewer_emails!,
      ...(app.candidate_email ? [app.candidate_email] : []),
      // The shared HR inbox is always copied on an interview invite — except for a restricted role, whose invite names the role and
      // the candidate: that mailbox is not on its allow-list.
      ...(recipients.restricted ? [] : ['hr@digitalpaani.com']),
    ])];
    try {
      const event = await createInterviewCalendarEvent({
        organizerEmail: req.user!.email,
        attendees,
        summary: `${round.round_name} — ${app.candidate_name} (${app.role_title})`,
        description: `Interview round "${round.round_name}" for ${app.candidate_name}'s application to ${app.role_title}.${app.candidate_resume_link ? `\nCandidate Resume: ${app.candidate_resume_link}` : ''}\nScheduled via DigitalPaani HMS.`,
        startTime: round.scheduled_date,
        durationMinutes: round.duration_minutes ?? 60,
        mode: (round.interview_mode as 'In-person' | 'Video' | 'Phone') || 'Video',
      });
      await query(
        `UPDATE interview_rounds SET calendar_event_id=$1, calendar_event_link=$2, calendar_sync_error=NULL, updated_at=NOW() WHERE id=$3`,
        [event.eventId, event.eventLink, round.id]
      );
      round.calendar_event_id = event.eventId;
      round.calendar_event_link = event.eventLink;
      calendar = { synced: true, event_link: event.eventLink };
    } catch (err) {
      const message = (err as Error).message;
      console.error(`[Calendar] Failed to create event for round ${round.id}:`, message);
      await query(
        `UPDATE interview_rounds SET calendar_sync_error=$1, updated_at=NOW() WHERE id=$2`,
        [message.slice(0, 500), round.id]
      );
      calendar = { synced: false, error: 'Round scheduled, but the calendar invite failed — you may need to notify interviewers manually.' };
    }

    await query(
      `INSERT INTO activity_log (application_id, candidate_id, role_id, event_type, event_detail, new_value, performed_by, performed_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [application_id, app.candidate_id, app.role_id,
       calendar.synced ? 'Calendar Invite Created' : 'Calendar Invite Failed',
       calendar.synced ? `Invite sent to ${attendees.join(', ')}` : calendar.error,
       calendar.synced ? round.calendar_event_link! : null,
       req.user!.userId, req.user!.name]
    );
  } else if (round.round_type === 'Standard') {
    // Standard round created without a scheduled_date and/or
    // interviewer_emails — the block above never ran, so nothing was ever
    // attempted. Previously this left `calendar` undefined in the response
    // (the frontend's `if (res.data.calendar)` toast never fired) and
    // calendar_sync_error null on the row (indistinguishable from "synced
    // fine"), so a round could show as "scheduled" with genuinely no
    // calendar invite sent and zero indication why. Surfaced explicitly
    // now, same shape as a real sync failure, so it's never silent again.
    const missing = [
      !round.scheduled_date && 'a scheduled date/time',
      (!Array.isArray(round.interviewer_emails) || round.interviewer_emails.length === 0) && 'interviewer emails',
    ].filter(Boolean).join(' and ');
    const message = `No calendar invite was sent — this round has no ${missing} set.`;
    await query(
      `UPDATE interview_rounds SET calendar_sync_error=$1, updated_at=NOW() WHERE id=$2`,
      [message, round.id]
    );
    calendar = { synced: false, error: message };
  }

  // Same synchronous, gracefully-degrading pattern as Calendar sync above —
  // the round is already committed, so a failed send is surfaced via
  // assignment_email_error rather than failing the whole request.
  let email: { sent: boolean; error?: string } | undefined;
  if (round.round_type === 'Assignment') {
    email = await attemptAssignmentEmail(
      round, app,
      { mail_body_content, cc: cc || undefined, assignment_link, supporting_documentation },
      req.user!
    );
  }

  res.status(201).json({ round, calendar, email });
});

// ─── PATCH /api/interviews/:id/feedback — submit feedback ────────────────────
router.patch('/:id/feedback', async (req: Request, res: Response) => {
  const round = await queryOne<InterviewRound>(
    'SELECT * FROM interview_rounds WHERE id=$1', [req.params.id]
  );
  if (!round) { res.status(404).json({ error: 'Round not found' }); return; }
  // A round of a hidden role is a round that does not exist — before the persona rule below, which (open to any persona on a
  // round with nobody listed) would otherwise let a non-allowed user write to it, and before its 403 could confirm it exists.
  if (!(await roundVisibleToCaller(req, res, round.application_id))) return;

  // HR-tier can submit feedback for any round (e.g. relaying scores given
  // verbally by someone else). Everyone else is restricted to rounds they're
  // actually listed on — but only when someone WAS specifically assigned;
  // a round with no interviewer_emails at all (Assignment rounds, or a
  // Standard round nobody was assigned to) has no owner to check against,
  // so it stays open to any persona.
  const persona = req.user!.persona;
  if (!isHRTier(persona)) {
    const assigned = Array.isArray(round.interviewer_emails) && round.interviewer_emails.length > 0;
    if (assigned && !round.interviewer_emails!.some(e => e.toLowerCase() === req.user!.email.toLowerCase())) {
      res.status(403).json({ error: 'You are not an assigned interviewer for this round.' });
      return;
    }
  }

  const isAssignment = round.round_type === 'Assignment';

  const {
    eval_areas_assessed, scores_per_area, confidence_level,
    overall_assessment, strengths_observed, key_concerns,
    unresolved_questions, suggested_probe_areas, round_recommendation, notes,
  } = req.body;
  const {
    assignment_outcome, score_technical_accuracy, score_problem_solving,
    score_clarity, score_practical_thinking, score_completeness, assignment_notes,
  } = req.body;

  // A submission must say SOMETHING. An empty body used to be accepted: it marked the round Submitted with every field NULL, which also
  // resolved the overdue-feedback breach, so a stray or scripted PATCH silenced the SLA with no feedback on record. "Something" is judged on the
  // fields this round type actually stores: the assignment outcome/scores/notes for an Assignment round, the form's fields for any other.
  const filled = (v: unknown): boolean =>
    v === undefined || v === null ? false
    : typeof v === 'string' ? v.trim() !== ''
    : Array.isArray(v) ? v.some(filled)
    : typeof v === 'object' ? Object.keys(v as object).length > 0
    : true;
  const submitted = isAssignment
    ? [assignment_outcome, score_technical_accuracy, score_problem_solving, score_clarity, score_practical_thinking, score_completeness, assignment_notes]
    : [eval_areas_assessed, scores_per_area, confidence_level, overall_assessment, strengths_observed, key_concerns,
       unresolved_questions, suggested_probe_areas, round_recommendation, notes];
  if (!submitted.some(filled)) {
    res.status(400).json({ error: 'Feedback is empty: fill in at least one field before submitting.' });
    return;
  }

  // Scores are 1-5 (the assignment columns carry a CHECK for it; the per-area scores live in JSONB and carried none, so a 99 used to be
  // averaged in and could trip the "above 2.5" auto-advance). Refuse anything else here, before it is stored or acted on.
  const outOfScale = (v: unknown) => typeof v !== 'number' || !Number.isFinite(v) || v < 1 || v > 5;
  if (scores_per_area !== undefined && scores_per_area !== null) {
    if (typeof scores_per_area !== 'object' || Array.isArray(scores_per_area) || Object.values(scores_per_area).some(outOfScale)) {
      res.status(400).json({ error: 'scores_per_area must map each area to a number from 1 to 5.' });
      return;
    }
  }
  for (const [name, v] of Object.entries({ score_technical_accuracy, score_problem_solving, score_clarity, score_practical_thinking, score_completeness })) {
    if (v !== undefined && v !== null && (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 5)) {
      res.status(400).json({ error: `${name} must be a whole number from 1 to 5.` });
      return;
    }
  }

  // Compute weighted average (Standard rounds)
  let overall_round_score: number | null = null;
  if (scores_per_area && typeof scores_per_area === 'object') {
    const vals = Object.values(scores_per_area) as number[];
    overall_round_score = vals.length > 0
      ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10
      : null;
  }

  // Weighted rubric total (Assignment rounds) — Technical Accuracy 40% /
  // Problem Solving 25% / Clarity & Structure 15% / Practical Thinking 10%
  // / Completeness 10%, per PRD §12. Only computed once all 5 are in.
  let assignment_overall_score: number | null = null;
  if (isAssignment && [score_technical_accuracy, score_problem_solving, score_clarity,
      score_practical_thinking, score_completeness].every(v => v != null)) {
    assignment_overall_score = Math.round((
      score_technical_accuracy * 0.4 + score_problem_solving * 0.25 +
      score_clarity * 0.15 + score_practical_thinking * 0.10 + score_completeness * 0.10
    ) * 10) / 10;
  }

  await transaction(async (client) => {
    if (isAssignment) {
      await client.query(
        `UPDATE interview_rounds SET
           assignment_outcome=$1, score_technical_accuracy=$2, score_problem_solving=$3,
           score_clarity=$4, score_practical_thinking=$5, score_completeness=$6,
           assignment_overall_score=$7, assignment_notes=$8,
           feedback_status='Submitted', feedback_submitted_at=NOW(),
           entered_by=$9, updated_at=NOW()
         WHERE id=$10`,
        [assignment_outcome, score_technical_accuracy, score_problem_solving,
         score_clarity, score_practical_thinking, score_completeness,
         assignment_overall_score, assignment_notes,
         req.user!.userId, req.params.id]
      );
    } else {
      await client.query(
        `UPDATE interview_rounds SET
           eval_areas_assessed=$1, scores_per_area=$2, overall_round_score=$3,
           confidence_level=$4, overall_assessment=$5, strengths_observed=$6,
           key_concerns=$7, unresolved_questions=$8, suggested_probe_areas=$9,
           round_recommendation=$10, notes=$11,
           feedback_status='Submitted', feedback_submitted_at=NOW(),
           entered_by=$12, updated_at=NOW()
         WHERE id=$13`,
        [eval_areas_assessed, JSON.stringify(scores_per_area), overall_round_score,
         confidence_level, overall_assessment, strengths_observed, key_concerns,
         unresolved_questions, suggested_probe_areas, round_recommendation, notes,
         req.user!.userId, req.params.id]
      );
    }

    // Resolve whichever feedback-due breach applied to this round (mutually
    // exclusive by construction, so resolving the whole family is safe — at
    // most one was ever open for this application).
    await client.query(
      `UPDATE pending_actions SET resolved=true, resolved_at=NOW()
       WHERE application_id=$1 AND action_type = ANY($2::text[]) AND resolved=false`,
      [round.application_id, FEEDBACK_DUE_ACTION_TYPES]
    );
    await client.query(
      `UPDATE applications SET sla_breach=false WHERE id=$1 AND sla_breach=true`,
      [round.application_id]
    );

    const app = await client.query(
      'SELECT candidate_id, role_id FROM applications WHERE id=$1',
      [round.application_id]
    );

    if (isAssignment) {
      await client.query(
        `INSERT INTO activity_log (application_id, candidate_id, role_id, event_type, event_detail, new_value, performed_by, performed_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [round.application_id, app.rows[0]?.candidate_id, app.rows[0]?.role_id,
         'Assignment Evaluated',
         `${round.round_name}: ${assignment_outcome || ''} (score: ${assignment_overall_score ?? '—'}/5)`,
         assignment_outcome, req.user!.userId, req.user!.name]
      );
    } else {
      await client.query(
        `INSERT INTO activity_log (application_id, candidate_id, role_id, event_type, event_detail, new_value, performed_by, performed_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [round.application_id, app.rows[0]?.candidate_id, app.rows[0]?.role_id,
         'Interview Feedback Submitted',
         `${round.round_name}: ${overall_assessment || ''} (score: ${overall_round_score ?? '—'})`,
         round_recommendation, req.user!.userId, req.user!.name]
      );
    }
  });

  const updated = await queryOne<InterviewRound>(
    'SELECT * FROM interview_rounds WHERE id=$1', [req.params.id]
  );

  // Auto-advance on positive feedback (CEO directive, 2026-08-29) — reduces
  // friction in moving candidates along: whoever submits it, a genuinely
  // positive result no longer needs a separate manual stage-advance click.
  // "Positive" maps to round_recommendation for Standard rounds (Proceed /
  // Proceed with Concerns — Assignment rounds have no equivalent
  // "with concerns" value, so assignment_outcome's one positive value
  // stands in for both) combined with the average score exceeding the
  // 2.5 midpoint of the 1-5 rubric scale both round shapes use. Only fires
  // when the application is still sitting at the exact stage this
  // round belongs to (Interview Round 1/2, Assignment Round, Founders
  // Round) and still Active — feedback submitted late, after the
  // application already moved on some other way, is a no-op here, not a
  // surprise jump.
  const isPositiveEnough = isAssignment
    ? assignment_outcome === 'Approved for Next Round' && assignment_overall_score != null && assignment_overall_score > 2.5
    : (round_recommendation === 'Proceed' || round_recommendation === 'Proceed with Concerns')
      && overall_round_score != null && overall_round_score > 2.5;

  let autoAdvanced: { from: string; to: string } | null = null;
  if (isPositiveEnough) {
    const TRIGGER_STAGES = ['Interview Round 1', 'Interview Round 2', 'Assignment Round', 'Founders Round'];
    const app = await queryOne<{ stage: string; status: string; candidate_id: string; role_id: string; ai_fit_score: number | null }>(
      'SELECT stage, status, candidate_id, role_id, ai_fit_score FROM applications WHERE id=$1',
      [round.application_id]
    );
    const nextStage = app && TRIGGER_STAGES.includes(app.stage) ? STAGE_ORDER[STAGE_ORDER.indexOf(app.stage) + 1] : null;

    if (app && app.status === 'Active' && nextStage) {
      const slaHours = getSlaHours(nextStage, app.ai_fit_score);
      await transaction(async (client) => {
        await client.query(
          `UPDATE applications SET stage=$1, stage_entry_time=NOW(), sla_hours=$2, sla_breach=false, last_updated=NOW() WHERE id=$3`,
          [nextStage, slaHours, round.application_id]
        );
        await client.query(
          `UPDATE pending_actions SET resolved=true, resolved_at=NOW()
           WHERE application_id=$1 AND resolved=false AND action_type = ANY($2::text[])`,
          [round.application_id, STAGE_SLA_ACTION_TYPES]
        );
        await client.query(
          `INSERT INTO activity_log (application_id, candidate_id, role_id, event_type, event_detail, old_value, new_value, performed_by, performed_by_name)
           VALUES ($1,$2,$3,'Stage Changed',$4,$5,$6,$7,$8)`,
          [round.application_id, app.candidate_id, app.role_id,
           `Auto-advanced to ${nextStage} — positive feedback on ${round.round_name}`,
           app.stage, nextStage, req.user!.userId, req.user!.name]
        );
      });
      autoAdvanced = { from: app.stage, to: nextStage };
    }
  }

  res.json({ round: updated, auto_advanced: autoAdvanced });
});

// ─── POST /api/interviews/:id/assignment-send — retry a failed send ──────────
// The only way this route is reachable from the UI now: the per-round
// button only shows while assignment_send_date is still null (never sent
// successfully — see attemptAssignmentEmail). No longer accepts
// assignment_repo_id / picks from the Assignment Repo library — that's no
// longer wired into this flow (decision: use roles.approval_summary_link
// instead). Accepts the same 4 fields as round creation, re-attempts the
// send, and overwrites the round's persisted values with this attempt's.
router.post('/:id/assignment-send', requireHR, async (req: Request, res: Response) => {
  const { mail_body_content, cc, assignment_link, supporting_documentation } = req.body;

  if (!mail_body_content || !assignment_link) {
    res.status(400).json({ error: 'mail_body_content and assignment_link are required' });
    return;
  }
  if (cc != null) {
    if (!Array.isArray(cc) || !cc.every((e: unknown) => typeof e === 'string')) {
      res.status(400).json({ error: 'cc must be an array of strings' });
      return;
    }
    const invalidCc = cc.find((e: string) => !EMAIL_RE.test(e));
    if (invalidCc) { res.status(400).json({ error: `"${invalidCc}" is not a valid email address` }); return; }
  }

  const round = await queryOne<InterviewRound>(
    'SELECT * FROM interview_rounds WHERE id=$1', [req.params.id]
  );
  if (!round) { res.status(404).json({ error: 'Round not found' }); return; }
  // Hidden role: same 404 as an unknown round, before the Assignment check, the e-mail or any write. A restricted role: the cc must
  // be on its allow-list.
  const sendRoleId = await roleIdOfApplication(round.application_id);
  if (!assertRoleVisible(req, res, sendRoleId, 'round')) return;
  if (!(await checkRestrictedRecipients(res, sendRoleId, Array.isArray(cc) ? cc : [])).ok) return;
  if (round.round_type !== 'Assignment') {
    res.status(400).json({ error: 'This round is not configured as an Assignment round' });
    return;
  }

  const app = await queryOne<{ candidate_name: string; candidate_email: string | null; role_title: string }>(
    `SELECT c.full_name AS candidate_name, c.email AS candidate_email, r.title AS role_title
     FROM applications a JOIN candidates c ON c.id = a.candidate_id JOIN roles r ON r.id = a.role_id
     WHERE a.id = $1`,
    [round.application_id]
  );
  if (!app) { res.status(404).json({ error: 'Application not found' }); return; }

  await query(
    `UPDATE interview_rounds SET
       assignment_mail_body=$1, assignment_cc=$2, assignment_link=$3, assignment_supporting_docs=$4, updated_at=NOW()
     WHERE id=$5`,
    [mail_body_content, cc || null, assignment_link, supporting_documentation || null, req.params.id]
  );

  const email = await attemptAssignmentEmail(
    round, app,
    { mail_body_content, cc: cc || undefined, assignment_link, supporting_documentation },
    req.user!
  );

  const updated = await queryOne<InterviewRound>('SELECT * FROM interview_rounds WHERE id=$1', [req.params.id]);
  res.json({ round: updated, email });
});

// ─── POST /api/interviews/:id/assignment-submit ───────────────────────────────
router.post('/:id/assignment-submit', requireHR, async (req: Request, res: Response) => {
  const { submission_link } = req.body;
  if (!submission_link) { res.status(400).json({ error: 'submission_link required' }); return; }

  const round = await queryOne<InterviewRound>('SELECT * FROM interview_rounds WHERE id=$1', [req.params.id]);
  if (!round) { res.status(404).json({ error: 'Round not found' }); return; }
  if (!(await roundVisibleToCaller(req, res, round.application_id))) return;     // hidden role = unknown round, before any write
  if (round.round_type !== 'Assignment') {
    res.status(400).json({ error: 'This round is not configured as an Assignment round' });
    return;
  }

  await transaction(async (client) => {
    await client.query(
      `UPDATE interview_rounds SET assignment_submission_date=NOW(), assignment_submission_link=$1, updated_at=NOW() WHERE id=$2`,
      [submission_link, req.params.id]
    );
    await client.query(
      `UPDATE applications SET assignment_submission_link=$1, last_updated=NOW() WHERE id=$2`,
      [submission_link, round.application_id]
    );
    const app = await client.query('SELECT candidate_id, role_id FROM applications WHERE id=$1', [round.application_id]);
    await client.query(
      `INSERT INTO activity_log (application_id, candidate_id, role_id, event_type, event_detail, new_value, performed_by, performed_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [round.application_id, app.rows[0]?.candidate_id, app.rows[0]?.role_id,
       'Assignment Submitted', 'Submission received', submission_link, req.user!.userId, req.user!.name]
    );
  });

  res.json({ success: true });
});

export default router;
