import { Router, Request, Response } from 'express';
import { query, queryOne } from '../db/index.js';
import { authenticate } from '../middleware/auth.js';
import { Priority, STAGE_ORDER } from '../types/index.js';
import { runSlaCheck, NON_ACTIONABLE_ALERT_TYPES } from '../jobs/slaChecker.js';
import { parseRoleFilters, buildRoleFilterSql, roleIdsSubquery, applyRoleVisibility } from '../utils/roleFilters.js';
import { hiddenRoleIdsOf, hiddenFragment, visiblePendingActionSql } from '../utils/roleAccess.js';
import { computeAging } from '../utils/aging.js';
import { fetchSlaBreachRows, buildHiringFunnelSnapshot } from '../utils/hiringFunnelSnapshot.js';
import { buildSlaByRole, RoleMeta } from '../utils/slaByRole.js';
import { isLowPipeline } from '../utils/lowPipeline.js';
import { countUnmatchedCandidates } from '../utils/unmatchedCandidates.js';
import { isNamedHiringManager, namedHiringManagerSql } from '../utils/hiringManagers.js';
import { isSourcingEnabled, OPEN_ROLE_STATUSES } from '../utils/sourcingConfig.js';
import { maybeRunSourcingCheck } from '../jobs/sourcingChecker.js';
import { loadSettings } from '../services/sourcingSettings.js';
import { ageDays, describeException } from '../utils/sourcingDescribe.js';

// ─── Compute-on-read SLA trigger ──────────────────────────────────────────────
// Vercel Hobby tier only supports daily cron, not the 15-min interval the SLA
// checker needs. Instead of an always-on scheduler, run the same check
// opportunistically on dashboard load — the moment SLA data actually needs to
// be fresh. Throttled to avoid re-running on every request if polled often.
let lastSlaCheckAt = 0;
const SLA_CHECK_THROTTLE_MS = 3 * 60 * 1000; // 3 minutes

async function maybeRunSlaCheck(): Promise<void> {
  const now = Date.now();
  if (now - lastSlaCheckAt < SLA_CHECK_THROTTLE_MS) return;
  lastSlaCheckAt = now;
  try {
    await runSlaCheck();
  } catch (err) {
    console.error('[SLA] compute-on-read check failed:', err);
  }
}

const router = Router();
router.use(authenticate);

const FIRST_INTERVIEW_IDX = STAGE_ORDER.indexOf('Interview Round 1');
const FIRST_OFFER_IDX     = STAGE_ORDER.indexOf('Offer Released');

// Aging Roles' "no recent candidate movement" flag (2026-09-22 — a role can
// be silently stalling one candidate at a time even while it isn't yet past
// its own Close Target, which the aging_alert red/yellow coloring alone
// won't surface). See last_candidate_activity's own query comment above for
// exactly what counts as "movement" and why a fresh application never does.
const NO_MOVEMENT_DAYS = 3;

// Source Quality's Pass Rate / Hire Rate stage sets (KPI redesign) — derived
// from STAGE_ORDER rather than hardcoded stage-name lists, so a future
// change to the canonical stage order can't silently desync these from the
// rest of the file's own index-based comparisons above. "Shortlisted" was
// retired as a distinct stage (2026-09-01) — being shortlisted now directly
// means reaching Interview Round 1, so that's Pass Rate's new milestone.
const SHORTLISTED_PLUS_STAGES = STAGE_ORDER.slice(STAGE_ORDER.indexOf('Interview Round 1'));
const OFFER_ACCEPTED_PLUS_STAGES = STAGE_ORDER.slice(STAGE_ORDER.indexOf('Offer Accepted'));

