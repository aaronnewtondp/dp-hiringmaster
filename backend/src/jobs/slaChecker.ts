import { query, queryOne, transaction } from '../db/index.js';
import { Priority, SLA_HOURS } from '../types/index.js';
import { computeAging } from '../utils/aging.js';
import { notRestrictedSql } from '../utils/roleAccess.js';

const CHECK_NAMES = [
  'resolveOrphanedActions', 'resolveStaleStageActionTypes', 'resolveUnknownActionTypes',
  'checkFlatStageBreaches', 'checkNotYetActioned', 'checkFeedbackDue', 'checkAssignmentDeadlines',
  'checkRoleAging', 'checkJoiningRisk',
] as const;

// ─── Main SLA check — called by the compute-on-read sweep (dashboard.ts) and Vercel Cron ───────────────────
export async function runSlaCheck(): Promise<void> {
  const start = Date.now();
  console.log(`[SLA] Running check at ${new Date().toISOString()}`);

  // Promise.allSettled, not Promise.all — these 9 checks are independent and
  // each does its own real DB writes (not one shared transaction), so one
  // throwing must not abandon whichever siblings are still mid-write. With
  // Promise.all, dashboard.ts's maybeRunSlaCheck() catches the immediate
  // rejection and returns while those siblings keep running detached; on
  // Vercel the HTTP response going out right after makes the whole
  // serverless function eligible for teardown before they finish — the
  // exact "no fire-and-forget on Vercel" bug class documented at the top of
  // this file's own CLAUDE.md entry, just one level deeper (inside a
  // function that's itself already correctly awaited).
  const settled = await Promise.allSettled([
    resolveOrphanedActions(),
    resolveStaleStageActionTypes(),
    resolveUnknownActionTypes(),
    checkFlatStageBreaches(),
    checkNotYetActioned(),
    checkFeedbackDue(),
    checkAssignmentDeadlines(),
    checkRoleAging(),
    checkJoiningRisk(),
  ]);
  settled.forEach((result, i) => {
    if (result.status === 'rejected') {
      console.error(`[SLA] ${CHECK_NAMES[i]} failed:`, result.reason);
    }
  });

  console.log(`[SLA] Check complete in ${Date.now() - start}ms`);
}

// ─── 0. Safety net: resolve any application-linked pending_actions left
// dangling by an application that's no longer Active (rejected, withdrawn,
// on hold, or joined). The breach checks below already guard against the
// specific race that causes this going forward, but this sweep also covers
// any other path that creates the same kind of orphan, and cleans up
// whatever already exists. Role-level actions ('Role aging alert') and the
// compensation-change flag have no application_id, so the join here never
// touches them.
async function resolveOrphanedActions(): Promise<void> {
  await query(`
    UPDATE pending_actions pa
    SET resolved = true, resolved_at = NOW()
    FROM applications a
    WHERE pa.application_id = a.id
      AND pa.resolved = false
      AND a.status <> 'Active'
  `);
}

// ─── Breach engine — stage/breach-type table ─────────────────────────────────
// Every check below only ever considers status='Active' applications. Each
// stage's breach-type set is exhaustive and mutually exclusive by
// construction — "Idle Candidate" only ever appears for a stage with no
// other breach type defined for it, never as a runtime fallback race.
export const BREACH_IDLE_HOURS = 48;
export const BREACH_STANDARD_HOURS = 48;              // Applied / Not-Scheduled / Feedback-Due
export const BREACH_ASSIGNMENT_FEEDBACK_HOURS = 96;

// Hiring SOP v2.1 (2026-09-18): a high-scored candidate (ai_fit_score >= 75)
// gets the standard 48h SLA halved to 24h at five named stages — Applied
// and Screened, Interview Round 1/2, Founders Round, Assignment Round —
// both the HR-facing "not yet actioned" side and the Hiring-Manager-facing
// "feedback due" side. Wired per call site below (checkFlatStageBreaches'
// 'Resume Shortlist Pending' branch, checkNotYetActioned unconditionally,
// FEEDBACK_DUE_STAGES' scoreTiered flag), not one shared list, since each
// site already has its own actionType/stage filtering. A lower/unscored
// candidate keeps the standard 48h. Deliberately does NOT touch
// BREACH_IDLE_HOURS (Idle Candidate) or BREACH_ASSIGNMENT_FEEDBACK_HOURS
// (Assignment Feedback Due, 96h) — the SOP frames this as "48h -> 24h" for
// five named stages, not a general halving of every threshold.
export const HIGH_SCORE_THRESHOLD = 75;
export const BREACH_HIGH_SCORE_HOURS = 24;

export function tieredStandardHours(aiFitScore: number | null): number {
  return aiFitScore != null && aiFitScore >= HIGH_SCORE_THRESHOLD ? BREACH_HIGH_SCORE_HOURS : BREACH_STANDARD_HOURS;
}

// The five stages whose standard window is score-tiered (the list above). `getSlaHours` stores for exactly these the same value the
// engine breaches at, so applications.sla_hours and the breach rows can never disagree (2026-11-16: the stored value used to stay 48 for a
// high-fit candidate while the engine breached at 24).
export const SCORE_TIERED_STAGES = ['Applied and Screened', 'Interview Round 1', 'Interview Round 2', 'Founders Round', 'Assignment Round'] as const;

// The value stored in applications.sla_hours whenever an application enters a stage (or its fit score is written). Pure.
export function getSlaHours(rawStage: string, fitScore?: number | null): number {
  const stage = typeof rawStage === 'string' ? rawStage : '';
  if ((SCORE_TIERED_STAGES as readonly string[]).includes(stage)) return tieredStandardHours(fitScore ?? null);
  if (stage === 'Reference Check') return SLA_HOURS.REF_INIT;
  if (stage === 'Offer Released') return SLA_HOURS.OFFER_RELEASE;
  // Any other 'Interview…' name (a legacy 'Interview – Round 3') is treated as a plain interview round.
  if (stage.startsWith('Interview')) return SLA_HOURS.INTERVIEW_FEEDBACK;
  return SLA_HOURS.IDLE;
}

