// The role-specific screening, end to end: claim -> analyse (one awaited model call) -> apply to the application, idempotently from the stored base scores.
// Awaited by the caller (Vercel: no fire-and-forget). Never throws: every failure is recorded (status 'failed' / 'needs_review') and the base score stands.
import { query, queryOne, transaction } from '../../db/index.js';
import { getSlaHours } from '../../jobs/slaChecker.js';
import type { Application, Candidate, Role } from '../../types/index.js';
import { fetchResumeText } from '../driveService.js';
import { priorityBucketFromScore } from '../resumeIQ.js';
import { computeAvg } from '../portfolio/rubric.js';
import { hasReadableText, jsonbSafeStringify } from '../portfolio/text.js';
import { PROFILE_ID } from './b2bSalesLeader.js';
import { InjectionError, UnusableReplyError, analyzeRoleScreening, type AnalysisOutput } from './analyze.js';
import { buildResult, formAnswers, modelQuestions } from './build.js';
import { screeningProfileFor } from './profiles.js';
import { RESULT_VERSION, type HrScreenResult, type RoleScreeningResult, type ScreeningStatus } from './types.js';

/** A run that started this long ago and never finished belongs to a killed function and may be re-claimed (60 s function limit + margin). */
export const RUNNING_STALE_SECONDS = 120;
export const SUMMARY_MARK = ' Role screening: ';
export const FLAG_PREFIX = 'Role screening: ';
const MAX_FLAGS = 6;
export const INJECTION_FLAG = `${FLAG_PREFIX}Text addressed to an AI reviewer was found - screening not applied, needs a human check`;

export interface ScreeningSummary {
  status: ScreeningStatus;
  hrScreenResult?: HrScreenResult;
  base?: number | null;
  adjustment?: number;
  final?: number | null;
  message?: string;
}

const HR_TEXT: Record<HrScreenResult, string> = {
  pass_to_mansi: 'HR screen: pass to Mansi', review: 'HR screen: review (some answers flagged)', fail: 'HR screen: fail', incomplete: 'HR screen: incomplete',
};

/** 1-2 decimals, no trailing zeros: -0.75, -2, 0. */
const fmt = (n: number): string => String(Math.round(n * 100) / 100);
type Row = Record<string, unknown>;
const num = (v: unknown): number => (v == null ? NaN : Number(v));

/** The stored 8 base scores (+ a stored portfolio score) as the ResumeIQ average: the number the screening adjusts. null until the 8 scores exist. */
export function baseAverageOf(app: Row): number | null {
  const keys = ['score_technical', 'score_experience', 'score_industry_fit', 'score_culture_fit', 'score_role_alignment', 'score_trajectory', 'score_leadership', 'score_communication'];
  const base = keys.map(k => num(app[k]));
  if (base.some(v => !Number.isFinite(v))) return null;
  const p = num(app.score_portfolio);
  return computeAvg(base, Number.isFinite(p) ? p : null);
}