// ─── GET /api/dashboard — all Phase 1 metrics in one call ────────────────────
router.get('/', async (req: Request, res: Response) => {
  // Awaited, not fire-and-forget — same rule as JD generation/ResumeIQ (see
  // CLAUDE.md): Vercel can freeze/tear down the function the instant this
  // response is sent, so a detached call here could get cut off mid-loop.
  // That's exactly what was happening: checkApplicationSLAs() sets
  // sla_breach=true as its first statement per application, then does several
  // more awaited queries (candidate/role lookups, the pending_actions
  // insert) — a mid-loop teardown left applications with sla_breach=true and
  // no pending_actions row at all, a gap that grew every time the throttle
  // let this run again. maybeRunSlaCheck() already swallows and logs its own
  // errors, so awaiting it here just guarantees it runs to completion before
  // the response (and before this) goes out — it doesn't change what happens
  // on failure.
  await maybeRunSlaCheck();

  // Master filters (Department/Location/Recruitment Mode/Priority/Status) —
  // same shape and SQL semantics as the Roles summary view's own filters.
  // Every query below is scoped to the matching role set: queries that
  // already join `roles` apply the fragment directly; queries that only
  // touch applications/pending_actions filter via a `role_id IN (subquery)`
  // built from the exact same fragment, so the two can never disagree on
  // what "Department = X" means. roleIdsSubquery() returns null when no
  // filters are active, so the unfiltered (common) path skips the subquery
  // entirely rather than paying for it on every dashboard load.
  const filters = parseRoleFilters(req.query as Record<string, unknown>);

  // A Hiring Manager's dashboard is locked to their own role(s) — every
  // metric on the page, not just an optional filter they could otherwise
  // pick or clear. Enforced here (not just hidden in the UI) so this can't
  // be bypassed by simply not sending role_id, or sending someone else's:
  // whatever role_id/department/etc the client sent is overridden outright
  // for this persona. A sentinel, unmatchable id is used when the HM owns
  // no roles at all (rather than leaving roleIds empty, which
  // buildRoleFilterSql would treat as "no filter" — i.e. everyone's data).
  // The same call also carries req.hiddenRoleIds (restricted roles this caller is not on the allow-list of — whatever the
  // persona) into the filters, so EVERY query below that is built from `filters` leaves those roles out: KPIs, funnel, aging,
  // low pipeline, SLA breaches, source quality, time to fill, velocity, joining risk. The SLA engine itself keeps running over
  // a restricted role (the people allowed to see it still get its alerts); only what is READ here is filtered.
  await applyRoleVisibility(filters, req.user!, hiddenRoleIdsOf(req));

  // Hiring Funnel Snapshot's own owner filter — independent of the master
  // role filters above, scopes just the SLA-breach query/section below.
  const ownerParam = typeof req.query.owner === 'string' &&
    (req.query.owner === 'HR / Recruiter' || req.query.owner === 'Hiring Manager')
    ? req.query.owner : undefined;

  // Run all aggregate queries in parallel
  const [
    roleStats, candidateStats, activeCandidatesByStage, rolesFilledRow, candidatesUnmatched,
    slaBreachRows, founderReviewCount,
    agingRoles, funnelRows, joiningRisk,
    sourceQualityRows, timeToFillRows,
    allStageRows, tatByStageRows,
  ] = await Promise.all([
    // Role counts by priority and status
    (() => {
      const f = buildRoleFilterSql(filters, 1);
      return query<{ priority: string; status: string; count: string }>(`
        SELECT r.priority, r.status, COUNT(*) as count
        FROM roles r
        WHERE r.status NOT IN ('Closed – Filled','Closed – Cancelled')
        ${f.sql}
        GROUP BY r.priority, r.status
      `, f.params);
    })(),

    // Candidate stats — single-row aggregate (KPI redesign): total Active
    // count plus the two score thresholds the new Active Candidates card
    // needs. Superseded the old strong_fit/review/low/unscored bucket
    // shape — nothing besides the old KPI subtitle ever read the
    // review/low/unscored buckets, and strong_fit is replaced outright by
    // the new score_ge_75/score_le_45 pair.
    (() => {
      const scoped = roleIdsSubquery(filters, 1);
      return queryOne<{ total: string; score_ge_75: string; score_le_45: string }>(`
        SELECT
          COUNT(*) AS total,
          COUNT(*) FILTER (WHERE ai_fit_score >= 75) AS score_ge_75,
          COUNT(*) FILTER (WHERE ai_fit_score <= 45) AS score_le_45
        FROM applications
        WHERE status = 'Active'
        ${scoped ? ` AND role_id IN ${scoped.sql}` : ''}
      `, scoped?.params || []);
    })(),

    // Active candidates by current stage (KPI redesign) — mirrors the
    // existing allStageRows velocity query below but Active-only, feeding
    // "candidates at >= Interview Round 1 stage" (current position, not a
    // historical "ever reached" — matches the metric's own present-tense
    // wording).
    (() => {
      const scoped = roleIdsSubquery(filters, 1);
      return query<{ stage: string; count: string }>(`
        SELECT stage, COUNT(*) as count
        FROM applications
        WHERE status = 'Active'
        ${scoped ? ` AND role_id IN ${scoped.sql}` : ''}
        GROUP BY stage
      `, scoped?.params || []);
    })(),

    // Roles filled in the last 30 days (KPI redesign) — mined from the same
    // activity_log status-change trail roles.ts's PATCH already writes on
    // every transition (the tat_by_stage query below already mines this
    // same table for a different event type), so no schema change needed.
    (() => {
      const f = buildRoleFilterSql(filters, 1);
      return queryOne<{ count: string }>(`
        SELECT COUNT(DISTINCT al.role_id) as count
        FROM activity_log al
        JOIN roles r ON r.id = al.role_id
        WHERE al.event_type = 'Status Changed' AND al.new_value = 'Closed – Filled'
          AND al.created_at >= NOW() - INTERVAL '30 days'
        ${f.sql}
      `, f.params);
    })(),

    // Unmatched candidates (KPI redesign; merged 2026-09-05 with the
    // Candidates page's old separate "Unlinked candidates" banner — see
    // utils/unmatchedCandidates.ts) — count-only. Not scoped by the master
    // role filters — these candidates have no role_id by definition, so any
    // active filter makes this number incoherent; the frontend shows N/A in
    // that case rather than sending a filter this query can't honor.
    countUnmatchedCandidates(hiddenRoleIdsOf(req)),

    // SLA breach rows — every unresolved pending_actions row produced by the
    // stage-driven breach engine (slaChecker.ts's STAGE_SLA_ACTION_TYPES),
    // joined to its application for current stage/candidate id. Feeds BOTH
    // the merged KPI card (sla_breach_total/by_owner) and the
    // hiring_funnel_snapshot drill-down below, so the two numbers can never
    // disagree. The section-local owner filter (ownerParam) scopes this
    // query only — it's independent of the page's master role filters.
    fetchSlaBreachRows(filters, ownerParam),

    // Founder Review pending count — a separate, untouched mechanism (not
    // stage-driven), scoped by the same master role filters for consistency.
    (() => {
      const scoped = roleIdsSubquery(filters, 1);
      return queryOne<{ count: string }>(`
        SELECT COUNT(*) as count
        FROM pending_actions pa
        LEFT JOIN applications a ON a.id = pa.application_id
        WHERE pa.resolved=false AND pa.action_type='Founder Review'
          ${scoped ? ` AND COALESCE(a.role_id, pa.role_id) IN ${scoped.sql}` : ''}
      `, scoped?.params || []);
    })(),

    // Roles feeding BOTH the Aging Roles table (Approved/Live – Sourcing/On
    // Hold, every role in that set — not just overdue ones, per the
    // 2026-09-01 "show days open for everyone, only highlight what's
    // actually overdue" decision) AND avg_active_role_age_days's "open
    // roles" population (Live – Sourcing/Approved/Under Review — a
    // deliberately different 3-status set, see below). The union of both
    // sets is fetched once here; each consumer filters down to its own
    // subset in JS rather than paying for two near-identical queries.
    (() => {
      const f = buildRoleFilterSql(filters, 1);
      return query<{ id: string; title: string; priority: string; hiring_manager_name: string;
               start_date: string; target_closure_date: string; status: string;
               active_count: string; shortlisted_scored_count: string; shortlisted_count: string; scored_above_60_count: string;
               last_candidate_activity: string | null }>(`
        SELECT r.id, r.title, r.priority, r.hiring_manager_name,
               r.start_date, r.target_closure_date, r.status,
               COUNT(a.id) FILTER (WHERE a.status='Active') AS active_count,
               COUNT(a.id) FILTER (WHERE a.status='Active' AND a.stage <> 'Applied and Screened' AND a.ai_fit_score > 60) AS shortlisted_scored_count,
               -- The two intermediate steps of the pipeline breakdown the Low Pipeline Roles
               -- module shows (Pipeline -> scored above 60 -> shortlisted -> both). Same
               -- definitions as the two counts above, so the four numbers always nest:
               -- shortlisted_scored <= shortlisted, scored_above_60 <= active.
               COUNT(a.id) FILTER (WHERE a.status='Active' AND a.stage <> 'Applied and Screened') AS shortlisted_count,
               COUNT(a.id) FILTER (WHERE a.status='Active' AND a.ai_fit_score > 60) AS scored_above_60_count,
               -- "No recent candidate movement" flag input: the latest
               -- activity_log row actually tied to an application under this
               -- role (application_id IS NOT NULL excludes role-metadata-only
               -- rows like 'Role Updated'/'JD Generated'), minus the two
               -- event_types that fire purely from a NEW application arriving
               -- rather than someone acting on an existing one.
               --
               -- Deliberately NOT applications.last_updated/updated_at — both
               -- get bumped by the automatic, synchronous ResumeIQ-scoring
               -- UPDATE that fires once per application at creation (updated_at
               -- via applications_updated_at's BEFORE UPDATE trigger, which
               -- fires on literally any UPDATE with no way to exclude one) and
               -- neither is safely comparable against application_date either,
               -- since Naukri-imported rows deliberately backdate
               -- application_date to the candidate's real Naukri apply date —
               -- sometimes days before the row is actually inserted here — so
               -- "last_updated > application_date" would already be true the
               -- instant such a row is created, with zero real activity yet.
               (SELECT MAX(al.created_at) FROM activity_log al
                WHERE al.role_id = r.id AND al.application_id IS NOT NULL
                  AND al.event_type NOT IN ('Application Created', 'ResumeIQ Scoring Completed', 'Portfolio Review Completed')
               ) AS last_candidate_activity
        FROM roles r
        LEFT JOIN applications a ON a.role_id = r.id
        WHERE r.status IN ('Approved','Live – Sourcing','Under Review','On Hold')
        ${f.sql}
        GROUP BY r.id
        ORDER BY r.priority, r.start_date
      `, f.params);
    })(),

    // Hiring funnel — every candidate who ever reached each stage, broken
    // down by what became of them (Active/Rejected/Withdrawn/Hold for
    // Future), not just those still actively sitting there. Grouped by
    // (stage, status) in one query; JS below fills in every canonical stage
    // (even ones with zero rows here) so a role/filter where every
    // candidate at a stage has since been rejected doesn't make that stage
    // vanish from the funnel entirely — it used to, when this only counted
    // status='Active'.
    (() => {
      const scoped = roleIdsSubquery(filters, 1);
      return query<{ stage: string; status: string; count: string }>(`
        SELECT stage, status, COUNT(*) as count
        FROM applications
        WHERE status IN ('Active','Rejected','Withdrawn','Hold for Future')
        ${scoped ? ` AND role_id IN ${scoped.sql}` : ''}
        GROUP BY stage, status
      `, scoped?.params || []);
    })(),

    // Joining risk — Offer Accepted with auto flag or no contact > 5 days
    (() => {
      const f = buildRoleFilterSql(filters, 1);
      return query<{ id: string; candidate_name: string; role_title: string;
               joining_confidence: string; last_hr_contact: string; offer_joining_date: string }>(`
        SELECT a.id, c.full_name AS candidate_name, r.title AS role_title,
               a.joining_confidence, a.last_hr_contact, a.offer_joining_date
        FROM applications a
        JOIN candidates c ON c.id = a.candidate_id
        JOIN roles r ON r.id = a.role_id
        WHERE a.stage = 'Offer Accepted'
          AND a.status = 'Active'
          AND (a.joining_risk_auto_flag = true
               OR a.joining_confidence = 'Low'
               OR (a.last_hr_contact IS NOT NULL AND a.last_hr_contact < NOW() - INTERVAL '5 days'))
        ${f.sql}
      `, f.params);
    })(),

    // Source Quality (Phase 2, PRD §18; redefined for the KPI redesign) —
    // pass rate = reached Shortlisted stage or higher, hire rate = reached
    // Offer Accepted stage or higher (both derived from STAGE_ORDER rather
    // than a hardcoded single-stage check, so "or higher" is exact).
    // Computed over full history, not status='Active' only — a lagging
    // quality measure, not a live-state snapshot: restricting to Active
    // would make hire_rate collapse toward 0% for every channel, since a
    // hired candidate's status is 'Joined', not 'Active'.
    //
    // Grouped by candidates.source, NOT applications.source_channel — the
    // latter was retired as a collected field the moment "Add candidate"
    // moved to the unified 5-value Source vocabulary on the candidate
    // itself (2026-08-24, commit 2092a54 "drop Source channel"). Since then
    // source_channel has only ever been set by a handful of link-flows
    // (Job Application Form reconciliation, Talent Pool Reactivation,
    // Manual Add) and reports whatever pre-2026-08-24 values happened to
    // exist otherwise — an 8-value legacy vocabulary (Naukri, IIMJobs,
    // Employee Referral, WhatsApp Forward, Google Form, ...) that most new
    // candidates never get tagged with at all. candidates.source is what
    // every current candidate actually gets, from the same finalized list
    // RECRUITMENT_CHANNELS uses for a role's own Recruitment Mode. Aliased
    // back to source_channel so the API response shape and every existing
    // consumer (frontend, role closure summary PDF) stay unchanged.
    (() => {
      const scoped = roleIdsSubquery(filters, 3);
      return query<{ source_channel: string; n: string; engaged: string; hired: string }>(`
        SELECT c.source AS source_channel,
               COUNT(*) AS n,
               COUNT(*) FILTER (WHERE a.stage = ANY($1::text[])) AS engaged,
               COUNT(*) FILTER (WHERE a.stage = ANY($2::text[])) AS hired
        FROM applications a
        JOIN candidates c ON c.id = a.candidate_id
        WHERE c.source IS NOT NULL AND c.source <> ''
        ${scoped ? ` AND a.role_id IN ${scoped.sql}` : ''}
        GROUP BY c.source ORDER BY n DESC
      `, [SHORTLISTED_PLUS_STAGES, OFFER_ACCEPTED_PLUS_STAGES, ...(scoped?.params || [])]);
    })(),

    // Time to Fill (Phase 2, PRD §18) — literally AVG(offer_accepted_date -
    // start_date), per priority. start_date is role Open Date (same field
    // aging_roles' days_open already uses), so this is "time from req-open
    // to offer-accepted." No status filter — an accepted offer is a real
    // historical fact regardless of what happened after.
    (() => {
      const f = buildRoleFilterSql(filters, 1);
      return query<{ priority: string; n: string; avg_days: string | null }>(`
        SELECT r.priority, COUNT(*) AS n,
               AVG(a.offer_accepted_date - r.start_date) AS avg_days
        FROM applications a JOIN roles r ON r.id = a.role_id
        WHERE a.offer_accepted_date IS NOT NULL AND r.start_date IS NOT NULL
        ${f.sql}
        GROUP BY r.priority
      `, f.params);
    })(),

    // Operational Velocity (items #10/#29) — every application's current
    // (frozen-on-rejection) stage, regardless of status, for the
    // interview-to-offer ratio: unlike the Hiring Funnel/rejected-by-stage
    // queries above, this deliberately does NOT filter by status, since a
    // candidate who interviewed and was later rejected still "reached
    // interview" for this ratio's purpose.
    (() => {
      const scoped = roleIdsSubquery(filters, 1);
      return query<{ stage: string; count: string }>(`
        SELECT stage, COUNT(*) as count
        FROM applications
        WHERE 1=1
        ${scoped ? ` AND role_id IN ${scoped.sql}` : ''}
        GROUP BY stage
      `, scoped?.params || []);
    })(),

    // Turnaround time per stage, in hours — derived entirely from existing
    // 'Stage Changed' activity_log rows (applications.ts's logActivity),
    // no new schema needed. Each Stage-Changed event's new_value is the
    // stage being entered at created_at; LEAD gives the timestamp of the
    // NEXT stage change for the same application, i.e. when that stage was
    // left. The 'Applied and Screened' segment (entered at application_date,
    // left at the application's first-ever Stage Changed event) is unioned
    // in separately since nothing ever logs "entering Applied and Screened"
    // as an event.
    // Rows with no left_at yet (still sitting in that stage) are excluded —
    // an open-ended stay isn't a turnaround time yet.
    (() => {
      const scoped = roleIdsSubquery(filters, 1);
      const roleJoin = scoped ? `JOIN applications ra ON ra.id = al.application_id AND ra.role_id IN ${scoped.sql}` : '';
      const appliedRoleJoin = scoped ? `AND a.role_id IN ${scoped.sql}` : '';
      return query<{ stage: string; avg_hours: string; n: string }>(`
        WITH events AS (
          SELECT al.application_id, al.new_value AS stage, al.created_at AS entered_at,
                 LEAD(al.created_at) OVER (PARTITION BY al.application_id ORDER BY al.created_at) AS left_at
          FROM activity_log al
          ${roleJoin}
          WHERE al.event_type = 'Stage Changed' AND al.application_id IS NOT NULL
        ),
        applied_segment AS (
          SELECT a.id AS application_id, 'Applied and Screened' AS stage, a.application_date AS entered_at,
                 MIN(al.created_at) AS left_at
          FROM applications a
          JOIN activity_log al ON al.application_id = a.id AND al.event_type = 'Stage Changed'
          WHERE 1=1 ${appliedRoleJoin}
          GROUP BY a.id, a.application_date
        ),
        segments AS (
          SELECT stage, entered_at, left_at FROM events WHERE left_at IS NOT NULL
          UNION ALL
          SELECT stage, entered_at, left_at FROM applied_segment WHERE left_at IS NOT NULL
        )
        SELECT stage, AVG(EXTRACT(EPOCH FROM (left_at - entered_at)) / 3600) AS avg_hours, COUNT(*) AS n
        FROM segments
        GROUP BY stage
      `, scoped?.params || []);
    })(),
  ]);

  // ── Build metrics ───────────────────────────────────────────────────────────
  const openRolesByPriority: Record<string, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
  let openRolesCount = 0;
  // Roles by status — every status roleStats saw, not just the "open" subset
  // above (which only counts Live – Sourcing/Approved/Under Review). Replaces
  // the dashboard's old free-form role-Status filter with a direct count.
  const rolesByStatus: Record<string, number> = {};
  for (const row of roleStats) {
    rolesByStatus[row.status] = (rolesByStatus[row.status] || 0) + parseInt(row.count);
    if (['Live – Sourcing','Approved','Under Review'].includes(row.status)) {
      openRolesByPriority[row.priority] = (openRolesByPriority[row.priority] || 0) + parseInt(row.count);
      openRolesCount += parseInt(row.count);
    }
  }

  const activeCandidates = parseInt(candidateStats?.total || '0');
  const candidatesScoreGe75 = parseInt(candidateStats?.score_ge_75 || '0');
  const candidatesScoreLe45 = parseInt(candidateStats?.score_le_45 || '0');

  // Active candidates currently at Interview Round 1 or later — current
  // stage position (frozen only on rejection, and this is Active-only
  // anyway), matching the metric's own present-tense "candidates AT" wording.
  let candidatesAtInterview1Plus = 0;
  for (const row of activeCandidatesByStage) {
    if (STAGE_ORDER.indexOf(row.stage) >= FIRST_INTERVIEW_IDX) candidatesAtInterview1Plus += parseInt(row.count);
  }

  const rolesFilledLast30d = parseInt(rolesFilledRow?.count || '0');

  // ── Compute aging for each role ─────────────────────────────────────────────
  const rolesWithAging = agingRoles.map(r => {
    const { days_open, days_overdue, aging_alert } = computeAging(
      r.start_date || null, r.target_closure_date || null, r.priority as Priority, r.status
    );
    // No qualifying activity ever, or the most recent one is more than
    // NO_MOVEMENT_DAYS old — independent of aging_alert, since a role can be
    // stalled at the candidate level regardless of where it sits against its
    // own Close Target.
    const no_recent_candidate_activity = !r.last_candidate_activity
      || (Date.now() - new Date(r.last_candidate_activity).getTime()) > NO_MOVEMENT_DAYS * 86400000;
    return {
      ...r, days_open, days_overdue, aging_alert,
      active_count: parseInt(r.active_count || '0'),
      shortlisted_scored_count: parseInt(r.shortlisted_scored_count || '0'),
      shortlisted_count: parseInt(r.shortlisted_count || '0'),
      scored_above_60_count: parseInt(r.scored_above_60_count || '0'),
      no_recent_candidate_activity,
    };
  });

  const redAlertRoles   = rolesWithAging.filter(r => r.aging_alert === 'red').length;
  // Low pipeline (2026-10-05): fewer than 3 shortlisted candidates AND fewer than 8
  // Active candidates in the pipeline — see utils/lowPipeline.ts. History: it was
  // "< 5 active" (any stage/score), then Hiring SOP v2.1 §4.2 made it "< 3 shortlisted
  // AND scored above 60"; the score condition was dropped on request, a pipeline-size
  // cap added so a role with a large pool of applicants who simply haven't been
  // shortlisted yet doesn't read as "thin". shortlisted_scored_count is still returned
  // (and shown) as information.
  const lowPipelineRoles = rolesWithAging.filter(isLowPipeline);

  // Average active role age (KPI redesign) — mean days_open over the "open
  // roles" set (Live – Sourcing/Approved/Under Review), a deliberately
  // different 3-status population than the Aging Roles table below (which
  // wants On Hold instead of Under Review) — both are carved out of the
  // same shared agingRoles query rather than paying for two near-identical
  // ones. Roles with no start_date yet (not yet approved) are excluded
  // rather than counted as 0 — age isn't meaningful for them yet.
  const rolesWithRealAge = rolesWithAging.filter(r =>
    !!r.start_date && ['Live – Sourcing', 'Approved', 'Under Review'].includes(r.status)
  );
  const avgActiveRoleAgeDays = rolesWithRealAge.length > 0
    ? Math.round(rolesWithRealAge.reduce((sum, r) => sum + r.days_open, 0) / rolesWithRealAge.length)
    : null;

  // Aging Roles table population (2026-09-01) — every role currently
  // Approved, Live – Sourcing, or On Hold, shown with its own days-open
  // figure regardless of whether it's actually overdue; only a genuinely
  // overdue Approved/Live – Sourcing role gets the red/yellow highlight
  // (On Hold never does — computeAging() already returns 'ok' for it, per
  // the "aging SLA only applies to Approved/Live – Sourcing" rule).
  const agingTableRoles = rolesWithAging.filter(r =>
    ['Approved', 'Live – Sourcing', 'On Hold'].includes(r.status)
  );

  // ── SLA breach total + by-owner (the merged KPI card) ───────────────────────
  // A Hiring Manager's KPI number is scoped to just their own queue (matching
  // the old total_pending_actions' persona-scoping) — the Hiring Funnel
  // Snapshot section below stays unscoped/company-wide regardless of
  // persona, same as the old "Pending Actions by Owner" board's columns
  // always showed everyone's items to every viewer.
  // responsible_person can name several people (a role with co-Hiring-Managers, or a round with several interviewers —
  // comma-joined), so "is this row mine" is a whole-name match against any of them, not equality with the whole string.
  const kpiScopedRows = req.user!.persona === 'hiring_manager'
    ? slaBreachRows.filter(pa =>
        pa.owner_type === 'Hiring Manager' &&
        isNamedHiringManager(req.user!.name, pa.responsible_person)
      )
    : slaBreachRows;

  const slaBreachByOwner: Record<string, number> = { 'HR / Recruiter': 0, 'Hiring Manager': 0 };
  for (const pa of kpiScopedRows) {
    slaBreachByOwner[pa.owner_type] = (slaBreachByOwner[pa.owner_type] || 0) + 1;
  }
  const slaBreachTotal = kpiScopedRows.length;

  // SLA type/stage with the highest count (KPI redesign) — derived from the
  // same kpiScopedRows array used just above, so a Hiring Manager viewer's
  // breakdown stays consistently scoped to their own queue. Ties break on
  // first-seen order (stable, since object key insertion order is
  // preserved for string keys) — an acceptable simplification for a KPI
  // subtitle, not presented as a precise ranking.
  function topByCount(rows: typeof kpiScopedRows, key: 'action_type' | 'current_stage'): { value: string; count: number } | null {
    const counts: Record<string, number> = {};
    for (const pa of rows) {
      const k = pa[key];
      if (!k) continue;
      counts[k] = (counts[k] || 0) + 1;
    }
    let best: { value: string; count: number } | null = null;
    for (const [value, count] of Object.entries(counts)) {
      if (!best || count > best.count) best = { value, count };
    }
    return best;
  }
  const topType  = topByCount(kpiScopedRows, 'action_type');
  const topStage = topByCount(kpiScopedRows, 'current_stage');

  // ── Hiring Funnel Snapshot — kept in this response for backward
  // compatibility (existing tests assert it here), but the frontend's
  // HiringFunnelSnapshot component no longer fetches it this way — see
  // GET /dashboard/funnel-snapshot below, which computes only this and
  // nothing else. Building it here from slaBreachRows (already fetched
  // above for the merged KPI card) is pure JS, no extra query.
  const hiringFunnelSnapshot = buildHiringFunnelSnapshot(slaBreachRows);

  // ── Source Quality — pass_rate/hire_rate/contribution_pct as 0-100, 1 decimal
  const round1 = (n: number) => Math.round(n * 10) / 10;
  const sourceTotalN = sourceQualityRows.reduce((sum, r) => sum + parseInt(r.n), 0);
  const sourceQuality = sourceQualityRows.map(r => {
    const n = parseInt(r.n);
    return {
      source_channel: r.source_channel,
      n,
      pass_rate: n > 0 ? round1((parseInt(r.engaged) / n) * 100) : 0,
      hire_rate: n > 0 ? round1((parseInt(r.hired) / n) * 100) : 0,
      contribution_pct: sourceTotalN > 0 ? round1((n / sourceTotalN) * 100) : 0,
    };
  });

  // ── Time to Fill — weighted mean across priorities (KPI redesign: only the
  // overall figure is surfaced now, relocated into the Open Roles card; the
  // by-priority breakdown had no consumer besides the removed standalone
  // card, so it's dropped rather than kept as unused surface).
  let weightedSum = 0;
  let totalFilled = 0;
  for (const row of timeToFillRows) {
    const n = parseInt(row.n);
    const avgDays = row.avg_days != null ? Number(row.avg_days) : null;
    if (avgDays != null) {
      weightedSum += avgDays * n;
      totalFilled += n;
    }
  }
  const avgTimeToFillDays = totalFilled > 0 ? round1(weightedSum / totalFilled) : null;

  // ── Hiring funnel — every canonical stage, every status ─────────────────────
  // Always includes all 13 stages (even ones with zero rows in funnelRows),
  // so a filtered view where every candidate at a stage has since moved off
  // 'Active' doesn't make that stage disappear from the funnel.
  type FunnelCounts = { active: number; rejected: number; withdrawn: number; hold_for_future: number };
  const funnelByStage: Record<string, FunnelCounts> = {};
  for (const stage of STAGE_ORDER) funnelByStage[stage] = { active: 0, rejected: 0, withdrawn: 0, hold_for_future: 0 };
  for (const row of funnelRows) {
    const bucket = funnelByStage[row.stage];
    if (!bucket) continue; // a retired stage name from old data — nothing current can be sitting there
    const n = parseInt(row.count);
    if (row.status === 'Active') bucket.active = n;
    else if (row.status === 'Rejected') bucket.rejected = n;
    else if (row.status === 'Withdrawn') bucket.withdrawn = n;
    else if (row.status === 'Hold for Future') bucket.hold_for_future = n;
  }
  const hiringFunnel = STAGE_ORDER.map(stage => ({ stage, ...funnelByStage[stage] }));

  // rejected_by_stage kept as its own top-level field (same shape as before)
  // since biggest_drop_off below reads it directly — now just derived from
  // the funnel query above instead of its own separate query.
  const rejectedByStage: Record<string, number> = {};
  for (const stage of STAGE_ORDER) rejectedByStage[stage] = funnelByStage[stage].rejected;

  // Response contract for rejected_by_stage is sparse — only stages with an
  // actual rejection appear as keys (pre-existing shape, unchanged by the
  // funnel rework above). rejectedByStage itself stays dense internally
  // since biggestDropOff below needs the zero-filtered view either way.
  const rejectedByStageSparse: Record<string, number> = Object.fromEntries(
    Object.entries(rejectedByStage).filter(([, c]) => c > 0)
  );

  // ── Operational Velocity (items #10/#29) ────────────────────────────────────
  // Interview-to-offer ratio: of everyone who ever reached an interview
  // round (regardless of what happened after — rejected, withdrawn, hired),
  // what fraction reached Offer Released or beyond. stage never resets on
  // rejection (see rejected-by-stage above), so a stage index comparison on
  // the current, possibly-frozen stage correctly captures "furthest reached."
  let interviewedCount = 0;
  let offeredCount = 0;
  for (const row of allStageRows) {
    const idx = STAGE_ORDER.indexOf(row.stage);
    if (idx < 0) continue;
    const count = parseInt(row.count);
    if (idx >= FIRST_INTERVIEW_IDX) interviewedCount += count;
    if (idx >= FIRST_OFFER_IDX) offeredCount += count;
  }
  const interviewToOfferRatio = interviewedCount > 0 ? round1((offeredCount / interviewedCount) * 100) : null;

  // Turnaround time per stage, sorted slowest-first — "where is time being
  // wasted" is directly the top of this list. Filtered to the current
  // canonical stage list — activity_log can carry 'Stage Changed' rows
  // naming stages retired in an earlier rework (e.g. 'Screening Call'),
  // which would otherwise show up as a stage nobody can currently be in.
  const tatByStage = tatByStageRows
    .filter(r => STAGE_ORDER.includes(r.stage))
    .map(r => ({ stage: r.stage, avg_hours: round1(Number(r.avg_hours)), n: parseInt(r.n) }))
    .sort((a, b) => b.avg_hours - a.avg_hours);

  // Biggest drop-off — the single stage with the most rejections, already
  // computed above for the funnel subtext; surfaced here as one clear
  // callout rather than making the caller scan the whole map.
  // rejectedByStage is now dense (every stage present, many at 0) since it's
  // derived from the funnel map above — filter out zero-count stages first
  // so this stays null when there are truly no rejections anywhere, same as
  // when rejectedByStage used to be a sparse, rejections-only map.
  const biggestDropOff = Object.entries(rejectedByStage).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1])[0];

  // Rejection RATE per stage (rejected / everyone who ever reached that
  // stage) — a separate callout from the raw-count version above, since the
  // two can point at different stages: a high-volume early stage (e.g.
  // Resume Review) racks up the most rejections in absolute terms simply by
  // funneling everyone through it, while a later stage with far fewer
  // candidates can reject a much larger share of the ones it does see.
  // Shown alongside biggest_drop_off rather than replacing it — by design
  // decision, not a bug fix.
  const biggestDropOffByRate = STAGE_ORDER
    .map(stage => {
      const b = funnelByStage[stage];
      const total = b.active + b.rejected + b.withdrawn + b.hold_for_future;
      return { stage, count: b.rejected, rate: total > 0 ? round1((b.rejected / total) * 100) : 0 };
    })
    .filter(s => s.count > 0)
    .sort((a, b) => b.rate - a.rate)[0];

  res.json({
    metrics: {
      open_roles_count:            openRolesCount,
      open_roles_by_priority:      openRolesByPriority,
      avg_active_role_age_days:    avgActiveRoleAgeDays,
      avg_time_to_fill_days:       avgTimeToFillDays,
      roles_filled_last_30d:       rolesFilledLast30d,
      active_candidates:           activeCandidates,
      candidates_score_ge_75:      candidatesScoreGe75,
      candidates_score_le_45:      candidatesScoreLe45,
      candidates_at_interview1_plus: candidatesAtInterview1Plus,
      candidates_unmatched:        candidatesUnmatched,
      sla_breach_total:            slaBreachTotal,
      sla_breach_by_owner:         slaBreachByOwner,
      sla_breach_top_type:         topType ? { type: topType.value, count: topType.count } : null,
      sla_breach_top_stage:        topStage ? { stage: topStage.value, count: topStage.count } : null,
      red_aging_roles:             redAlertRoles,
      founder_review_pending:      parseInt(founderReviewCount?.count || '0'),
      joining_risk_count:          joiningRisk.length,
    },
    hiring_funnel_snapshot: hiringFunnelSnapshot,
    aging_roles:   agingTableRoles,
    low_pipeline:  lowPipelineRoles,
    roles_by_status: rolesByStatus,
    source_quality:     sourceQuality,
    hiring_funnel: hiringFunnel,
    rejected_by_stage: rejectedByStageSparse,
    velocity: {
      interview_to_offer_ratio: interviewToOfferRatio,
      interviewed_count: interviewedCount,
      offered_count: offeredCount,
      tat_by_stage: tatByStage,
      biggest_drop_off: biggestDropOff ? { stage: biggestDropOff[0], count: biggestDropOff[1] } : null,
      biggest_drop_off_by_rate: biggestDropOffByRate || null,
    },
    joining_risk:  joiningRisk,
  });
});