type Owner = 'HR / Recruiter' | 'Hiring Manager';

// Shared tail for every breach-type check below — batched across ALL
// breached applications for one config at once, not one row at a time.
// The original per-row version did up to 5 sequential round trips per
// breach (atomic flip, candidate lookup, role lookup, resolve-stale,
// insert) — fine locally, but with production's real network latency to
// Supabase, a stage with a few hundred genuinely-overdue applications
// turned into a thousand-plus serialized round trips on the dashboard's
// synchronous critical path (maybeRunSlaCheck awaits this before
// responding), which is exactly the kind of load that either times out or
// just makes the page look like it's "crashed" from the user's side.
// candidate_name/role_title/hiring_manager_name are now pre-joined by each
// caller's own SELECT instead of looked up per row here.
async function applyBreachBatch(
  apps: Array<{ id: string; role_id: string; candidate_name: string; role_title: string; hiring_manager_name: string | null; hoursOverdue: number }>,
  actionType: string,
  ownerType: Owner
): Promise<void> {
  if (apps.length === 0) return;

  // Atomically flip sla_breach for every candidate row in one statement,
  // re-checking status='Active' the same way the per-row version did — a
  // concurrent status change landing in the gap between this batch's SELECT
  // and now is still caught, just for the whole batch instead of one row.
  const stillActiveRows = await query<{ id: string }>(
    `UPDATE applications SET sla_breach=true WHERE id = ANY($1::text[]) AND status='Active' RETURNING id`,
    [apps.map(a => a.id)]
  );
  const stillActiveIds = new Set(stillActiveRows.map(r => r.id));
  const activeApps = apps.filter(a => stillActiveIds.has(a.id));
  if (activeApps.length === 0) return;

  // Resolve-then-insert has to be one transaction — as two independent
  // auto-committed statements, a failure on the INSERT (a transient
  // connection drop, a pool hiccup) left the resolve already committed:
  // a still-genuinely-breaching application with its old pending_actions
  // row closed out and no replacement, silently vanishing from every
  // breach count until the next cycle re-evaluates it (and that retry
  // isn't guaranteed either, if the same failure recurs).
  await transaction(async (client) => {
    await client.query(
      `UPDATE pending_actions SET resolved=true, resolved_at=NOW()
       WHERE application_id = ANY($1::text[]) AND action_type=$2 AND resolved=false`,
      [activeApps.map(a => a.id), actionType]
    );

    await client.query(
      `INSERT INTO pending_actions
         (owner_type, priority_level, action_type, description, application_id,
          candidate_name, role_title, hours_overdue, role_id, responsible_person)
       SELECT $1, 'High', $2, $2||' — '||floor(d.hours_overdue)||'h overdue',
              d.application_id, d.candidate_name, d.role_title, d.hours_overdue, d.role_id, d.responsible_person
       FROM unnest($3::text[], $4::text[], $5::text[], $6::numeric[], $7::text[], $8::text[])
         AS d(application_id, candidate_name, role_title, hours_overdue, role_id, responsible_person)`,
      [
        ownerType, actionType,
        activeApps.map(a => a.id),
        activeApps.map(a => a.candidate_name || 'Unknown'),
        activeApps.map(a => a.role_title || 'Unknown'),
        activeApps.map(a => Math.max(0, a.hoursOverdue)),
        activeApps.map(a => a.role_id),
        activeApps.map(a => (ownerType === 'Hiring Manager' ? a.hiring_manager_name || null : null)),
      ]
    );
  });
}

// ─── 1. Flat, stage-entry-time-anchored breaches (no round involved) ─────────
// Reference Check / Pre-Joining Documents / Offer Discussion / Offer
// Released all share the plain "Idle Candidate" catch-all. Applied gets its
// own named breach type and owner instead (below) — 2026-09-01: 'Resume
// Review' and 'Shortlisted' were retired as distinct stages (every
// application is scored automatically at Applied now, and "Shortlist"
// advances straight to Interview Round 1), so "Resume Shortlist Pending"
// now measures from Applied instead, and the old "Interview to be
// Scheduled" (fired at Shortlisted) is dropped outright — once shortlisting
// lands a candidate directly at Interview Round 1, "Interview 1 Not
// Scheduled" below (NOT_YET_ACTIONED_STAGES) already covers exactly the
// same "no round booked yet" condition; keeping both would have been two
// breach types firing for the same thing.
export const FLAT_STAGE_CHECKS: Array<{ stages: string[]; actionType: string; owner: Owner }> = [
  { stages: ['Reference Check', 'Pre-Joining Documents', 'Offer Discussion', 'Offer Released'], actionType: 'Idle Candidate', owner: 'HR / Recruiter' },
  { stages: ['Applied and Screened'], actionType: 'Resume Shortlist Pending', owner: 'Hiring Manager' },
];

