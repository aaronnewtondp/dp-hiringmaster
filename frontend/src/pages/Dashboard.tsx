import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { AlertTriangle, Briefcase, Users, TrendingUp, TrendingDown, Radio, Gauge, Lock } from 'lucide-react';
import { dashboardApi, rolesApi } from '../services/api.ts';
import { DashboardData, Priority, STAGES, PRIORITIES, LOCATIONS, DEPARTMENTS, LOW_PIPELINE_MAX_ACTIVE, LOW_PIPELINE_MAX_SHORTLISTED } from '../types/index.ts';
import { PriorityBadge, AgingBadge, Spinner, EmptyState } from '../components/shared/Badges.tsx';
import MultiSelectFilter from '../components/shared/MultiSelectFilter.tsx';
import HiringFunnelSnapshot from '../components/shared/HiringFunnelSnapshot.tsx';
import SlaBreachesByRole from '../components/shared/SlaBreachesByRole.tsx';
import InfoTooltip from '../components/shared/InfoTooltip.tsx';
import KpiCard from '../components/shared/KpiCard.tsx';
import SourcingExecution from '../components/sourcing/SourcingExecution.tsx';
import { usePersistedState } from '../hooks/usePersistedState.ts';
import { usePruneRoleIds } from '../hooks/usePruneRoleIds.ts';
import { useAuth } from '../contexts/AuthContext.tsx';
import {
  AGING_THRESHOLDS_TEXT, AGE_COLUMN_INFO, DASHBOARD_REFRESH_MINUTES, DASHBOARD_REFRESH_MS, NO_MOVEMENT_DAYS, SLA_ASSIGNMENT_DEADLINE_HOURS,
  SLA_ASSIGNMENT_FEEDBACK_HOURS, SLA_CHECK_THROTTLE_MINUTES, SLA_ESCALATION_HOURS, SLA_HIGH_SCORE_FIT, SLA_HIGH_SCORE_HOURS, SLA_JOINING_RISK_DAYS,
  SLA_STANDARD_HOURS,
} from '../utils/columnInfo.ts';

// SLA breach types, per slaChecker.ts's stage/breach-type engine — kept here
// (not generated from the backend) since these are fixed, named categories
// meant for a human reader, not a live data shape.
// Aging Roles now lists every Approved/Live – Sourcing/On Hold role, not
// just overdue ones (2026-09-01) — sorted red-first so the roles that
// actually need attention still surface at the top of a now-longer list.
const AGING_SEVERITY: Record<'red' | 'yellow' | 'ok', number> = { red: 0, yellow: 1, ok: 2 };

// Every figure comes from the constants in utils/columnInfo.ts, which utils/markerFacts.backend.test.ts checks against jobs/slaChecker.ts.
const SLA_BREACH_TYPES_INFO = (
  <div className="legacy-space-y-1.5">
    <div className="font-medium text-white">SLA breach types</div>
    <ul className="legacy-space-y-1">
      <li><b>Idle Candidate</b> (HR/Admin) — no stage change in {SLA_STANDARD_HOURS}h+ (Reference Check, Pre-Joining Docs, Offer Discussion, Offer Released)</li>
      <li><b>Resume Shortlist Pending</b> (Hiring Manager) — not shortlisted within {SLA_STANDARD_HOURS}h of Applied and Screened ({SLA_HIGH_SCORE_HOURS}h if fit score ≥{SLA_HIGH_SCORE_FIT})</li>
      <li><b>Interview/Founders Round Not Scheduled</b> (HR/Admin) — no round with a date booked within {SLA_STANDARD_HOURS}h of entering that stage ({SLA_HIGH_SCORE_HOURS}h if fit score ≥{SLA_HIGH_SCORE_FIT})</li>
      <li><b>Assignment Not Sent</b> (HR/Admin) — assignment not sent within {SLA_STANDARD_HOURS}h of entering Assignment Round ({SLA_HIGH_SCORE_HOURS}h if fit score ≥{SLA_HIGH_SCORE_FIT})</li>
      <li><b>Interview/Founders Feedback Due</b> (Hiring Manager) — feedback not submitted within {SLA_STANDARD_HOURS}h of the interview ({SLA_HIGH_SCORE_HOURS}h if fit score ≥{SLA_HIGH_SCORE_FIT}); feedback still outstanding {SLA_ESCALATION_HOURS}h after the interview also raises a Leadership-owned "Feedback Overdue — Leadership Escalation" alert alongside it</li>
      <li><b>Assignment Feedback Due</b> (Hiring Manager) — feedback not submitted within {SLA_ASSIGNMENT_FEEDBACK_HOURS}h of the assignment being sent (untouched by the score-tiering above)</li>
      <li><b>Assignment deadline breached</b> (HR/Admin) — the candidate hasn't submitted within {SLA_ASSIGNMENT_DEADLINE_HOURS}h of the assignment being sent</li>
      <li><b>Joining risk — no contact</b> (HR/Admin) — a candidate at Offer Accepted with no HR contact for more than {SLA_JOINING_RISK_DAYS} days, counted from the last logged contact or, if none, from the day the offer was accepted. There is no screen for logging HR contact yet, so it clears when the candidate joins or leaves Active.</li>
    </ul>
    <p>HR/Admin and Hiring Manager show who owns the overdue step. Top type / Top stage = the breach type and stage with the most open breaches. For a Hiring Manager this card counts only breaches assigned to them; the sections below show every breach on their roles.</p>
  </div>
);