// ─── GET /api/dashboard/funnel-snapshot — just the Hiring Funnel Snapshot ─────
// section's own data. Split out from the main GET / above (RCA, 2026-08-30):
// HiringFunnelSnapshot.tsx used to call the full dashboard endpoint on every
// load AND on every local owner/role-rail change inside that section alone —
// duplicating all 13 of the main endpoint's other, unrelated queries (role
// stats, aging roles, source quality, time-to-fill, velocity, etc.) just to
// refresh this one section. This route runs only the one query this section
// actually needs. Same filter/owner semantics as the main route (parses the
// same query params the same way), so switching the frontend to call this
// instead changes nothing about what shows up — only how much work it costs.
router.get('/funnel-snapshot', async (req: Request, res: Response) => {
  await maybeRunSlaCheck();

  const filters = parseRoleFilters(req.query as Record<string, unknown>);
  await applyRoleVisibility(filters, req.user!, hiddenRoleIdsOf(req));

  const ownerParam = typeof req.query.owner === 'string' &&
    (req.query.owner === 'HR / Recruiter' || req.query.owner === 'Hiring Manager')
    ? req.query.owner : undefined;

  const slaBreachRows = await fetchSlaBreachRows(filters, ownerParam);
  res.json({ hiring_funnel_snapshot: buildHiringFunnelSnapshot(slaBreachRows) });
});