async function checkFlatStageBreaches(): Promise<void> {
  for (const cfg of FLAT_STAGE_CHECKS) {
    const apps = await query<{ id: string; role_id: string; stage_entry_time: string;
             candidate_name: string; role_title: string; hiring_manager_name: string | null; ai_fit_score: number | null }>(
      `SELECT a.id, a.role_id, a.stage_entry_time, a.ai_fit_score,
              c.full_name AS candidate_name, r.title AS role_title, r.hiring_manager_name
       FROM applications a
       JOIN candidates c ON c.id = a.candidate_id
       JOIN roles r ON r.id = a.role_id
       WHERE a.status='Active' AND a.stage = ANY($1) AND a.stage_entry_time IS NOT NULL`,
      [cfg.stages]
    );
    // 'Resume Shortlist Pending' is score-tiered (Hiring SOP v2.1); 'Idle
    // Candidate' (Reference Check/Pre-Joining/Offer Discussion/Offer
    // Released) is not one of the five named stages and stays flat.
    const breached = apps
      .map(app => ({
        ...app,
        hoursOverdue: (Date.now() - new Date(app.stage_entry_time).getTime()) / 3600000
          - (cfg.actionType === 'Idle Candidate' ? BREACH_IDLE_HOURS : tieredStandardHours(app.ai_fit_score)),
      }))
      .filter(app => app.hoursOverdue > 0);
    await applyBreachBatch(breached, cfg.actionType, cfg.owner);
  }
}

// ─── 2. "Not yet actioned" breaches (Interview 1/2, Founders Round, Assignment) ─
// Fires when NO interview_rounds row of the matching round_type — created
// at or after this stage visit began (stage_entry_time) — has its anchor
// column (scheduled_date for Standard rounds, assignment_send_date for
// Assignment) actually set. A round row that exists but is still "TBD"
// (anchor column null) doesn't count as actioned.
type NotYetActionedConfig = {
  stage: string; roundType: 'Standard' | 'Assignment';
  anchorColumn: 'scheduled_date' | 'assignment_send_date'; actionType: string;
};
export const NOT_YET_ACTIONED_STAGES: NotYetActionedConfig[] = [
  { stage: 'Interview Round 1', roundType: 'Standard', anchorColumn: 'scheduled_date', actionType: 'Interview 1 Not Scheduled' },
  { stage: 'Interview Round 2', roundType: 'Standard', anchorColumn: 'scheduled_date', actionType: 'Interview 2 Not Scheduled' },
  { stage: 'Founders Round', roundType: 'Standard', anchorColumn: 'scheduled_date', actionType: 'Founders Round Not Scheduled' },
  { stage: 'Assignment Round', roundType: 'Assignment', anchorColumn: 'assignment_send_date', actionType: 'Assignment Not Sent' },
];

async function checkNotYetActioned(): Promise<void> {
  for (const cfg of NOT_YET_ACTIONED_STAGES) {
    // anchorColumn/roundType are fixed values from the internal config array
    // above, never user input — safe to interpolate as a column/value
    // identifier rather than a bound parameter (Postgres can't parameterize
    // column names).
    const apps = await query<{ id: string; role_id: string; stage_entry_time: string;
             candidate_name: string; role_title: string; hiring_manager_name: string | null; ai_fit_score: number | null }>(
      `SELECT a.id, a.role_id, a.stage_entry_time, a.ai_fit_score,
              c.full_name AS candidate_name, r.title AS role_title, r.hiring_manager_name
       FROM applications a
       JOIN candidates c ON c.id = a.candidate_id
       JOIN roles r ON r.id = a.role_id
       WHERE a.status='Active' AND a.stage=$1 AND a.stage_entry_time IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM interview_rounds ir
           WHERE ir.application_id = a.id AND ir.round_type = $2
             AND ir.created_at >= a.stage_entry_time AND ir.${cfg.anchorColumn} IS NOT NULL
         )`,
      [cfg.stage, cfg.roundType]
    );
    // Score-tiered (Hiring SOP v2.1) — all four of these stages are named.
    const breached = apps
      .map(app => ({ ...app, hoursOverdue: (Date.now() - new Date(app.stage_entry_time).getTime()) / 3600000 - tieredStandardHours(app.ai_fit_score) }))
      .filter(app => app.hoursOverdue > 0);
    await applyBreachBatch(breached, cfg.actionType, 'HR / Recruiter');
  }
}

// ─── 3. "Feedback due" breaches (Interview 1/2, Founders Round, Assignment) ──
// Fires once a round of the matching type (created since this stage visit
// began) has its anchor column set, feedback hasn't been submitted, and the
// threshold has elapsed since that anchor time (not since stage entry —
// waiting on a future-dated interview is never a breach). DISTINCT ON picks
// the most recently anchored qualifying round per application, in the rare
// case more than one exists.
type FeedbackDueConfig = {
  stage: string; roundType: 'Standard' | 'Assignment';
  anchorColumn: 'scheduled_date' | 'assignment_send_date';
  thresholdHours: number; actionType: string;
  // Hiring SOP v2.1: the three Standard-round feedback types are
  // score-tiered (48h -> 24h for ai_fit_score >= 75) and additionally
  // escalate to a Leadership flag if still open 96h after the interview.
  // Assignment Feedback Due keeps its own flat 96h and no escalation —
  // the SOP names this rule as being about "interview feedback."
  scoreTiered: boolean;
};
export const FEEDBACK_DUE_STAGES: FeedbackDueConfig[] = [
  { stage: 'Interview Round 1', roundType: 'Standard', anchorColumn: 'scheduled_date', thresholdHours: BREACH_STANDARD_HOURS, actionType: 'Interview 1 Feedback Due', scoreTiered: true },
  { stage: 'Interview Round 2', roundType: 'Standard', anchorColumn: 'scheduled_date', thresholdHours: BREACH_STANDARD_HOURS, actionType: 'Interview 2 Feedback Due', scoreTiered: true },
  { stage: 'Founders Round', roundType: 'Standard', anchorColumn: 'scheduled_date', thresholdHours: BREACH_STANDARD_HOURS, actionType: 'Founders Round Feedback Due', scoreTiered: true },
  { stage: 'Assignment Round', roundType: 'Assignment', anchorColumn: 'assignment_send_date', thresholdHours: BREACH_ASSIGNMENT_FEEDBACK_HOURS, actionType: 'Assignment Feedback Due', scoreTiered: false },
];

