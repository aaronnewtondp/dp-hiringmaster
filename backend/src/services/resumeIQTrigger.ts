// Shared ResumeIQ scoring trigger — every place an application is created
// (manual "Add candidate", Link to role, Job Application Form ingestion)
// calls this the moment the row exists, synchronously, so a candidate is
// scored the instant they apply rather than waiting on a later manual
// "move to Resume Review" step (2026-09-01 — that stage was retired
// outright; see backend/src/types/index.ts's STAGE_ORDER). Extracted out of
// applications.ts's old stage-change handler so every creation path shares
// one implementation instead of re-deriving it.
import { query, queryOne } from '../db/index.js';
import { Application, Candidate, Role } from '../types/index.js';
import { getSlaHours } from '../jobs/slaChecker.js';
import { scoreCandidate, priorityBucketFromScore } from './resumeIQ.js';
import { fetchResumeText, fetchResumeTextAndLinks } from './driveService.js';
import { LinkInput, pickPortfolioLinks } from './portfolio/links.js';
import { markPortfolioFailed, prepareMarketingReview, preparePortfolioReview } from './portfolio/enqueue.js';
import { hasReadableText } from './portfolio/text.js';
import { reviewProfileFor } from './portfolio/profiles.js';
import { pickAnswerLinks } from './portfolio/answerLinks.js';
import { screeningProfileFor } from './roleScreening/profiles.js';
import { runRoleScreening, type ScreeningSummary } from './roleScreening/run.js';

export interface ResumeIqTriggerResult {
  scored: boolean;
  error?: string;
  /** Set for roles with portfolio review enabled: what happened to the queued review. */
  portfolio?: { status: 'pending' | 'no_portfolio' | 'unreviewable' | 'busy' | 'failed'; queued: boolean; links: number };
  /** Set only for a role with a screening profile (roles.screening_profile): what the role-specific screening did. */
  roleScreening?: ScreeningSummary;
}