// ─── GET /api/dashboard/sla-by-role — SLA breaches per open role, split by stage ─
// Feeds the "SLA breaches by role" stacked bar chart under the Hiring Funnel
// Snapshot. Built from the very same unresolved-breach rows as the snapshot (same
// master filters, same owner toggle, same Hiring Manager role lock), just grouped by
// role then stage instead of stage then breach type. Open roles only; breaches on
// roles that aren't open (closed, cancelled, draft) are counted in not_open_roles so the totals still reconcile.
router.get('/sla-by-role', async (req: Request, res: Response) => {
  await maybeRunSlaCheck();

  const filters = parseRoleFilters(req.query as Record<string, unknown>);
  await applyRoleVisibility(filters, req.user!, hiddenRoleIdsOf(req));

  const ownerParam = typeof req.query.owner === 'string' &&
    (req.query.owner === 'HR / Recruiter' || req.query.owner === 'Hiring Manager')
    ? req.query.owner : undefined;

  const rows = await fetchSlaBreachRows(filters, ownerParam);
  const roleIds = [...new Set(rows.map(r => r.effective_role_id).filter((id): id is string => !!id))];
  const roleRows = roleIds.length
    ? await query<RoleMeta>(
        `SELECT id, title, status, priority, hiring_manager_name FROM roles WHERE id = ANY($1::text[])`, [roleIds])
    : [];
  res.json(buildSlaByRole(rows, new Map(roleRows.map(r => [r.id, r]))));
});