// Hiring SOP v2.1 §4.2(2): if a Standard-round "Feedback Due" breach is
// still open 96h after the interview itself (independent of the 24/48h
// tier that made it a breach in the first place), HMS raises an additional
// Leadership-owned flag — visibility, not a replacement for the original
// Hiring-Manager-owned action, which stays open until feedback is actually
// submitted.
export const LEADERSHIP_ESCALATION_HOURS = 96;
const LEADERSHIP_ESCALATION_ACTION_TYPE = 'Feedback Overdue — Leadership Escalation';
export const LEADERSHIP_ESCALATION_ACTION_TYPES = [LEADERSHIP_ESCALATION_ACTION_TYPE] as const;

export const FEEDBACK_DUE_ACTION_TYPES = FEEDBACK_DUE_STAGES.map(s => s.actionType);
export const NOT_SCHEDULED_ACTION_TYPES = NOT_YET_ACTIONED_STAGES
  .filter(s => s.roundType === 'Standard')
  .map(s => s.actionType);

async function checkFeedbackDue(): Promise<void> {
  // Applications whose Standard-round feedback is still outstanding 96h+
  // after the interview — collected across all three scoreTiered configs
  // as we go, then reconciled into the Leadership escalation flag once at
  // the end (one resolve + one insert pass, not per-config).
  const leadershipEscalations: Array<{ id: string; role_id: string; candidate_name: string; role_title: string; hoursOverdue: number }> = [];

  for (const cfg of FEEDBACK_DUE_STAGES) {
    // The DB-side pre-filter has to use the LOWEST threshold that could
    // possibly apply (24h for a scoreTiered config) so a high-scorer who
    // breaches at 24h isn't excluded before the real per-row tiered check
    // below ever runs — the JS filter narrows it back down precisely.
    const prefilterHours = cfg.scoreTiered ? BREACH_HIGH_SCORE_HOURS : cfg.thresholdHours;
    const rows = await query<{ id: string; role_id: string; anchor_time: string; ai_fit_score: number | null;
             candidate_name: string; role_title: string; hiring_manager_name: string | null; interviewer_names: string | null }>(
      // The overdue threshold has to live IN the JOIN, not just in the JS
      // .filter() below — DISTINCT ON picks one row per application before
      // that filter ever runs, and "most recently anchored" (ORDER BY ...
      // DESC) is not the same round as "actually overdue." An application
      // with two unsubmitted rounds — one genuinely overdue, one scheduled
      // in the future — had DISTINCT ON pick the future one (its anchor
      // sorts later), producing a negative hoursOverdue that the JS filter
      // then silently dropped, masking the real breach on the earlier
      // round. Filtering to overdue rounds here means DISTINCT ON only
      // ever has overdue candidates to choose from.
      //
      // interviewer_names resolves the round's actual interviewer_emails to
      // display name(s) via users — this, not the role's hiring_manager_name,
      // is who the feedback-submission permission check (PATCH
      // /interviews/:id/feedback) actually gates on. Attributing the
      // pending_actions row by role-HM name instead let a Hiring Manager see
      // a "Feedback Due" item in their own count that 403s the moment they
      // try to act on it whenever a round's real interviewer differs from
      // the role's named HM (e.g. a panel interview). NULL when the round
      // has no interviewer_emails set at all — falls back to the role's HM
      // name below, same as this app's existing "no assignee to check,
      // stays open to any persona" rule.
      `SELECT DISTINCT ON (a.id) a.id, a.role_id, ir.${cfg.anchorColumn} AS anchor_time, a.ai_fit_score,
              c.full_name AS candidate_name, r.title AS role_title, r.hiring_manager_name,
              (SELECT string_agg(u.name, ', ') FROM users u WHERE u.email = ANY(ir.interviewer_emails)) AS interviewer_names
       FROM applications a
       JOIN candidates c ON c.id = a.candidate_id
       JOIN roles r ON r.id = a.role_id
       JOIN interview_rounds ir ON ir.application_id = a.id
         AND ir.round_type = $2
         AND ir.created_at >= a.stage_entry_time
         AND ir.${cfg.anchorColumn} IS NOT NULL
         AND ir.feedback_status != 'Submitted'
         AND ir.${cfg.anchorColumn} < NOW() - ($3::numeric * INTERVAL '1 hour')
       WHERE a.status='Active' AND a.stage=$1
       ORDER BY a.id, ir.${cfg.anchorColumn} DESC`,
      [cfg.stage, cfg.roundType, prefilterHours]
    );
    const breached = rows
      .map(row => {
        const thresholdHours = cfg.scoreTiered ? tieredStandardHours(row.ai_fit_score) : cfg.thresholdHours;
        const hoursSinceAnchor = (Date.now() - new Date(row.anchor_time).getTime()) / 3600000;
        return {
          ...row,
          hiring_manager_name: row.interviewer_names || row.hiring_manager_name,
          hoursOverdue: hoursSinceAnchor - thresholdHours,
          hoursSinceAnchor,
        };
      })
      .filter(row => row.hoursOverdue > 0);
    await applyBreachBatch(breached, cfg.actionType, 'Hiring Manager');

    if (cfg.scoreTiered) {
      for (const row of breached) {
        if (row.hoursSinceAnchor > LEADERSHIP_ESCALATION_HOURS) {
          leadershipEscalations.push({ id: row.id, role_id: row.role_id, candidate_name: row.candidate_name, role_title: row.role_title, hoursOverdue: row.hoursSinceAnchor - LEADERSHIP_ESCALATION_HOURS });
        }
      }
    }
  }

  // Reconcile the Leadership escalation flag: resolve any open one whose
  // application no longer qualifies (feedback got submitted, or it hasn't
  // been 96h yet after a stage/round change), then insert fresh ones for
  // applications that qualify now but don't already have one open —
  // same idempotent resolve-then-insert shape as checkRoleAging() below.
  const qualifyingIds = leadershipEscalations.map(e => e.id);
  await query(
    `UPDATE pending_actions SET resolved=true, resolved_at=NOW()
     WHERE action_type=$1 AND resolved=false AND NOT (application_id = ANY($2::text[]))`,
    [LEADERSHIP_ESCALATION_ACTION_TYPE, qualifyingIds]
  );
  if (qualifyingIds.length > 0) {
    const existingRows = await query<{ application_id: string }>(
      `SELECT application_id FROM pending_actions WHERE action_type=$1 AND resolved=false AND application_id = ANY($2::text[])`,
      [LEADERSHIP_ESCALATION_ACTION_TYPE, qualifyingIds]
    );
    const existingIds = new Set(existingRows.map(r => r.application_id));
    const toInsert = leadershipEscalations.filter(e => !existingIds.has(e.id));
    if (toInsert.length > 0) {
      await query(
        `INSERT INTO pending_actions
           (owner_type, priority_level, action_type, description, application_id,
            candidate_name, role_title, hours_overdue, role_id)
         SELECT 'Leadership / Founders', 'High', $1,
                'Interview feedback still outstanding 96h+ for '||d.candidate_name||' — '||d.role_title,
                d.application_id, d.candidate_name, d.role_title, d.hours_overdue, d.role_id
         FROM unnest($2::text[], $3::text[], $4::text[], $5::numeric[], $6::text[])
           AS d(application_id, candidate_name, role_title, hours_overdue, role_id)`,
        [
          LEADERSHIP_ESCALATION_ACTION_TYPE,
          toInsert.map(e => e.id),
          toInsert.map(e => e.candidate_name || 'Unknown'),
          toInsert.map(e => e.role_title || 'Unknown'),
          toInsert.map(e => Math.max(0, e.hoursOverdue)),
          toInsert.map(e => e.role_id),
        ]
      );
    }
  }
}