// Header cell for the Low pipeline table's four count columns: small, right-aligned and
// allowed to wrap onto two lines ("Shortlisted / >60") so all seven columns fit the card.
const NUM_TH = 'table-th !px-2 !text-[10px] !whitespace-normal leading-tight text-right';

export default function Dashboard() {
  const { user } = useAuth();
  // A Hiring Manager's dashboard is locked to their own role(s) — enforced
  // server-side (dashboard.ts overrides role_id outright for this persona
  // regardless of what's sent), so this is purely about being honest in the
  // UI rather than showing a Role filter that would silently do nothing.
  const isLockedToOwnRole = user?.persona === 'hiring_manager';

  // Master filters — same fields/semantics as the Roles summary view's own
  // filters (backend/src/utils/roleFilters.ts is the single shared
  // implementation), just scoped to the whole dashboard instead of one page:
  // every metric/section below is computed only over roles matching these.
  const [departments, setDepartments] = usePersistedState<string[]>('dashboard.departments', []);
  const [locations,   setLocations]   = usePersistedState<string[]>('dashboard.locations', []);
  const [storedModes,  setModes]      = usePersistedState<string[]>('dashboard.modes', []);
  // A Hiring Manager gets no Recruitment Mode filter (its options come from roles/filter-options, which is not loaded for them),
  // so a mode remembered from another sign-in in this browser must not act as an invisible filter.
  const modes = isLockedToOwnRole ? [] : storedModes;
  const [filterPriorities, setFilterPriorities] = usePersistedState<string[]>('dashboard.priorities', []);
  const [roleIds,      setRoleIds]    = usePersistedState<string[]>('dashboard.roleIds', []);

  const { data: filterOptionsData } = useQuery<{ data: { recruitment_modes: string[]; roles: { id: string; title: string }[] } }>({
    queryKey: ['roles', 'filter-options'],
    queryFn:  () => rolesApi.filterOptions(),
    enabled:  !isLockedToOwnRole,
  });
  const modeOptions = filterOptionsData?.data?.recruitment_modes || [];
  const roleOptions = (filterOptionsData?.data?.roles || []).map(r => ({ value: r.id, label: r.title }));
  usePruneRoleIds(roleIds, setRoleIds, filterOptionsData ? roleOptions : undefined);

  const filterParams: Record<string, string[]> = {};
  if (departments.length)      filterParams.department = departments;
  if (locations.length)        filterParams.location = locations;
  if (modes.length)            filterParams.recruitment_mode = modes;
  if (filterPriorities.length) filterParams.priority = filterPriorities;
  // Never sent for a Hiring Manager — the backend ignores/overrides it for
  // this persona anyway, so sending it would just be misleading.
  if (roleIds.length && !isLockedToOwnRole) filterParams.role_id = roleIds;

  const { data, isLoading, error, refetch, isFetching } = useQuery<{ data: DashboardData }>({
    queryKey: ['dashboard', departments, locations, modes, filterPriorities, roleIds],
    queryFn:  () => dashboardApi.get(filterParams),
    refetchInterval: DASHBOARD_REFRESH_MS,
  });

  if (isLoading) return (
    <div className="flex items-center justify-center h-64"><Spinner size="lg" /></div>
  );
  // Only a load with nothing to show replaces the page. When a background refresh fails, react-query keeps the last good `data`:
  // the page stays and a notice (below) says the numbers may be out of date.
  if (!data) return (
    <EmptyState title="Failed to load dashboard" message="Check your connection and try again" />
  );

  const d = data.data;
  const { metrics, aging_roles, hiring_funnel,
          source_quality, velocity, low_pipeline } = d;

  // Shared canonical order from types/index.ts. hiring_funnel now always
  // carries all 13 stages regardless of filters (the backend fills in zero
  // counts), so every stage renders even when a filtered view has nobody
  // currently Active there — it used to silently vanish when the funnel
  // only counted status='Active' candidates.
  const FUNNEL_ORDER = STAGES;
  const funnelMap = new Map(hiring_funnel.map(f => [f.stage, f]));
  const maxFunnelVal = Math.max(...hiring_funnel.map(f => f.active), 1);

  const hasActiveFilters = departments.length + locations.length + modes.length
    + filterPriorities.length + (isLockedToOwnRole ? 0 : roleIds.length) > 0;
  const clearAllFilters = () => {
    setDepartments([]); setLocations([]); setModes([]); setFilterPriorities([]); setRoleIds([]);
  };

  return (
    <div className="legacy-space-y-6">
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Dashboard</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {`Hiring health overview — refreshes every ${DASHBOARD_REFRESH_MINUTES} minutes, except the Hiring Funnel Snapshot, which updates when you reload the page or come back to it. ` +
              `SLA breaches are re-checked when the page loads, at most once every ${SLA_CHECK_THROTTLE_MINUTES} minutes on each server.`}
          </p>
        </div>
      </div>

      {error && (
        <div role="alert" data-testid="dashboard-refresh-error"
             className="flex items-center justify-between gap-3 flex-wrap rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          <span>Couldn't refresh the dashboard — the numbers below may be out of date.</span>
          <button type="button" onClick={() => { void refetch(); }} disabled={isFetching}
                  className="text-xs font-medium underline hover:no-underline disabled:opacity-50">
            {isFetching ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      )}

      {/* Master filters — every section below reflects these */}
      <div className="flex items-center gap-2 flex-wrap">
        <MultiSelectFilter label="Department"       options={DEPARTMENTS}       selected={departments}      onChange={setDepartments} />
        <MultiSelectFilter label="Location"         options={LOCATIONS}         selected={locations}        onChange={setLocations} />
        {!isLockedToOwnRole && (
          <MultiSelectFilter label="Recruitment Mode" options={modeOptions}       selected={modes}             onChange={setModes} />
        )}
        <MultiSelectFilter label="Priority"         options={PRIORITIES}        selected={filterPriorities} onChange={setFilterPriorities} />
        {isLockedToOwnRole ? (
          <span
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 bg-gray-50 text-xs text-gray-500"
            title="Every metric on this page is scoped to your own role(s) (except Unmatched candidates, which has no role) — this can't be changed"
          >
            <Lock className="w-3 h-3" /> Locked to your role
          </span>
        ) : (
          <MultiSelectFilter label="Role" options={roleOptions} selected={roleIds} onChange={setRoleIds} />
        )}
        {hasActiveFilters && (
          <button onClick={clearAllFilters} className="text-xs text-gray-400 hover:text-gray-600 underline">
            Clear all
          </button>
        )}
      </div>

      {/* KPI row */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <KpiCard icon={Briefcase} label="Roles Snapshot" value={metrics.open_roles_count} accent="text-dp-600"
          info="Open roles = Live – Sourcing, Approved or Under Review. Draft, On Hold and Closed roles don't count here. On Hold roles do still appear in Aging roles and Low pipeline roles. P0+P1 roles = how many of those are priority P0 or P1. Avg. active role age = mean days since each open role's Open Date (set when it is approved). Avg. time to fill = mean days from a role's Open Date to each accepted offer, across all-time history — a role with several hires counts once per accepted offer. Filled (30D) counts roles moved to Closed – Filled in the last 30 days; it shows N/A while any filter is on, so clear the filters to see it."
          infoWidth="w-80"
          sub={[
            ['P0+P1 roles', metrics.open_roles_by_priority.P0 + metrics.open_roles_by_priority.P1],
            ['Avg. active role age', metrics.avg_active_role_age_days != null ? `${metrics.avg_active_role_age_days}d` : '—'],
            ['Avg. time to fill', metrics.avg_time_to_fill_days != null ? `${metrics.avg_time_to_fill_days}d` : '—'],
            ['Filled (30D)', hasActiveFilters ? 'N/A' : metrics.roles_filled_last_30d],
          ]} />
        <KpiCard icon={Users} label="Active candidates" value={metrics.active_candidates} accent="text-green-600"
          infoWidth="w-80"
          info="Every application with status = Active (i.e. not Rejected, Withdrawn, Hold for Future, Joined or Closed); the Active Candidates page lists more than this, because it also shows Hold for Future, Joined and Closed applications. A candidate with two applications counts twice. Fit score ≥75 / ≤45 count Active applications whose ResumeIQ Fit score (0-100, the Average Score × 10) is at or above 75 or at or below 45; ≥Interview 1 counts candidates currently sitting at Interview Round 1 or later; Unmatched is Job Application Form submissions that never matched an open role, plus any candidate never linked to a role at all — since these have no role_id, this shows N/A whenever any master filter is active."
          sub={[
            ['Fit score ≥75', metrics.candidates_score_ge_75],
            ['Fit score ≤45', metrics.candidates_score_le_45],
            ['≥Interview 1', metrics.candidates_at_interview1_plus],
            ['Unmatched', hasActiveFilters ? 'N/A' : metrics.candidates_unmatched],
          ]} />
        <KpiCard icon={AlertTriangle} label="SLA breaches" value={metrics.sla_breach_total}
          accent={metrics.sla_breach_total > 0 ? 'text-red-500' : 'text-gray-400'}
          info={SLA_BREACH_TYPES_INFO} infoWidth="w-96" infoAlign="right"
          sub={[
            ['HR/Admin', metrics.sla_breach_by_owner['HR / Recruiter'] || 0],
            ['Hiring Manager', metrics.sla_breach_by_owner['Hiring Manager'] || 0],
            ['Top type', metrics.sla_breach_top_type?.type ?? '—'],
            ['Top stage', metrics.sla_breach_top_stage?.stage ?? '—'],
          ]} />
      </div>

      {/* Hiring Funnel Snapshot — replaces the old "Pending actions by owner" board */}
      <HiringFunnelSnapshot masterFilterParams={filterParams} />

      {/* The same open breaches, by role (stacked by funnel step) — answers "which roles are the problem?"
          where the snapshot above answers "which stages are". Uses the same dashboard filters. */}
      <SlaBreachesByRole masterFilterParams={filterParams} />

      {/* Aging roles + Hiring funnel */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Aging roles */}
        <div className="card overflow-hidden">
          <div className="px-5 py-4 border-b border-gray-100 flex items-center gap-2">
            <h2 className="text-sm font-semibold text-gray-900">Aging roles</h2>
            <InfoTooltip align="left" text={`Every role currently Approved, Live – Sourcing, or On Hold, with how long it's been open. Only an Approved or Live – Sourcing role is ever highlighted: it turns yellow, then red, once it is past its own Close Target by ${AGING_THRESHOLDS_TEXT}, so a role just past its target is not highlighted yet. A role with no Close Target set is flagged on days since opened instead, with the same numbers, and its badge then reads 'no target' where a role with a target shows the days over. On Hold roles are shown for reference (how long they've been open) but never get an aging alert, since the clock isn't really running while a role is paused. A red ! next to a role's name means no candidate on that role has had any real movement (a stage or status change, feedback, etc.) in more than ${NO_MOVEMENT_DAYS} days — new applications arriving and automatic scoring don't count, so a role can't look 'active' just because people are still applying to it.`} width="w-96" />
          </div>
          {aging_roles.length === 0 ? (
            <div className="p-5"><EmptyState title="No open roles" /></div>
          ) : (
            <div className="max-h-96 overflow-y-auto">
              <table className="w-full">
                <thead className="sticky top-0 bg-white">
                  <tr className="border-b border-gray-100">
                    <th className="table-th">Role</th>
                    <th className="table-th w-8"></th>
                    <th className="table-th" title="Priority: P0 is the most urgent, P3 the least">P</th>
                    <th className="table-th" title="Hiring Manager (a role can have several)">HM</th>
                    <th className="table-th" title={AGE_COLUMN_INFO}>Age</th>
                  </tr>
                </thead>
                <tbody className="legacy-divide-y legacy-divide-gray-50">
                  {[...aging_roles]
                    .sort((a, b) => AGING_SEVERITY[a.aging_alert] - AGING_SEVERITY[b.aging_alert])
                    .map(r => (
                    <tr key={r.id} className={r.aging_alert === 'red' ? 'bg-red-50' : r.aging_alert === 'yellow' ? 'bg-amber-50' : ''}>
                      <td className="table-td font-medium text-gray-900">
                        <Link to={`/roles/${r.id}`} className="hover:text-dp-600">{r.title}</Link>
                      </td>
                      <td className="table-td">
                        {r.no_recent_candidate_activity && (
                          <span title={`No candidate movement in more than ${NO_MOVEMENT_DAYS} days (new applications don't count)`}>
                            <AlertTriangle className="w-4 h-4 text-red-600 fill-red-100 shrink-0" strokeWidth={2.5} />
                          </span>
                        )}
                      </td>
                      <td className="table-td"><PriorityBadge priority={r.priority as Priority} /></td>
                      <td className="table-td text-gray-500 text-xs">{r.hiring_manager_name}</td>
                      <td className="table-td">
                        <AgingBadge alert={r.aging_alert} daysOpen={r.days_open} daysOverdue={r.days_overdue} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Hiring funnel */}
        <div className="card overflow-hidden">
          <div className="px-5 py-4 border-b border-gray-100">
            <div className="flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-gray-400" />
              <h2 className="text-sm font-semibold text-gray-900">Hiring funnel</h2>
              <InfoTooltip align="left" text="Where every application sits right now. Each application is counted once, at its current stage — a candidate who has moved on is not counted at earlier stages. The bar shows Active candidates at that stage; the small text beneath counts those Rejected, Withdrawn or put on Hold for Future while at it (their stage freezes where it happened). Joined and Closed applications aren't shown, so the Joined bar stays at 0." width="w-80" />
            </div>
          </div>
          <div className="px-5 py-4 legacy-space-y-2.5">
            {FUNNEL_ORDER.map(stage => {
              const f = funnelMap.get(stage);
              const active = f?.active ?? 0;
              const pct    = Math.round((active / maxFunnelVal) * 100);
              return (
                <div key={stage} className="flex items-center gap-3">
                  <span className="text-xs text-gray-500 w-36 truncate shrink-0">{stage}</span>
                  <div className="flex-1">
                    <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-dp-400 rounded-full transition-all"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    {(!!f?.rejected || !!f?.withdrawn || !!f?.hold_for_future) && (
                      <div className="text-[10px] font-mono mt-0.5 legacy-space-x-2">
                        {!!f?.rejected && <span className="text-red-400">{f.rejected} rejected</span>}
                        {!!f?.withdrawn && <span className="text-amber-500">{f.withdrawn} withdrawn</span>}
                        {!!f?.hold_for_future && <span className="text-gray-400">{f.hold_for_future} on hold</span>}
                      </div>
                    )}
                  </div>
                  <span className="text-xs font-mono font-medium text-gray-700 w-6 text-right">{active}</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Source Quality + Low Pipeline Roles (PRD §18 Phase 2) — Time to Fill
          and Roles by status were retired as standalone cards: Time to
          Fill's headline moved into the Open Roles KPI card above, and
          Roles by status is superseded by the richer per-status breakdown
          already on the Roles page. This frees the row for Low Pipeline
          Roles, previously buried below the fold under Operational
          Velocity despite being one of the more actionable "needs sourcing
          help" signals on the page. */}
      <div>
        <div className="flex items-center gap-2 mb-3">
          <h2 className="text-base font-semibold text-gray-900">Source quality &amp; pipeline</h2>
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
          {/* Source Quality. No overflow-hidden on the card: its info tooltip is long and the card is short when empty. */}
          <div className="card lg:col-span-2">
            <div className="px-5 py-4 border-b border-gray-100 flex items-center gap-2">
              <Radio className="w-4 h-4 text-gray-400" />
              <h2 className="text-sm font-semibold text-gray-900">Source quality</h2>
              <InfoTooltip align="left" width="w-80" text="Per source, using each candidate's own Source field (Naukri/IIMjobs, LinkedIn, Internal Referral, Agency, Direct Outreach). Candidates who arrived through the Job Application Form are recorded as LinkedIn, so that bar includes every form applicant. Computed over all applications, not just Active. Pass rate = % that reached Interview Round 1 or later. Hire rate = % that reached Offer Accepted or later. Contribution = the source's share of all applications that have a source. This is the candidate's Source field, not what applicants say on the application form: where the Sourcing page is switched on, that answer is shown there under Applications by source." />
            </div>
            <div className="px-5 py-4 legacy-space-y-4">
              {source_quality.length === 0 ? (
                <EmptyState title="No sourced applications yet" />
              ) : (
                source_quality.map(s => (
                  <div key={s.source_channel}>
                    <div className="flex items-center gap-2 mb-1.5">
                      <span className="text-xs font-medium text-gray-700 truncate">{s.source_channel}</span>
                      <span className="text-xs font-mono text-gray-400 shrink-0">{s.n} {s.n === 1 ? 'application' : 'applications'}</span>
                    </div>
                    <div className="legacy-space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-gray-400 w-24 shrink-0">Pass rate</span>
                        <div className="flex-1 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                          <div className="h-full bg-dp-400 rounded-full transition-all" style={{ width: `${s.pass_rate}%` }} />
                        </div>
                        <span className="text-xs font-mono font-medium text-gray-700 w-10 text-right">{s.pass_rate}%</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-gray-400 w-24 shrink-0">Hire rate</span>
                        <div className="flex-1 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                          <div className="h-full bg-green-500 rounded-full transition-all" style={{ width: `${s.hire_rate}%` }} />
                        </div>
                        <span className="text-xs font-mono font-medium text-gray-700 w-10 text-right">{s.hire_rate}%</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-gray-400 w-24 shrink-0">Contribution</span>
                        <div className="flex-1 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                          <div className="h-full bg-amber-400 rounded-full transition-all" style={{ width: `${s.contribution_pct}%` }} />
                        </div>
                        <span className="text-xs font-mono font-medium text-gray-700 w-10 text-right">{s.contribution_pct}%</span>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Low pipeline roles — wider than Source quality: it carries the 4-step pipeline breakdown per role.
              No overflow-hidden on the card itself: its info tooltip is long and the row can be short, and the
              table already scrolls inside its own wrapper. */}
          <div className="card lg:col-span-3">
            <div className="px-5 py-4 border-b border-gray-100">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-gray-900">Low pipeline roles</h2>
                <InfoTooltip align="left" width="w-96" text={`Roles that are Approved, Live – Sourcing, Under Review or On Hold with fewer than ${LOW_PIPELINE_MAX_SHORTLISTED} shortlisted candidates (Active, past Applied and Screened) AND fewer than ${LOW_PIPELINE_MAX_ACTIVE} Active candidates in the pipeline — thinly stocked on both counts, a signal that sourcing, not just process, may be the bottleneck, regardless of whether the role is also past its Close Target. A big pool of applicants who simply haven't been shortlisted yet does not count as thin. The two bold columns decide membership. The columns walk the funnel: Pipeline = every Active candidate; Scored >60 = of those, ResumeIQ fit score above 60; Shortlisted = Active candidates past Applied and Screened, including Reference Check onwards (not the same as Active Shortlist on the Roles page, which stops at Founders Round); Shortlisted >60 = shortlisted and scored above 60 (shown for information).`} />
              </div>
              <p className="text-xs text-gray-400 mt-0.5">Approved, Live – Sourcing, Under Review or On Hold roles with fewer than {LOW_PIPELINE_MAX_SHORTLISTED} shortlisted candidates and fewer than {LOW_PIPELINE_MAX_ACTIVE} active candidates in the pipeline</p>
            </div>
            {low_pipeline.length === 0 ? (
              <div className="p-5"><EmptyState title="No low-pipeline roles ✓" /></div>
            ) : (
              <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-gray-100">
                    <th className="table-th !px-3">Role</th>
                    <th className="table-th !px-2" title="Priority: P0 is the most urgent, P3 the least">P</th>
                    <th className="table-th !px-2" title="Hiring Manager (a role can have several)">HM</th>
                    <th className={`${NUM_TH} w-[72px] !text-gray-700`} title={`All Active candidates in the pipeline — a role is low-pipeline with fewer than ${LOW_PIPELINE_MAX_ACTIVE}`}>Pipeline</th>
                    <th className={`${NUM_TH} w-[60px]`} title="Active candidates with a ResumeIQ fit score above 60 (information only)">Scored &gt;60</th>
                    <th className={`${NUM_TH} w-[76px] !text-gray-700`} title={`Active candidates past Applied and Screened — a role is low-pipeline with fewer than ${LOW_PIPELINE_MAX_SHORTLISTED}`}>Shortlisted</th>
                    <th className={`${NUM_TH} w-[84px] !pr-3`} title="Shortlisted AND scored above 60 (information only)">Shortlisted &gt;60</th>
                  </tr>
                </thead>
                <tbody className="legacy-divide-y legacy-divide-gray-50">
                  {low_pipeline.map(r => (
                    <tr key={r.id}>
                      <td className="table-td !px-3 font-medium text-gray-900">
                        <Link to={`/roles/${r.id}`} className="hover:text-dp-600">{r.title}</Link>
                      </td>
                      <td className="table-td !px-2"><PriorityBadge priority={r.priority as Priority} /></td>
                      <td className="table-td !px-2 text-gray-500 text-xs">{r.hiring_manager_name}</td>
                      <td className="table-td !px-2 font-mono text-sm font-semibold text-gray-900 text-right">{r.active_count}</td>
                      <td className="table-td !px-2 font-mono text-sm text-gray-500 text-right">{r.scored_above_60_count}</td>
                      <td className="table-td !px-2 font-mono text-sm font-semibold text-gray-900 text-right">{r.shortlisted_count}</td>
                      <td className="table-td !px-3 font-mono text-sm text-gray-500 text-right">{r.shortlisted_scored_count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Operational Velocity — items #10/#29 */}
      <div>
        <div className="flex items-center gap-2 mb-3">
          <h2 className="text-base font-semibold text-gray-900">Operational velocity</h2>
          <span className="text-xs text-gray-400">— where time and candidates are being lost</span>
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Turnaround time by stage. No overflow-hidden on the card: its info tooltip is long and the card is short when empty. */}
          <div className="card lg:col-span-2">
            <div className="px-5 py-4 border-b border-gray-100 flex items-center gap-2">
              <Gauge className="w-4 h-4 text-gray-400" />
              <h2 className="text-sm font-semibold text-gray-900">Turnaround time by stage</h2>
              <InfoTooltip align="left" text="Average time between entering a stage and leaving it, mined from the stage-change activity log — sorted slowest first, so the top bar is literally where time is being lost the most. Only stays that have ended count, so people still at a stage, or rejected or withdrawn there, are left out. Applied and Screened is measured from the application date (for Naukri imports, the date they applied on Naukri)." />
            </div>
            <div className="px-5 py-4 legacy-space-y-2.5">
              {velocity.tat_by_stage.length === 0 ? (
                <EmptyState title="Not enough stage-change history yet" />
              ) : (() => {
                const maxHours = Math.max(...velocity.tat_by_stage.map(t => t.avg_hours), 1);
                return velocity.tat_by_stage.map((t, i) => (
                  <div key={t.stage} className="flex items-center gap-3">
                    <span className="text-xs text-gray-500 w-36 truncate shrink-0">{t.stage}</span>
                    <div className="flex-1 h-2 bg-gray-100 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all ${i === 0 ? 'bg-rust-400' : 'bg-dp-400'}`}
                        style={{ width: `${(t.avg_hours / maxHours) * 100}%` }}
                      />
                    </div>
                    <span className="text-xs font-mono font-medium text-gray-700 w-16 text-right">
                      {t.avg_hours < 24 ? `${t.avg_hours}h` : `${Math.round((t.avg_hours / 24) * 10) / 10}d`}
                    </span>
                  </div>
                ));
              })()}
            </div>
          </div>

          {/* Interview→Offer ratio + biggest drop-off */}
          <div className="legacy-space-y-6">
            <div className="card p-5">
              <div className="flex items-center gap-2 mb-2">
                <TrendingUp className="w-4 h-4 text-dp-600" />
                <span className="text-xs font-medium text-gray-500">Interview → Offer ratio</span>
                <InfoTooltip align="left" text="Of everyone who ever reached Interview Round 1 or later (regardless of what happened after — hired, rejected, withdrawn), the % that went on to reach Offer Released or later." />
              </div>
              <div className="text-2xl font-mono font-semibold text-gray-900">
                {velocity.interview_to_offer_ratio != null ? `${velocity.interview_to_offer_ratio}%` : '—'}
              </div>
              <div className="text-xs text-gray-400 mt-1">
                {velocity.offered_count} of {velocity.interviewed_count} interviewed candidates reached offer
              </div>
            </div>
            <div className="card p-5">
              <div className="flex items-center gap-2 mb-2">
                <TrendingDown className="w-4 h-4 text-rust-600" />
                <span className="text-xs font-medium text-gray-500">Biggest drop-off stage</span>
                <InfoTooltip align="left" text="Highest count: the stage where the most candidates were rejected (biased toward busy early stages). Highest rate: the stage with the biggest share of its candidates rejected — rejected ÷ everyone currently or last at that stage, so people who moved on aren't counted and the rate overstates real rejection odds. Shown together because they can point at different stages." width="w-80" />
              </div>
              {velocity.biggest_drop_off ? (
                <div className="legacy-space-y-2">
                  <div>
                    <div className="text-sm font-semibold text-gray-900">{velocity.biggest_drop_off.stage}</div>
                    <div className="text-xs font-mono text-gray-400">{velocity.biggest_drop_off.count} rejected — highest count</div>
                  </div>
                  {velocity.biggest_drop_off_by_rate && velocity.biggest_drop_off_by_rate.stage !== velocity.biggest_drop_off.stage && (
                    <div>
                      <div className="text-sm font-semibold text-gray-900">{velocity.biggest_drop_off_by_rate.stage}</div>
                      <div className="text-xs font-mono text-gray-400">{velocity.biggest_drop_off_by_rate.rate}% rejected — highest rate</div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-sm text-gray-400">No rejections recorded</div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Sourcing execution — below every existing module, by design (the module's own lazy endpoint; renders nothing while it is off).
          One role's whole plan lives on the Sourcing page (sidebar); the rows here link to it. */}
      <SourcingExecution masterFilterParams={filterParams} />
    </div>
  );
}