/** Claims the application for one run. False when another run is live (started less than RUNNING_STALE_SECONDS ago). */
async function claim(applicationId: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE applications
        SET role_screening = COALESCE(role_screening, jsonb_build_object('version', $2::int, 'profile', $3::text, 'status', 'pending'))
                             || jsonb_build_object('runningSince', NOW())
      WHERE id = $1
        AND (role_screening IS NULL OR role_screening->>'runningSince' IS NULL
             OR (role_screening->>'runningSince')::timestamptz < NOW() - make_interval(secs => $4::int))
      RETURNING id`,
    [applicationId, RESULT_VERSION, PROFILE_ID, RUNNING_STALE_SECONDS],
  );
  return rows.length > 0;
}

/** Releases the claim without a verdict. An earlier completed result stays (with the reason); otherwise a failed/needs_review record is written. NEVER touches the score. */
async function recordNotApplied(applicationId: string, status: 'failed' | 'needs_review', message: string, resumeRead: boolean): Promise<void> {
  const record: RoleScreeningResult = {
    version: RESULT_VERSION, profile: PROFILE_ID, status, model: null, computedAt: new Date().toISOString(), base: null, adjustment: 0, final: null,
    caps: [], capLowered: false, questions: [], notHiring: [], redFlags: [], hrScreenResult: 'incomplete', missingQuestions: [], resumeRead, message,
  };
  await query(
    `UPDATE applications SET role_screening =
       CASE WHEN role_screening->>'status' = 'completed'
            THEN (role_screening - 'runningSince') || jsonb_build_object('lastError', jsonb_build_object('message', $2::text, 'at', NOW()))
            ELSE $3::jsonb END
     WHERE id = $1`,
    [applicationId, message, jsonbSafeStringify(record)],
  );
}

/** Writes the verdict and the recomputed score in one transaction on the row-locked application. Returns the stored result. */
async function applyResult(applicationId: string, build: (base: number) => RoleScreeningResult): Promise<RoleScreeningResult> {
  return transaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM applications WHERE id=$1 FOR UPDATE', [applicationId]);
    const app = rows[0] as Row | undefined;
    if (!app) throw new Error('Application not found');
    const base = baseAverageOf(app);
    if (base == null) throw new Error('The application has no ResumeIQ base score yet');
    const result = build(base);
    const final = result.final as number;

    const baseSummary = String(app.score_summary || '').split(SUMMARY_MARK)[0].trim();
    const summary = `${baseSummary}${SUMMARY_MARK}${HR_TEXT[result.hrScreenResult]}; adjustment ${fmt(result.adjustment)}${result.capLowered ? ', capped' : ''}.`;
    const flags: string[] = [];
    for (const q of result.questions) if (q.gating && q.verdict === 'FAIL') flags.push(`Screening answer fails the key: ${q.reason}`);
    for (const n of result.notHiring) if (n.verdict === 'hit') flags.push(`Not-hiring match: ${n.label}`);
    for (const f of result.redFlags) flags.push(f);
    const kept = ((app.score_red_flags as string[] | null) || []).filter(f => !String(f).startsWith(FLAG_PREFIX));
    const newFlags = [...kept, ...flags.slice(0, MAX_FLAGS).map(f => `${FLAG_PREFIX}${f}`.slice(0, 220))];

    await client.query(
      `UPDATE applications SET score_avg=$1, ai_fit_score=$2, ai_priority_bucket=$3, sla_hours=$4, score_summary=$5, score_red_flags=$6, role_screening=$7::jsonb WHERE id=$8`,
      [final, Math.round(final * 10), priorityBucketFromScore(final), getSlaHours(String(app.stage ?? ''), Math.round(final * 10)), summary, newFlags, jsonbSafeStringify(result), applicationId],
    );
    await client.query(
      `INSERT INTO activity_log (application_id, candidate_id, role_id, event_type, event_detail, new_value, performed_by_name)
       VALUES ($1,$2,$3,'Role Screening Completed',$4,$5,'System')`,
      [applicationId, app.candidate_id, app.role_id,
        `${HR_TEXT[result.hrScreenResult]}. Score ${result.base} -> ${final} (adjustment ${fmt(result.adjustment)}${result.capLowered ? ', capped' : ''})`, result.hrScreenResult],
    );
    return result;
  });
}

export interface RunInput { application: Application; role: Role; candidate: Candidate; resumeText: string | null; resumeRead: boolean }

/** Runs the screening for an application that already has its base score. Never throws. */
export async function runRoleScreening(input: RunInput): Promise<ScreeningSummary> {
  const { application: app, role, resumeText, resumeRead } = input;
  if (!screeningProfileFor(role)) return { status: 'failed', message: 'This role has no screening profile' };
  try {
    if (!(await claim(app.id))) return { status: 'pending', message: 'A role screening is already running for this application' };
    const answers = formAnswers(app.screening_answers);
    const toJudge = modelQuestions(answers);
    const hasText = !!resumeText && hasReadableText(resumeText);
    if (!toJudge.length && !hasText && !Object.keys(answers).length) {
      await recordNotApplied(app.id, 'needs_review', 'There is no readable resume and no screening answers to check', resumeRead);
      return { status: 'needs_review', message: 'There is no readable resume and no screening answers to check' };
    }

    let analysis: AnalysisOutput | null = null;
    if (toJudge.length || hasText) {
      try {
        analysis = await analyzeRoleScreening({ resumeText: hasText ? resumeText : null, answers: toJudge });
      } catch (err) {
        if (err instanceof InjectionError) {
          const msg = 'Contains text addressed to an AI reviewer - routed to a human; no score change';
          await recordNotApplied(app.id, 'needs_review', msg, resumeRead);
          // No adjustment is applied on a hit, so an applicant could dodge the negative marking by planting such a phrase: make the case visible
          // in the red-flags list (a later successful run replaces every "Role screening: " flag).
          await query(
            `UPDATE applications SET score_red_flags = array_append(COALESCE(score_red_flags, '{}'), $2::text)
              WHERE id = $1 AND NOT ($2::text = ANY(COALESCE(score_red_flags, '{}')))`,
            [app.id, INJECTION_FLAG],
          );
          return { status: 'needs_review', message: msg };
        }
        const unusable = err instanceof UnusableReplyError;
        console.error('[RoleScreening] analysis failed for', app.id, unusable ? `unusable reply: ${(err as Error).message}` : err);
        const msg = unusable
          ? 'The reviewer\'s answer could not be used. Use Re-run to retry.'
          : 'The reviewer service was busy or unavailable. Use Re-run to retry.';
        await recordNotApplied(app.id, 'failed', msg, resumeRead);
        return { status: 'failed', message: msg };
      }
    }
    const model = analysis?.model ?? null;
    const result = await applyResult(app.id, base => buildResult({ base, answers, analysis, model, resumeRead: resumeRead && hasText, now: new Date() }));
    return { status: 'completed', hrScreenResult: result.hrScreenResult, base: result.base, adjustment: result.adjustment, final: result.final };
  } catch (err) {
    console.error('[RoleScreening] failed for', app.id, err);
    try { await recordNotApplied(app.id, 'failed', 'The role screening could not be completed. Use Re-run to retry.', resumeRead); } catch { /* the base score stands either way */ }
    return { status: 'failed', message: 'The role screening could not be completed. Use Re-run to retry.' };
  }
}

export type RerunOutcome = { ok: true; summary: ScreeningSummary; role_screening: unknown } | { ok: false; code: number; error: string };

/** The HR "Re-run": re-reads the resume and re-evaluates. Same guards as the portfolio Re-run: hidden role = 404, a role with a profile, no live run. */
export async function rerunRoleScreening(applicationId: string, opts: { hiddenRoleIds?: readonly string[] } = {}): Promise<RerunOutcome> {
  const app = await queryOne<Application>('SELECT * FROM applications WHERE id=$1', [applicationId]);
  if (!app) return { ok: false, code: 404, error: 'Application not found' };
  if (opts.hiddenRoleIds?.includes(String(app.role_id ?? ''))) return { ok: false, code: 404, error: 'Application not found' };
  const role = await queryOne<Role>('SELECT * FROM roles WHERE id=$1', [app.role_id]);
  if (!screeningProfileFor(role)) return { ok: false, code: 400, error: 'Role screening is not enabled for this role' };
  if (app.score_avg == null || baseAverageOf(app as unknown as Row) == null) {
    return { ok: false, code: 409, error: 'Resume scoring has not completed for this application yet' };
  }
  const since = (app.role_screening as { runningSince?: string } | null | undefined)?.runningSince;
  if (since && Date.now() - new Date(since).getTime() < RUNNING_STALE_SECONDS * 1000) {
    return { ok: false, code: 409, error: 'A role screening is already running' };
  }
  const candidate = await queryOne<Candidate>('SELECT * FROM candidates WHERE id=$1', [app.candidate_id]);
  if (!candidate) return { ok: false, code: 404, error: 'Candidate not found' };

  let resumeText: string | null = null;
  if (candidate.resume_drive_link) {
    resumeText = await fetchResumeText(candidate.resume_drive_link);
    // A transient Drive failure must not turn into "nothing found in the resume" (every not-hiring item would read as unverified): change nothing.
    if (resumeText == null) return { ok: false, code: 502, error: 'The resume could not be read right now — nothing was changed. Try again shortly.' };
  }
  const summary = await runRoleScreening({ application: app, role: role as Role, candidate, resumeText, resumeRead: resumeText != null });
  if (summary.status === 'pending') return { ok: false, code: 409, error: 'A role screening is already running' };
  const row = await queryOne<{ role_screening: unknown }>('SELECT role_screening FROM applications WHERE id=$1', [applicationId]);
  return { ok: true, summary, role_screening: row?.role_screening ?? null };
}