// Every action_type any breach check above can produce — applications.ts
// uses this exact list to resolve a still-open stage-SLA action the moment
// an application's stage changes, since one of these existing for the OLD
// stage is stale the instant the application moves on.
export const STAGE_SLA_ACTION_TYPES = [
  'Idle Candidate', 'Resume Shortlist Pending',
  ...NOT_YET_ACTIONED_STAGES.map(s => s.actionType),
  ...FEEDBACK_DUE_STAGES.map(s => s.actionType),
] as const;

// Every action_type that should count as a genuine candidate-flow SLA
// breach — the 10 stage-driven types above, plus the two independent,
// non-stage-anchored checks (#4 checkAssignmentDeadlines, #6
// checkJoiningRisk) that STAGE_SLA_ACTION_TYPES was never extended to
// cover. Deliberately excludes 'Role aging alert' (role-level, owned by
// Leadership / Founders, a different KPI) and 'Compensation change flag'
// (not a candidate-flow SLA at all). Use this — not STAGE_SLA_ACTION_TYPES
// — anywhere a genuine breach *count* is needed (Dashboard KPI, Hiring
// Funnel Snapshot, role-closure summary); STAGE_SLA_ACTION_TYPES itself
// stays scoped to its own real purpose above (stage-transition resolves).
export const ALL_BREACH_ACTION_TYPES = [
  ...STAGE_SLA_ACTION_TYPES,
  'Assignment deadline breached',
  'Joining risk — no contact',
] as const;

// The only two pending_actions action_types with no individual attribution
// and no in-app resolve action at all — checkRoleAging() and the
// flag_ctc_change DB trigger never set responsible_person, unlike every
// other owner_type='Leadership / Founders' row. 'Founder Review' (set via
// PATCH /applications/:id/founder-flag) shares that same owner_type but is
// genuinely actionable — it's exactly what feeds a Leadership user's own
// "Ready for Review" founder-flagged queue — so the distinction has to be
// made on action_type, not owner_type. Used by dashboard.ts's GET /pending
// to split "Other Pending Actions" (this list's complement — the "get this
// to 0" set) from a separate, honestly-labeled alerts feed.
export const NON_ACTIONABLE_ALERT_TYPES = ['Role aging alert', 'Compensation change flag', LEADERSHIP_ESCALATION_ACTION_TYPE] as const;

// Every action_type inserted by code OUTSIDE this file's own stage-driven
// engine — applications.ts (shortlist/screening-status/founder-flag routes)
// — none of these are declared in FLAT_STAGE_CHECKS/NOT_YET_ACTIONED_STAGES/
// FEEDBACK_DUE_STAGES, so VALID_STAGES_BY_ACTION_TYPE knows nothing about
// them and resolveStaleStageActionTypes() below can't help clean them up.
// Each has (or, as of 2026-09-09, now has) its own explicit resolve call at
// its real origin — see applications.ts (Founder Review, HM shortlist
// review) and interviews.ts (Schedule interview) — this array's only job is
// letting resolveUnknownActionTypes() below recognize them as legitimate.
export const EXTERNAL_ACTION_TYPES = ['Founder Review', 'HM shortlist review', 'Schedule interview'] as const;

// The full universe of action_type values ANY current code path can
// produce today. Used only by resolveUnknownActionTypes() below — nothing
// else needs "every type that exists" in one place.
export const ALL_KNOWN_ACTION_TYPES = [...ALL_BREACH_ACTION_TYPES, ...NON_ACTIONABLE_ALERT_TYPES, ...EXTERNAL_ACTION_TYPES];