// Guarded by !app.score_avg by the caller (or here, redundantly, since a
// couple of callers pass an application id without having checked first) —
// this only ever runs once per application, ever.
export async function runResumeIQScoring(applicationId: string): Promise<ResumeIqTriggerResult> {
  const app = await queryOne<Application>('SELECT * FROM applications WHERE id=$1', [applicationId]);
  if (!app) return { scored: false, error: 'Application not found' };
  if (app.score_avg) return { scored: true };

  try {
    const candidate = await queryOne<Candidate>('SELECT * FROM candidates WHERE id=$1', [app.candidate_id]);
    const role      = await queryOne<Role>('SELECT * FROM roles WHERE id=$1', [app.role_id]);
    if (!candidate || !role) return { scored: false, error: 'Candidate or role not found' };
    // Which portfolio review (if any) this role gets. Only the resume-sourced review reads the resume's hyperlinks.
    const reviewProfile = reviewProfileFor(role);
    const resumeReview = reviewProfile?.source === 'resume';

    // Fetch actual resume text from Drive if a link is on file. Falls back
    // gracefully to profile-fields-only scoring on any failure.
    let resumeText: string | null = null;
    let resumeLinks: LinkInput[] = [];
    let linksError = false;
    if (candidate.resume_drive_link) {
      // Roles with portfolio review also need every hyperlink in the file —
      // fetched in the same download, so it costs no extra Drive round trip.
      if (resumeReview) {
        const fetched = await fetchResumeTextAndLinks(candidate.resume_drive_link);
        resumeText = fetched.text;
        resumeLinks = fetched.links;
        linksError = !!fetched.linksError;
      } else {
        resumeText = await fetchResumeText(candidate.resume_drive_link);
      }
      if (resumeText) {
        console.log(`[ResumeIQ] Resume text fetched for ${candidate.id} (${resumeText.length} chars)`);
      } else {
        console.warn(`[ResumeIQ] Could not fetch resume for ${candidate.id} — scoring from profile fields only`);
      }
    }

    const result = await scoreCandidate(candidate, role, resumeText, app.preferred_location, app.screening_answers);
    // ai_fit_score/ai_priority_bucket are the legacy 0-100-scale columns
    // still read by the dashboard's fit buckets and the role-pipeline sort
    // — derived from avgScore (0-10) here to keep every reader in sync.
    const aiFitScore = Math.round(result.avgScore * 10);
    const aiPriorityBucket = priorityBucketFromScore(result.avgScore);
    await query(
      `UPDATE applications SET
         score_technical=$1, score_technical_note=$2,
         score_experience=$3, score_experience_note=$4,
         score_industry_fit=$5, score_industry_fit_note=$6,
         score_culture_fit=$7, score_culture_fit_note=$8,
         score_role_alignment=$9, score_role_alignment_note=$10,
         score_trajectory=$11, score_trajectory_note=$12,
         score_leadership=$13, score_leadership_note=$14,
         score_communication=$15, score_communication_note=$16,
         score_avg=$17, score_strengths=$18, score_red_flags=$19,
         score_summary=$20, score_recommendation=$21, score_resume_read=$22,
         score_computed_at=NOW(), ai_fit_score=$23, ai_priority_bucket=$24,
         sla_hours = CASE WHEN stage=$27 THEN $25::int ELSE sla_hours END
       WHERE id=$26`,
      [
        result.technical.score, result.technical.note,
        result.experience.score, result.experience.note,
        result.industryFit.score, result.industryFit.note,
        result.cultureFit.score, result.cultureFit.note,
        result.roleAlignment.score, result.roleAlignment.note,
        result.trajectory.score, result.trajectory.note,
        result.leadership.score, result.leadership.note,
        result.communication.score, result.communication.note,
        result.avgScore, result.strengths, result.redFlags,
        result.summary, result.recommendation, result.resumeRead,
        aiFitScore, aiPriorityBucket,
        // Refined SLA now the fit score is known: the SAME tiering the SLA engine breaches at (getSlaHours), for the stage the
        // application is at. Only written while it is still at that stage (a move during the scoring keeps its own value).
        getSlaHours(app.stage, aiFitScore),
        app.id,
        app.stage,
      ]
    );
    await query(
      `INSERT INTO activity_log (application_id, candidate_id, role_id, event_type, event_detail, new_value, performed_by_name)
       VALUES ($1,$2,$3,'ResumeIQ Scoring Completed',$4,$5,'System')`,
      [app.id, app.candidate_id, app.role_id,
       `Score: ${aiFitScore}/100 (${aiPriorityBucket})`,
       aiPriorityBucket]
    );

    // Role-specific screening (roles.screening_profile; today R0023): an answer key + not-hiring list applied ON TOP of the base score just saved.
    // Awaited (no fire-and-forget on Vercel) and never throws: a failure is recorded on the application and the base score stands. A role without a
    // profile costs nothing here: the role row is already loaded, so no query and no model call.
    const screening: { roleScreening?: ScreeningSummary } = {};
    if (screeningProfileFor(role)) {
      screening.roleScreening = await runRoleScreening({
        application: app, role, candidate, resumeText, resumeRead: result.resumeRead,
      });
    }

    // The 8-dimension score above is final and already saved. For designer
    // roles the portfolio review is a separate, slower job (35-140s) that
    // later adds the 9th dimension — queue it (or settle it right away if the
    // resume has no portfolio link). A failure here must never undo the score.
    if (resumeReview) {
      try {
        if (linksError) {
          // We could read the resume but not its hyperlinks. "No links found"
          // here would be a false verdict against the candidate — record it as
          // our failure instead, with a Re-run action.
          await markPortfolioFailed(app.id, 'The resume\'s links could not be read. Use Re-run to retry.');
          return { scored: true, portfolio: { status: 'failed', queued: false, links: 0 }, ...screening };
        }
        const links = pickPortfolioLinks(resumeLinks, 3, { candidateName: candidate.full_name });
        const prepared = await preparePortfolioReview({ applicationId: app.id, links, resumeRead: result.resumeRead && hasReadableText(resumeText) });
        return { scored: true, portfolio: { status: prepared.status, queued: prepared.queued, links: prepared.links.length }, ...screening };
      } catch (err) {
        console.error('[ResumeIQ] Portfolio preparation failed for', app.id, err);
        return { scored: true, ...screening };
      }
    }
    // Work-sample review (Head of Marketing): the links come from the screening answer, not the resume. Blank,
    // text-only and unopenable answers settle right here with the dimension not applied; the rest is queued.
    if (reviewProfile?.source === 'screening') {
      try {
        const pick = pickAnswerLinks(app.screening_answers, { candidateName: candidate.full_name });
        const prepared = await prepareMarketingReview({ applicationId: app.id, pick });
        return { scored: true, portfolio: { status: prepared.status, queued: prepared.queued, links: prepared.links.length }, ...screening };
      } catch (err) {
        console.error('[ResumeIQ] Work-sample review preparation failed for', app.id, err);
        return { scored: true, ...screening };
      }
    }
    return { scored: true, ...screening };
  } catch (err) {
    console.error('[ResumeIQ] Scoring failed for', app.id, err);
    return { scored: false, error: 'Scoring failed — will retry automatically the next time this is retried' };
  }
}