// ─── GET /api/dashboard/sourcing — Sourcing execution & accountability ──────────
// A separate lazy endpoint (like /sla-by-role): the main GET /dashboard payload is untouched. Same master filters and the
// same Hiring Manager role lock. Exceptions are the section: what was committed, what actually happened, the next action.
// Provisional (shadow) signals are shown to HR-tier/Leadership only and flagged; a Hiring Manager gets live exceptions on
// their own roles with nothing prospect-level (a plan holds none in P1 anyway).
router.get('/sourcing', async (req: Request, res: Response) => {
  if (!isSourcingEnabled()) { res.json({ enabled: false }); return; }
  try {
    await maybeRunSourcingCheck();
    const filters = parseRoleFilters(req.query as Record<string, unknown>);
    await applyRoleVisibility(filters, req.user!, hiddenRoleIdsOf(req));
    const isHm = req.user!.persona === 'hiring_manager';
    const sub = roleIdsSubquery(filters, 1);
    const scope = sub ? ` AND r.id IN ${sub.sql}` : '';
    const params = sub ? sub.params : [];
    const OPEN = OPEN_ROLE_STATUSES as unknown as string[];
    const openParam = `$${params.length + 1}`;
    const settings = await loadSettings();

    const [exRows, planCounts, rolesCount, onTime, overdue] = await Promise.all([
      query<{ id: string; plan_id: string; role_id: string; title: string; priority: string; channel: string; type: string; status: string; severity: number;
              is_shadow: boolean; detected_at: Date; evidence: Record<string, unknown>; snooze_until: string | null; blocker_due: string | null }>(
        `SELECT e.id::text AS id, p.id::text AS plan_id, r.id AS role_id, r.title, r.priority, e.channel, e.type, e.status, e.severity, e.is_shadow, e.detected_at,
                e.evidence, to_char(e.snooze_until,'YYYY-MM-DD') AS snooze_until, to_char(e.blocker_due,'YYYY-MM-DD') AS blocker_due
           FROM sourcing_exceptions e JOIN sourcing_plans p ON p.id = e.plan_id JOIN roles r ON r.id = p.role_id
          WHERE e.status IN ('open','blocked','snoozed') AND r.status = ANY(${openParam}::text[])${scope}
          ORDER BY e.is_shadow, e.severity DESC, e.detected_at`, [...params, OPEN]),
      query<{ status: string; n: string }>(
        `SELECT p.status, count(*) AS n FROM sourcing_plans p JOIN roles r ON r.id = p.role_id
          WHERE (r.status = ANY(${openParam}::text[]) OR p.status = 'paused')${scope} GROUP BY p.status`, [...params, OPEN]),
      queryOne<{ n: string }>(`SELECT count(*) AS n FROM roles r WHERE r.status = ANY(${openParam}::text[])${scope}`, [...params, OPEN]),
      queryOne<{ done: string; on_time: string }>(
        `SELECT count(*) AS done, count(*) FILTER (WHERE l.done_at <= l.was_due_at) AS on_time
           FROM sourcing_commitment_log l JOIN sourcing_commitments c ON c.id = l.commitment_id
           JOIN sourcing_plan_channels ch ON ch.id = c.plan_channel_id JOIN sourcing_plans p ON p.id = ch.plan_id JOIN roles r ON r.id = p.role_id
          WHERE l.done_at >= NOW() - INTERVAL '14 days' AND COALESCE(l.note,'') <> 'Already running at plan activation'
            AND r.status = ANY(${openParam}::text[])${scope}`, [...params, OPEN]),
      queryOne<{ n: string }>(
        `SELECT count(*) AS n FROM sourcing_commitments c JOIN sourcing_plan_channels ch ON ch.id = c.plan_channel_id
           JOIN sourcing_plans p ON p.id = ch.plan_id JOIN roles r ON r.id = p.role_id
          WHERE c.status = 'open' AND c.due_at < NOW() AND p.status = 'active' AND ch.state <> 'excluded'
            AND r.status = ANY(${openParam}::text[])${scope}`, [...params, OPEN]),
    ]);

    const now = new Date();
    const visible = exRows.filter(e => !(isHm && e.is_shadow));
    const live = visible.filter(e => !e.is_shadow);
    const byPriority: Record<string, number> = {};
    for (const e of live.filter(x => x.status === 'open' || x.status === 'blocked')) byPriority[e.priority] = (byPriority[e.priority] ?? 0) + 1;
    const plan = (st: string) => Number(planCounts.find(c => c.status === st)?.n ?? 0);
    const done = Number(onTime?.done ?? 0);

    res.json({
      enabled: true,
      read_only: isHm,
      provisional_until: settings.shadow_until,
      summary: {
        open_roles: Number(rolesCount?.n ?? 0),
        plans_active: plan('active'), plans_draft: plan('draft'), plans_paused: plan('paused'),
        commitments_done_14d: done,
        on_time_pct_14d: done ? Math.round((Number(onTime?.on_time ?? 0) / done) * 100) : null,
        overdue_commitments: Number(overdue?.n ?? 0),
        exceptions_open: live.filter(e => e.status === 'open').length,
        exceptions_blocked: live.filter(e => e.status === 'blocked').length,
        exceptions_snoozed: live.filter(e => e.status === 'snoozed').length,
        provisional_signals: visible.filter(e => e.is_shadow && e.status !== 'snoozed').length,
        by_priority: byPriority,
      },
      exceptions: visible.filter(e => e.status !== 'snoozed').map(e => ({
        id: e.id, plan_id: e.plan_id, role_id: e.role_id, role_title: e.title, priority: e.priority, channel: e.channel, type: e.type,
        status: e.status, provisional: e.is_shadow, severity: e.severity, age_days: ageDays(e.detected_at, now),
        blocker_due: isHm ? null : e.blocker_due,
        ...describeException(e),
      })),
    });
  } catch (err) {
    console.error('[Dashboard] /sourcing failed:', err);
    res.status(500).json({ error: 'Failed to load sourcing execution' });
  }
});