// Reverse-indexed from the check configs above: which stage(s) each
// stage-keyed breach action_type is actually valid for right now. Feeds
// resolveStaleStageActionTypes() below.
export const VALID_STAGES_BY_ACTION_TYPE: Record<string, string[]> = {};
for (const cfg of FLAT_STAGE_CHECKS) VALID_STAGES_BY_ACTION_TYPE[cfg.actionType] = cfg.stages;
for (const cfg of NOT_YET_ACTIONED_STAGES) VALID_STAGES_BY_ACTION_TYPE[cfg.actionType] = [cfg.stage];
for (const cfg of FEEDBACK_DUE_STAGES) VALID_STAGES_BY_ACTION_TYPE[cfg.actionType] = [cfg.stage];

// ─── 3.5. Safety net: resolve a stage-keyed breach action left behind by an
// application whose stage changed via a path that skips the normal
// resolve-on-transition step in applications.ts's POST /:id/stage (which
// only ever resolves STAGE_SLA_ACTION_TYPES for the one application it's
// actually mutating, in that one request). The one confirmed way this
// happens today is a raw-SQL data migration — the 2026-09 retirement of
// the 'Resume Review'/'Shortlisted' stages moved a batch of applications'
// `stage` directly via UPDATE, bypassing that resolve step entirely. Any
// application that still had an unresolved 'Idle Candidate' action from
// when 'Idle Candidate' used to cover its old stage kept that row forever,
// and once the migration moved its `stage` into a real STAGE_ORDER value
// (previously it harmlessly pointed at a since-removed stage name that
// nothing groups by), the stale row started colliding with the new,
// legitimate 'Resume Shortlist Pending' breach at 'Applied' — surfaced by
// hms-tests-final's "a stage never mixes breach types" regression test.
// This sweep catches the general case, not just that one incident, so a
// future stage/config change can't reintroduce the same class of bug.
async function resolveStaleStageActionTypes(): Promise<void> {
  // Flatten (actionType -> validStages[]) into parallel (actionType, stage)
  // pair arrays — was one awaited UPDATE per action type (10 sequential
  // round trips every cycle); this is the same per-row predicate ("this
  // row's action_type is one of ours, and its application's current stage
  // isn't among that action_type's valid stages") evaluated in one
  // statement via NOT EXISTS over the flattened pairs, instead of 10.
  const actionTypes: string[] = [];
  const stages: string[] = [];
  for (const [actionType, validStages] of Object.entries(VALID_STAGES_BY_ACTION_TYPE)) {
    for (const stage of validStages) {
      actionTypes.push(actionType);
      stages.push(stage);
    }
  }

  await query(
    `UPDATE pending_actions pa
     SET resolved = true, resolved_at = NOW()
     FROM applications a
     WHERE pa.application_id = a.id
       AND pa.resolved = false
       AND pa.action_type = ANY($1::text[])
       AND NOT EXISTS (
         SELECT 1 FROM unnest($1::text[], $2::text[]) AS m(action_type, valid_stage)
         WHERE m.action_type = pa.action_type AND m.valid_stage = a.stage
       )`,
    [actionTypes, stages]
  );
}

// ─── 3.6. Safety net: resolve any row whose action_type isn't produced by
// ANY current code path at all (2026-09-09) ───────────────────────────────
// resolveStaleStageActionTypes() above only ever recognizes action_types it
// already knows about (VALID_STAGES_BY_ACTION_TYPE's keys) — a historical
// rename's OLD name is invisible to that sweep's own `action_type = ANY(...)`
// clause, since it was never "one of ours" to begin with, so it sat
// unresolved forever. This is exactly what happened to 'Interview feedback
// due' (superseded 2026-09-01 by the per-round 'Interview 1/2 Feedback Due'/
// 'Founders Round Feedback Due' types) — a fully-retired string with zero
// current INSERT site, orphaned across ~1060 rows before this fix, cleaned
// up as a one-time migration (see schema.sql's own dated note). This sweep
// catches the *general* case going forward: any future full rename/removal
// of an action_type self-heals here instead of needing another manual
// cleanup pass.
async function resolveUnknownActionTypes(): Promise<void> {
  await query(
    `UPDATE pending_actions SET resolved=true, resolved_at=NOW()
     WHERE resolved=false AND NOT (action_type = ANY($1::text[]))`,
    [ALL_KNOWN_ACTION_TYPES]
  );
}

// ─── 4. Assignment 60-hour hard submission deadline ─────────────────────────
// Independent of "Assignment Feedback Due" above (96h, requires feedback not
// yet submitted) — this is a separate, harder deadline: the candidate never
// submitted anything at all within 60h of the assignment being sent.
async function checkAssignmentDeadlines(): Promise<void> {
  // Resolve first — a round whose submission has since landed (even late)
  // is no longer breaching, but nothing else in this file ever revisits an
  // already-flagged row to notice that: resolveOrphanedActions() only
  // catches an application leaving Active, not a late submission arriving
  // while it's still Active. Without this, a resolved-in-practice breach
  // stayed open (and counted) forever.
  await query(
    `UPDATE pending_actions pa
     SET resolved=true, resolved_at=NOW()
     FROM interview_rounds ir
     WHERE pa.application_id = ir.application_id
       AND pa.action_type='Assignment deadline breached'
       AND pa.resolved=false
       AND ir.round_type='Assignment'
       AND ir.assignment_submission_date IS NOT NULL`
  );

  // status='Active' — every other breach check in this file gates on it;
  // this one didn't, so it kept manufacturing fresh rows for applications
  // already Rejected/Withdrawn/etc (only cleaned up afterward, and only if
  // resolveOrphanedActions() happens to run again before anyone reads the
  // breach count).
  const overdue = await query<{ id: string; application_id: string; assignment_deadline: string }>(`
    SELECT ir.id, ir.application_id, ir.assignment_deadline
    FROM interview_rounds ir
    JOIN applications a ON a.id = ir.application_id
    WHERE ir.round_type = 'Assignment'
      AND ir.assignment_send_date IS NOT NULL
      AND ir.assignment_submission_date IS NULL
      AND ir.assignment_deadline < NOW()
      AND a.status = 'Active'
  `);

  for (const round of overdue) {
    const existing = await queryOne(
      `SELECT id FROM pending_actions WHERE application_id=$1 AND action_type='Assignment deadline breached' AND resolved=false`,
      [round.application_id]
    );
    if (existing) continue;

    const app = await queryOne<{ candidate_id: string; role_id: string }>(
      'SELECT candidate_id, role_id FROM applications WHERE id=$1', [round.application_id]
    );
    const cand = await queryOne<{ full_name: string }>('SELECT full_name FROM candidates WHERE id=$1', [app?.candidate_id]);
    const role = await queryOne<{ title: string }>('SELECT title FROM roles WHERE id=$1', [app?.role_id]);

    await query(
      `INSERT INTO pending_actions (owner_type, priority_level, action_type, description, application_id, candidate_name, role_title, hours_overdue, role_id)
       VALUES ('HR / Recruiter','High','Assignment deadline breached',
         'Assignment not submitted by deadline for '||$2||' – '||$3, $1, $2, $3, $4, $5)`,
      [
        round.application_id, cand?.full_name || '', role?.title || '',
        Math.floor((Date.now() - new Date(round.assignment_deadline).getTime()) / 3600000),
        app?.role_id || null,
      ]
    );
  }
}

// ─── 5. Role aging alerts ────────────────────────────────────────────────────
// Matches computeAging()'s target_closure_date-driven semantics (roles.ts /
// dashboard.ts both use the same shared function) so this Leadership
// notification never disagrees with what the Roles/Dashboard pages
// themselves show — previously this duplicated the OLD days-open-only
// logic independently, so a role could show "not overdue" everywhere in
// the UI while still carrying a stale red pending_action from before
// Close Target was ever set or was later pushed out.
async function checkRoleAging(): Promise<void> {
  // Approved counts too, not just Live – Sourcing — a role's aging clock
  // starts the moment it's approved (Open Date is set then, see roles.ts),
  // so it can already be overdue on its Close Target before it's even
  // posted for sourcing.
  const roles = await query<{ id: string; title: string; priority: string; start_date: string; target_closure_date: string | null; status: string }>(`
    SELECT id, title, priority, start_date, target_closure_date, status
    FROM roles
    WHERE status IN ('Approved', 'Live – Sourcing') AND start_date IS NOT NULL
  `);

  // computeAging() is pure JS classification, unchanged — only the DB calls
  // that used to follow it per-role (up to 2 round trips × N roles) are
  // batched below into at most 3 total, regardless of how many roles.
  const redRoles: Array<{ title: string; priority: string; role_id: string; days_overdue: number }> = [];
  const nonRed: Array<{ id: string; title: string }> = [];
  for (const role of roles) {
    const { days_overdue, aging_alert } = computeAging(role.start_date, role.target_closure_date, role.priority as Priority, role.status);
    if (aging_alert === 'red') {
      redRoles.push({ title: role.title, priority: role.priority, role_id: role.id, days_overdue });
    } else {
      nonRed.push({ id: role.id, title: role.title });
    }
  }

  // An existing alert is matched on role_id, NOT on the role's title (restricted roles: two roles can share a title, and a
  // title match would let one role's alert resolve — or suppress — another's, which for a restricted role also decides who
  // can see the row). A legacy row written before role_id was filled in (role_id NULL) still matches on its title, as before.
  // The sweep deliberately keeps covering restricted roles: the people allowed to see one still get its alerts, and every read
  // path filters on role.

  // No longer overdue (Close Target pushed out, or was cleared) — resolve
  // any lingering alert rather than leaving it stuck open. One UPDATE for
  // all such roles rather than one per role.
  if (nonRed.length > 0) {
    await query(
      `UPDATE pending_actions SET resolved=true, resolved_at=NOW()
       WHERE (role_id = ANY($1::text[]) OR (role_id IS NULL AND role_title = ANY($2::text[])))
         AND action_type='Role aging alert' AND resolved=false`,
      [nonRed.map(r => r.id), nonRed.map(r => r.title)]
    );
  }

  if (redRoles.length > 0) {
    const existingRows = await query<{ role_id: string | null; role_title: string }>(
      `SELECT DISTINCT role_id, role_title FROM pending_actions
       WHERE (role_id = ANY($1::text[]) OR (role_id IS NULL AND role_title = ANY($2::text[])))
         AND action_type='Role aging alert' AND resolved=false`,
      [redRoles.map(r => r.role_id), redRoles.map(r => r.title)]
    );
    const existingIds = new Set(existingRows.filter(r => r.role_id).map(r => r.role_id as string));
    const existingLegacyTitles = new Set(existingRows.filter(r => !r.role_id).map(r => r.role_title));
    const toInsert = redRoles.filter(r => !existingIds.has(r.role_id) && !existingLegacyTitles.has(r.title));

    if (toInsert.length > 0) {
      await query(
        `INSERT INTO pending_actions (owner_type, priority_level, action_type, description, role_title, hours_overdue, role_id)
         SELECT 'Leadership / Founders', 'High', 'Role aging alert',
                d.title||' ('||d.priority||') — '||d.days_overdue||' days overdue on Close Target (Red Alert)',
                d.title, 0, d.role_id
         FROM unnest($1::text[], $2::text[], $3::int[], $4::text[])
           AS d(title, priority, days_overdue, role_id)`,
        [
          toInsert.map(r => r.title),
          toInsert.map(r => r.priority),
          toInsert.map(r => r.days_overdue),
          toInsert.map(r => r.role_id),
        ]
      );
    }
  }
}