// ─── GET /api/dashboard/pending — just the pending actions queue ──────────────
router.get('/pending', async (req: Request, res: Response) => {
  const persona = req.user!.persona;
  // Restricted roles this caller may not see (any persona). A pending action is about a hidden role when the role of its
  // application (the current one), else its own role_id, is hidden; some writers insert rows with NO role_id (the 'Schedule
  // interview' and 'Founder Review' actions, a few SLA rows), so the application's role is consulted first and a NULL-safe test
  // is used. Applied in SQL before the 100-row LIMIT, so a hidden row can neither show nor push a visible one out of the window.
  const hidden = hiddenRoleIdsOf(req);

  const pendingSql = (ownerFilterSql: string, params: unknown[]): { sql: string; params: unknown[] } => {
    const visibility = hidden.length ? ` AND ${visiblePendingActionSql('pa', 'a', params.length + 1)}` : '';
    return {
      sql: `SELECT pa.*, a.candidate_id
     FROM pending_actions pa
     LEFT JOIN applications a ON a.id = pa.application_id
     WHERE pa.resolved=false ${ownerFilterSql}${visibility}
     ORDER BY pa.priority_level DESC, pa.created_at ASC LIMIT 100`,
      params: hidden.length ? [...params, hidden] : params,
    };
  };
  const runPending = (ownerFilterSql: string, params: unknown[]) => {
    const q = pendingSql(ownerFilterSql, params);
    return query<PendingRow>(q.sql, q.params);
  };
  type PendingRow = { action_type: string; candidate_id: string | null };

  let rows: PendingRow[];
  // `hm_roles`: the roles a Leadership user is ALSO the named Hiring Manager of (see below); [] for everyone else.
  let hm_roles: Array<{ id: string; title: string }> = [];

  if (persona === 'leadership') {
    // Leadership's own queue is the Leadership-owned rows. A Leadership user who is ALSO the named Hiring Manager of
    // some role (roles.hiring_manager_name = their name — the same free-text match every other Hiring Manager rule
    // uses) additionally gets that role's Hiring Manager queue: the rows owned by 'Hiring Manager' that name them,
    // on roles they are the Hiring Manager of. Role-scoped on purpose — it does not turn the persona into a Hiring
    // Manager everywhere (no dashboard lock, no comp hiding), and a Leadership user who is nobody's Hiring Manager
    // gets exactly what they got before.
    //
    // The name is read from users, NOT from the token: at Google sign-in the token carries the Google profile
    // display name (auth.ts: `name ?? user.name`), which can differ from the name an admin keeps in users.name and
    // writes into roles.hiring_manager_name — a mismatch would silently drop the whole Hiring Manager queue. (The
    // Hiring Manager persona's own rules still compare the token name; that predates this and is left as it was.)
    const me = await queryOne<{ name: string }>(`SELECT name FROM users WHERE id = $1`, [req.user!.userId]);
    const myName = me?.name ?? req.user!.name;
    // A role this person is named on but may not see (restricted, not on its allow-list) is not "theirs" here: it never reaches
    // hm_roles, so it opens no Hiring Manager queue and is not listed.
    hm_roles = await query<{ id: string; title: string }>(
      `SELECT id, title FROM roles WHERE ${namedHiringManagerSql('hiring_manager_name', '$1')}${hiddenFragment(hidden, 'id', 2)} ORDER BY title`,
      hidden.length ? [myName, hidden] : [myName]);
    // Two windows of 100, one per owner group: a role with a big pile of unreviewed applicants (one 'Resume Shortlist
    // Pending' row each) must not push the Leadership alerts out of the response, nor a pile of old Leadership rows
    // push the Hiring Manager rows out.
    const [own, hm] = await Promise.all([
      runPending(`AND owner_type='Leadership / Founders'`, []),
      hm_roles.length
        ? runPending(
            `AND owner_type='Hiring Manager'
             AND position(lower(trim($1)) IN lower(coalesce(responsible_person,''))) > 0
             AND COALESCE(a.role_id, pa.role_id) = ANY($2::text[])`, [myName, hm_roles.map(r => r.id)])
        : Promise.resolve([] as PendingRow[]),
    ]);
    rows = [...own, ...hm];
  } else {
    // Each other persona sees their own queue (HR-tier: everything). Hiring managers are further scoped to
    // responsible_person matching their own name — owner_type alone only isolates the HM queue as a whole, not which
    // specific HM each row belongs to. A substring match, not exact equality: checkFeedbackDue (slaChecker.ts)
    // attributes "*Feedback Due" rows to the round's actual interviewer_emails (comma-joined display names when a round
    // has more than one), not the role's single hiring_manager_name — an exact match would never fire for a
    // multi-interviewer round. 'Resume Shortlist Pending' rows are still a single role-HM name, which a substring
    // check also matches safely.
    const params: unknown[] = [];
    let ownerFilter = '';
    if (persona === 'hiring_manager') {
      ownerFilter = `AND owner_type='Hiring Manager' AND position(lower(trim($1)) IN lower(coalesce(responsible_person,''))) > 0`;
      params.push(req.user!.name);
    }
    rows = await runPending(ownerFilter, params);
  }

  // NON_ACTIONABLE_ALERT_TYPES (role-aging/comp-change notices) have no
  // individual attribution and no in-app action at all — split them into
  // their own `alerts` array so "Other Pending Actions" only ever counts
  // genuinely resolvable work (the "get this to 0" set). This has to key on
  // action_type, not owner_type — 'Founder Review' shares owner_type
  // 'Leadership / Founders' with those two but is genuinely actionable
  // (feeds a Leadership user's own founder-flagged Ready-for-Review queue).
  // Nothing is hidden — MyTasks.tsx still renders `alerts` in full, just
  // under a box labeled for what it actually is, per persona.
  const actions = rows.filter(r => !(NON_ACTIONABLE_ALERT_TYPES as readonly string[]).includes(r.action_type));
  const alerts  = rows.filter(r => (NON_ACTIONABLE_ALERT_TYPES as readonly string[]).includes(r.action_type));

  res.json({ actions, alerts, hm_roles });
});

export default router;