// ─── 6. Joining risk — no HR contact in 5 days after Offer Accepted ──────────
// The 5-day "no HR contact" clock starts at the later of the last logged contact and the moment the application reached Offer Accepted
// (applications.ts stamps last_hr_contact on that move; stage_entry_time is the fallback for a row that has no contact date, e.g. one
// that reached Offer Accepted before that stamp existed). Exported pure helpers so the wording and the overdue maths are unit-tested.
export const JOINING_CONTACT_HOURS = SLA_HOURS.JOINING_CONTACT;

export function joiningRiskHoursOverdue(clockStart: Date | string, now: Date = new Date()): number {
  const elapsed = (now.getTime() - new Date(clockStart).getTime()) / 3600000;
  return Math.max(0, Math.round((elapsed - JOINING_CONTACT_HOURS) * 10) / 10);
}

export function joiningRiskDescription(candidateName: string, lastHrContact: Date | string | null): string {
  if (lastHrContact == null) return `No HR contact logged since the offer was accepted (5+ days) for ${candidateName} (Offer Accepted)`;
  const d = new Date(lastHrContact);
  const day = Number.isNaN(d.getTime()) ? '' : ` since ${d.toISOString().slice(0, 10)}`;
  return `No HR contact logged${day} (5+ days) for ${candidateName} (Offer Accepted)`;
}

async function checkJoiningRisk(): Promise<void> {
  const atRisk = await query<{ id: string; candidate_id: string; role_id: string; last_hr_contact: string | null; clock_start: string }>(`
    UPDATE applications
    SET joining_risk_auto_flag = true
    WHERE stage = 'Offer Accepted'
      AND status = 'Active'
      AND joining_risk_auto_flag = false
      AND COALESCE(last_hr_contact::timestamptz, stage_entry_time) < NOW() - make_interval(hours => $1::int)
    RETURNING id, candidate_id, role_id, last_hr_contact::text AS last_hr_contact,
              COALESCE(last_hr_contact::timestamptz, stage_entry_time) AS clock_start
  `, [JOINING_CONTACT_HOURS]);

  for (const app of atRisk) {
    const cand = await queryOne<{ full_name: string }>('SELECT full_name FROM candidates WHERE id=$1', [app.candidate_id]);
    const role = await queryOne<{ title: string }>('SELECT title FROM roles WHERE id=$1', [app.role_id]);
    const name = cand?.full_name || '';
    await query(
      `INSERT INTO pending_actions (owner_type, priority_level, action_type, description, application_id, candidate_name, role_title, hours_overdue, role_id)
       VALUES ('HR / Recruiter','High','Joining risk — no contact', $5, $1, $2, $3, $6, $4)`,
      [app.id, name, role?.title || '', app.role_id,
       joiningRiskDescription(name, app.last_hr_contact), joiningRiskHoursOverdue(app.clock_start)]
    );
  }
}

// ─── Daily email digest ───────────────────────────────────────────────────────
export async function sendDailyDigest(): Promise<void> {
  const nodemailer = await import('nodemailer');
  // This e-mail goes to the shared HR inbox: it has no recipient-by-recipient visibility, so a restricted role's rows (roles.
  // is_restricted) are left out of it entirely. A row is about a restricted role when the role of its application (the current
  // one), else its own role_id, is restricted — some writers insert rows with no role_id.
  const actions = await query<{ owner_type: string; action_type: string; description: string; candidate_name: string; role_title: string; hours_overdue: number }>(`
    SELECT pa.* FROM pending_actions pa
    LEFT JOIN applications a ON a.id = pa.application_id
    LEFT JOIN roles r ON r.id = COALESCE(a.role_id, pa.role_id)
    WHERE pa.resolved=false AND ${notRestrictedSql('r')}
    ORDER BY pa.owner_type, pa.priority_level DESC
  `);

  if (actions.length === 0) { console.log('[Digest] No pending actions — skipping email'); return; }

  const byOwner: Record<string, typeof actions> = {};
  for (const a of actions) {
    if (!byOwner[a.owner_type]) byOwner[a.owner_type] = [];
    byOwner[a.owner_type].push(a);
  }

  let body = `DigitalPaani HMS — Daily Pending Actions\n`;
  body += `Date: ${new Date().toDateString()} | Total: ${actions.length} open\n\n`;
  for (const [owner, items] of Object.entries(byOwner)) {
    body += `── ${owner} (${items.length}) ──\n`;
    items.forEach(i => {
      body += `  • [${i.action_type}] ${i.description}\n`;
      if (i.candidate_name) body += `    Candidate: ${i.candidate_name} | Role: ${i.role_title}\n`;
    });
    body += '\n';
  }

  try {
    const transporter = nodemailer.default.createTransport({
      host: process.env.SMTP_HOST, port: parseInt(process.env.SMTP_PORT || '587'),
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    await transporter.sendMail({
      from: process.env.SMTP_USER,
      to:   process.env.HR_EMAIL,
      subject: `[DigitalPaani HMS] ${actions.length} Pending Actions — ${new Date().toDateString()}`,
      text: body,
    });
    console.log(`[Digest] Sent to ${process.env.HR_EMAIL}`);
  } catch (err) {
    console.error('[Digest] Email failed:', err);
  }
}
