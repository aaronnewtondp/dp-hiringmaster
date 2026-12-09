import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Search, Plus, ChevronRight, ChevronDown, ChevronUp, ChevronsUpDown, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { applicationsApi, candidatesApi, rolesApi } from '../services/api.ts';
import { Application, STAGES, PRIORITIES, APPLICATION_STATUSES, LOCATIONS, DEPARTMENTS, REJECTION_REASONS, WITHDRAWAL_REASONS, OVER_BUDGET_SHORTLIST_REASONS } from '../types/index.ts';
import { StageBadge, StatusBadge, FitScore, SlaBadge, OverBudgetBadge, Spinner, EmptyState, PriorityBadge, GenderBadge } from '../components/shared/Badges.tsx';
import { isOverBudget, isWithinBudgetOrNear } from '../utils/budget.ts';
import LinkToRoleModal from '../components/shared/LinkToRoleModal.tsx';
import MultiSelectFilter from '../components/shared/MultiSelectFilter.tsx';
import RejectionEmailDraft, { RejectionEmailState } from '../components/shared/RejectionEmailDraft.tsx';
import ReasonCheckboxList from '../components/shared/ReasonCheckboxList.tsx';
import { statusReasonFields } from '../utils/rejectionReasons.ts';
import { interpolateRejectionDraft } from '../utils/rejectionEmailTemplates.ts';
import { isSkippableStageGate, apiErrorMessage } from '../utils/stageGate.ts';
import { useAuth } from '../contexts/AuthContext.tsx';
import { usePersistedState } from '../hooks/usePersistedState.ts';
import { usePruneRoleIds } from '../hooks/usePruneRoleIds.ts';
import { formatDistanceToNow } from 'date-fns';
import InfoTooltip from '../components/shared/InfoTooltip.tsx';
import {
  GENDER_COLUMN_INFO, FIT_COLUMN_INFO, CTC_COLUMN_INFO, OVER_BUDGET_INFO, IN_BUDGET_FILTER_INFO, APPLICATION_AGE_INFO,
  lastUpdatedInfo, SLA_FLAG_INFO, NOTICE_PERIOD_INFO, COMPANY_INDUSTRY_INFO, STAGE_COLUMN_INFO,
} from '../utils/columnInfo.ts';

const UNMATCHED_PAGE_SIZE = 50;

const COLUMN_INFO: Record<string, string> = {
  'Gender': GENDER_COLUMN_INFO,
  'Fit': FIT_COLUMN_INFO,
  'Current CTC → Expected CTC': `${CTC_COLUMN_INFO} ${OVER_BUDGET_INFO}`,
  // Last Updated has no marker of its own (a marker would change that column's width), so its meaning is given here.
  'Application Date': `${APPLICATION_AGE_INFO} Last Updated is a separate column: ${lastUpdatedInfo(true)}`,
  'Company / Industry': COMPANY_INDUSTRY_INFO,
};

// What the headers without an info marker mean, shown when hovering over the header. A marker icon would change the
// column's width (see the note above the header row), so these are plain hover text; the label stays as it is.
const HEADER_HOVER: Record<string, string> = {
  'Stage': STAGE_COLUMN_INFO,
  'Notice Period': NOTICE_PERIOD_INFO,
  'Last Updated': lastUpdatedInfo(true),
};

interface BulkRefusal { id: string; name: string; message: string }

type SortKey = 'fit' | 'application_date' | 'last_updated';

// "Unmatched Candidates" (merged 2026-09-05 — used to be two separate
// banners, "Unlinked candidates" and "Unmatched role submissions"; see
// backend/src/utils/unmatchedCandidates.ts). submitted_text/suggested_role_*
// are null for a plain candidate with zero applications who never went
// through a Job Application Form submission at all.
interface UnmatchedCandidate {
  candidate_id:         string;
  full_name:            string;
  email:                string | null;
  submitted_text:       string | null;
  created_at:           string;
  suggested_role_id:    string | null;
  suggested_role_title: string | null;
}

export default function Candidates() {
  const { canHR } = useAuth();
  const qc = useQueryClient();
  // Persisted to sessionStorage (not plain useState) so filters survive
  // navigating away and back within the same browser session — item #13.
  const [searchInput, setSearchInput] = usePersistedState('candidates.search', '');
  const [search,      setSearch]      = useState(searchInput);
  const [filterStage, setFilterStage] = usePersistedState('candidates.stage', 'all');
  const [filterSla,   setFilterSla]   = usePersistedState('candidates.sla', false);
  const [filterInBudget, setFilterInBudget] = usePersistedState('candidates.inBudget', false);
  const [roleIds,     setRoleIds]     = usePersistedState<string[]>('candidates.roleIds', []);
  const [departments, setDepartments] = usePersistedState<string[]>('candidates.departments', []);
  const [locations,   setLocations]   = usePersistedState<string[]>('candidates.locations', []);
  const [modes,       setModes]       = usePersistedState<string[]>('candidates.modes', []);
  const [priorities,  setPriorities]  = usePersistedState<string[]>('candidates.priorities', []);
  const [genders,     setGenders]     = usePersistedState<string[]>('candidates.genders', []);
  const [applicationStatuses, setApplicationStatuses] = usePersistedState<string[]>('candidates.statuses', []);
  const [deleteCandidate, setDeleteCandidate] = useState<{ id: string; full_name: string } | null>(null);
  const [deleting, setDeleting] = useState(false);

  // "Unmatched Candidates" — merged panel (see backend/src/utils/
  // unmatchedCandidates.ts): every candidate with zero applications,
  // whether or not they came through a Job Application Form submission
  // whose typed role text never matched a role.
  const [showUnmatched,   setShowUnmatched]   = useState(false);
  const [unmatchedOffset, setUnmatchedOffset] = useState(0);
  const [unmatchedItems,  setUnmatchedItems]  = useState<UnmatchedCandidate[]>([]);
  const [unmatchedTotal,  setUnmatchedTotal]  = useState(0);
  const [reconcileTarget, setReconcileTarget] = useState<UnmatchedCandidate | null>(null);
  const [resolvingId,     setResolvingId]     = useState<string | null>(null);

  // Bulk select + bulk stage/status change — new UI territory for this app
  // (no prior row-selection pattern existed anywhere), HR-only to match the
  // backend's requireHR gate on both mutation endpoints.
  const [selectedIds,       setSelectedIds]       = useState<Set<string>>(new Set());
  const [showBulkStageModal, setShowBulkStageModal] = useState(false);
  const [bulkStageValue,    setBulkStageValue]    = useState(STAGES[0]);
  const [showBulkStatusModal, setShowBulkStatusModal] = useState(false);
  const [bulkStatusValue,   setBulkStatusValue]   = useState('Active');
  const [bulkRejectionCat,  setBulkRejectionCat]  = useState('');          // Withdrawn: one reason
  const [bulkRejectionCats, setBulkRejectionCats] = useState<string[]>([]); // Rejected: one or more
  const [bulkRejectionDetail, setBulkRejectionDetail] = useState('');
  const [bulkRejectionEmail, setBulkRejectionEmail] = useState<RejectionEmailState>({ enabled: false, subject: '', body: '' });
  // Rows the server refused for pending feedback / a missing reference check (the two checks a written reason bypasses), and that reason.
  const [bulkRefused,       setBulkRefused]       = useState<BulkRefusal[]>([]);
  const [bulkSkipReason,    setBulkSkipReason]    = useState('');
  const [bulkBudgetReasonCat,    setBulkBudgetReasonCat]    = useState('');
  const [bulkBudgetReasonDetail, setBulkBudgetReasonDetail] = useState('');
  const [bulkSaving,        setBulkSaving]        = useState(false);

  // Column sort — Fit Score, Application Date, Last Updated only (item #7).
  // Sorts whatever's already fetched/filtered client-side, same as the
  // existing In-budget-only filter above — the `limit: 100` fetch already
  // bounds the working set, so no backend sort param is needed.
  const [sortKey, setSortKey] = useState<SortKey | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortKey(key); setSortDir('desc'); }
  };

  // Debounced free-text search — same reasoning and timing as TalentPool.tsx's
  // own `q` search: this now hits the server (see `params.q` below) rather
  // than filtering whatever the flat `limit` below happened to fetch, since
  // a candidate ranked past that cutoff (new, unscored, sorted last) was
  // previously unsearchable no matter what you typed.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput), 350);
    return () => clearTimeout(t);
  }, [searchInput]);

  // Archival (PRD §21) — Rejected/Withdrawn applications untouched for 90+
  // days are excluded from this default pipeline view; they remain fully
  // reachable via the Talent Pool page's "Archived" mode instead.
  const params: Record<string, string | string[]> = { limit: '100', exclude_stale_archived: 'true' };
  if (search)                  params.q = search;
  if (filterStage !== 'all')   params.stage  = filterStage;
  if (filterSla)               params.sla_breach = 'true';
  if (roleIds.length)          params.role_id = roleIds;
  if (departments.length)      params.department = departments;
  if (locations.length)        params.location = locations;
  if (modes.length)            params.recruitment_mode = modes;
  if (priorities.length)       params.priority = priorities;
  if (genders.length)          params.gender = genders;
  // This page's "Status" filter means the APPLICATION's own status
  // (Active/Rejected/etc) — unlike Dashboard/Roles, where "Status" means
  // role status (Draft/Approved/etc, sent as role_status). Sent as this
  // endpoint's native `status` param.
  if (applicationStatuses.length) params.status = applicationStatuses;

  const { data, isLoading } = useQuery<{ data: { applications: Application[] } }>({
    queryKey: ['applications', search, filterStage, filterSla, roleIds, departments, locations, modes, priorities, genders, applicationStatuses],
    queryFn:  () => applicationsApi.list(params),
  });

  // Master filters — same fields/options as Dashboard.tsx's/Roles.tsx's own,
  // via the shared GET /api/roles/filter-options endpoint (non-Closed roles
  // only, auto-updated whenever a role is created/closed).
  const { data: filterOptionsData } = useQuery<{ data: { recruitment_modes: string[]; roles: { id: string; title: string }[] } }>({
    queryKey: ['roles', 'filter-options'],
    queryFn:  () => rolesApi.filterOptions(),
  });
  const modeOptions = filterOptionsData?.data?.recruitment_modes || [];
  const roleOptions = (filterOptionsData?.data?.roles || []).map(r => ({ value: r.id, label: r.title }));
  // A remembered Role filter the dropdown no longer offers (a restricted role this person may not see) must not stay an invisible filter
  usePruneRoleIds(roleIds, setRoleIds, filterOptionsData ? roleOptions : undefined);

  // Candidates.tsx's main table is application-row driven, so a candidate
  // with zero applications never shows up there — surfaced separately here
  // via the merged "Unmatched Candidates" panel (GET /api/candidates/
  // unmatched, see backend/src/utils/unmatchedCandidates.ts). Real
  // server-side pagination, not a client-filtered flat page.
  // The route is HR-tier only (requireHR), so a Hiring Manager never asks:
  // the request would always be a 403, and the panel is not theirs to see.
  const { data: unmatchedData, isLoading: unmatchedLoading } = useQuery<{ data: { submissions: UnmatchedCandidate[]; total: number } }>({
    queryKey: ['candidates', 'unmatched', unmatchedOffset],
    queryFn:  () => candidatesApi.unmatched({ limit: String(UNMATCHED_PAGE_SIZE), offset: String(unmatchedOffset) }),
    enabled:  canHR,
  });

  useEffect(() => {
    if (!unmatchedData?.data) return;
    const page = unmatchedData.data.submissions || [];
    setUnmatchedItems(prev => (unmatchedOffset === 0 ? page : [...prev, ...page]));
    setUnmatchedTotal(unmatchedData.data.total || 0);
  }, [unmatchedData]);

  const refreshUnmatched = () => {
    setUnmatchedOffset(0);
    qc.invalidateQueries({ queryKey: ['candidates', 'unmatched'] });
  };

  // Optimistic local removal rather than a full refetch — the backend's own
  // "still unresolved" check only re-matches by suggested_role_id (see the
  // route's own comment on why a no-suggestion row can't be detected as
  // resolved that way), so removing it here client-side is what actually
  // makes "Link to role" feel instant. Dedup key is candidate_id alone — the
  // merged list can never contain the same candidate twice (see the backend
  // helper's own dedup).
  const removeResolvedItem = (candidateId: string) => {
    setUnmatchedItems(prev => prev.filter(s => s.candidate_id !== candidateId));
    setUnmatchedTotal(t => Math.max(0, t - 1));
    qc.invalidateQueries({ queryKey: ['applications'] });
  };

  const handleQuickResolve = async (sub: UnmatchedCandidate) => {
    if (!sub.suggested_role_id) return;
    setResolvingId(sub.candidate_id);
    try {
      await candidatesApi.linkRole(sub.candidate_id, { role_id: sub.suggested_role_id, source_channel: 'Job Application Form' });
      toast.success(`${sub.full_name} linked to ${sub.suggested_role_title}`);
      removeResolvedItem(sub.candidate_id);
    } catch (err: unknown) {
      const e = err as { response?: { data?: { error?: string } } };
      toast.error(e.response?.data?.error || 'Failed to link candidate');
    }
    setResolvingId(null);
  };

  const handleDelete = async () => {
    if (!deleteCandidate) return;
    setDeleting(true);
    try {
      await candidatesApi.remove(deleteCandidate.id);
      toast.success(`${deleteCandidate.full_name} deleted`);
      setDeleteCandidate(null);
      refreshUnmatched();
    } catch (err: unknown) {
      const e = err as { response?: { data?: { error?: string } } };
      toast.error(e.response?.data?.error || 'Failed to delete candidate');
    }
    setDeleting(false);
  };

  const all = data?.data?.applications || [];
  // `q` above already did the name/email/role-title matching server-side.
  let filtered = all;
  // Client-side — role_ctc_band is freeform text, best parsed in JS rather
  // than added as a new SQL filter dimension.
  if (filterInBudget) {
    filtered = filtered.filter(a => isWithinBudgetOrNear(a.candidate_expected_ctc, a.role_ctc_band));
  }

  const slaCount = all.filter(a => a.sla_breach).length;

  const sortValue = (a: Application, key: SortKey): number => {
    if (key === 'fit') return a.ai_fit_score ?? -Infinity;
    const raw = key === 'application_date' ? a.application_date : a.last_updated;
    return raw ? new Date(raw).getTime() : -Infinity;
  };
  const sorted = sortKey
    ? [...filtered].sort((a, b) => (sortDir === 'desc' ? 1 : -1) * (sortValue(b, sortKey) - sortValue(a, sortKey)))
    : filtered;

  const toggleSelected = (id: string) => setSelectedIds(prev => {
    const s = new Set(prev);
    s.has(id) ? s.delete(id) : s.add(id);
    return s;
  });
  const allVisibleSelected  = filtered.length > 0 && filtered.every(a => selectedIds.has(a.id));
  const someVisibleSelected = filtered.some(a => selectedIds.has(a.id));
  const toggleSelectAll = () => setSelectedIds(prev => {
    const s = new Set(prev);
    filtered.forEach(a => allVisibleSelected ? s.delete(a.id) : s.add(a.id));
    return s;
  });

  // Chunked, not all-at-once — ResumeIQ scoring now runs automatically at
  // application creation, not on a stage transition, so no bulk stage move
  // triggers a slow synchronous Drive+Claude call anymore; chunking is kept
  // anyway since it's harmless and this is still a client-side fan-out over
  // the existing single-ID endpoint, not a new backend endpoint.
  const BULK_CONCURRENCY = 3;
  // Bulk stage-change is a generic "jump to any stage" tool too, same gap as
  // StageChangeModal.tsx — item #1's mandatory over-budget reason has to be
  // handled here as well, not just on ScorecardSummary/MyTasks's dedicated
  // Shortlist buttons. is_severely_over_budget is server-computed and never
  // stripped for any persona, so this check is safe regardless of who's
  // driving this modal.
  const bulkNeedsBudgetReason = bulkStageValue === 'Interview Round 1' &&
    all.some(a => selectedIds.has(a.id) && a.is_severely_over_budget);

  // The reason answers "why shortlist this over-budget person", so it goes only with the rows that really are 15%+ over (the server ignores it
  // for any other row, and does not trust this filter either).
  const overBudgetIds = new Set(all.filter(a => selectedIds.has(a.id) && a.is_severely_over_budget).map(a => a.id));

  const closeBulkStageModal = () => {
    setShowBulkStageModal(false);
    setBulkBudgetReasonCat('');
    setBulkBudgetReasonDetail('');
    setBulkRefused([]);
    setBulkSkipReason('');
  };

  // `retryIds` is set for the retry of the rows the server refused for a skippable check: only those rows go, and only that attempt may
  // carry the written reason (skip_reason). The first attempt never sends one, and a blank reason is a plain retry.
  const handleBulkStage = async (retryIds?: string[]) => {
    if (bulkNeedsBudgetReason && !bulkBudgetReasonCat) {
      toast.error('Select a reason before shortlisting — at least one selected candidate is 15%+ over budget');
      return;
    }
    setBulkSaving(true);
    const ids = retryIds ?? Array.from(selectedIds);
    const skipReason = retryIds && canHR ? bulkSkipReason.trim() || undefined : undefined;
    let succeeded = 0;
    const refused: BulkRefusal[] = [];
    for (let i = 0; i < ids.length; i += BULK_CONCURRENCY) {
      const batch = ids.slice(i, i + BULK_CONCURRENCY);
      const settled = await Promise.allSettled(batch.map(id => applicationsApi.advanceStage(id, bulkStageValue, {
        skipReason,
        budgetExceptionReasonCat: bulkNeedsBudgetReason && overBudgetIds.has(id) ? bulkBudgetReasonCat : undefined,
        budgetExceptionReasonDetail: bulkNeedsBudgetReason && overBudgetIds.has(id) ? bulkBudgetReasonDetail.trim() || undefined : undefined,
      })));
      settled.forEach((r, k) => {
        if (r.status === 'fulfilled') { succeeded++; return; }
        const message = apiErrorMessage(r.reason);
        if (canHR && isSkippableStageGate(message)) {
          const row = all.find(a => a.id === batch[k]);
          refused.push({ id: batch[k], name: row?.candidate_name ?? batch[k], message: message! });
        }
      });
    }
    toast[succeeded === ids.length ? 'success' : 'error'](`${succeeded} of ${ids.length} updated to ${bulkStageValue}`);
    qc.invalidateQueries({ queryKey: ['applications'] });
    setBulkSaving(false);
    if (refused.length > 0) {
      // Stay open: list the rows refused for a skippable check so HR can retry just those with a reason. Rows refused for any other
      // reason stay failed (counted in the toast above) and are not offered again.
      // The typed reason is kept: a row refused again must not make HR retype it.
      setBulkRefused(refused);
      return;
    }
    closeBulkStageModal();
    setSelectedIds(new Set());
  };

  const handleBulkStatus = async () => {
    const needsReason = bulkStatusValue === 'Rejected' || bulkStatusValue === 'Withdrawn';
    const reasons = !needsReason ? [] : bulkStatusValue === 'Rejected' ? bulkRejectionCats : (bulkRejectionCat ? [bulkRejectionCat] : []);
    if (needsReason && !reasons.length) {
      toast.error('Select at least one reason'); return;
    }
    setBulkSaving(true);
    const ids = Array.from(selectedIds);
    const sendEmail = bulkStatusValue === 'Rejected' && bulkRejectionEmail.enabled;
    const settled = await Promise.allSettled(ids.map(id => {
      // Bulk shares one edited template across N different candidates —
      // interpolate the real name/role per recipient right before send.
      const app = all.find(a => a.id === id);
      const perRecipient = sendEmail && app
        ? interpolateRejectionDraft(bulkRejectionEmail, app.candidate_name, app.role_title)
        : null;
      return applicationsApi.updateStatus(id, {
        new_status: bulkStatusValue,
        ...statusReasonFields(bulkStatusValue, reasons),
        rejection_reason_detail: bulkRejectionDetail || undefined,
        send_rejection_email: perRecipient ? true : undefined,
        rejection_email_subject: perRecipient?.subject,
        rejection_email_body: perRecipient?.body,
      });
    }));
    const succeeded = settled.filter(r => r.status === 'fulfilled').length;
    let msg = `${succeeded} of ${ids.length} updated to ${bulkStatusValue}`;
    if (sendEmail) {
      const emailsSent = settled.filter(r => r.status === 'fulfilled' && r.value.data?.email?.sent).length;
      msg += ` — ${emailsSent} of ${ids.length} emails sent`;
    }
    toast[succeeded === ids.length ? 'success' : 'error'](msg);
    setShowBulkStatusModal(false);
    setBulkRejectionCats([]);
    setSelectedIds(new Set());
    qc.invalidateQueries({ queryKey: ['applications'] });
    setBulkSaving(false);
  };

  return (
    <div className="legacy-space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Active Candidates</h1>
          <p className="text-sm font-mono text-gray-500 mt-0.5 flex items-center gap-1 flex-wrap">
            <span>
              {filtered.length} applications
              {slaCount > 0 && <span className="ml-2 text-red-500 font-medium font-mono">{slaCount} SLA breached</span>}
            </span>
            <InfoTooltip align="left" width="w-72" text="Applications in the list right now: highest ResumeIQ score first (newest first when scores tie), up to 100 at a time, so use the search and filters to reach the rest. Rejected and Withdrawn applications are not here; they are in Archived Pipeline. Applications on Hold for Future, Joined or Closed are listed too: choose Active in the Status filter to see only live ones (the Dashboard's Active candidates counts Active only). “SLA breached” counts the fetched applications that carry the red SLA tag, before “In-budget only” narrows the list." />
          </p>
        </div>
        {canHR && (
          <Link to="/candidates/new" className="btn-primary">
            <Plus className="w-4 h-4" /> Add candidate
          </Link>
        )}
      </div>

      {/* Unmatched Candidates — merged panel (a candidate with zero
          applications never belongs to any role, so this is meaningless
          (always empty) once a Role filter is active — hide it rather than
          show a confusing "0", same as before the merge). */}
      {canHR && roleIds.length === 0 && (unmatchedTotal > 0 || unmatchedLoading) && (
        <div className="card border-amber-200">
          <div
            role="button"
            tabIndex={0}
            onClick={() => setShowUnmatched(v => !v)}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setShowUnmatched(v => !v); } }}
            className="w-full px-5 py-3 flex items-center justify-between hover:bg-amber-50/50 transition-colors cursor-pointer"
          >
            <span className="inline-flex items-center gap-1">
              <h2 className="text-sm font-semibold font-mono text-amber-800">Unmatched Candidates ({unmatchedTotal})</h2>
              <InfoTooltip align="left" text="Candidates with no application to any role — either a Job Application Form submission whose typed-in role text never matched a real role (link it to the suggested role, if the system found a likely match, or choose one yourself), or a candidate added some other way that's simply never been linked yet." />
            </span>
            {showUnmatched ? <ChevronUp className="w-4 h-4 text-amber-600" /> : <ChevronDown className="w-4 h-4 text-amber-600" />}
          </div>
          {showUnmatched && (
            <>
              <div className="legacy-divide-y legacy-divide-gray-50 border-t border-amber-100">
                {unmatchedItems.map(sub => (
                  <div key={sub.candidate_id} className="px-5 py-3 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <Link to={`/candidates/${sub.candidate_id}`} className="font-medium text-gray-900 hover:text-dp-600 text-sm">{sub.full_name}</Link>
                      <div className="flex items-center gap-2 mt-0.5 text-xs text-gray-400 flex-wrap">
                        {sub.email && <span>{sub.email}</span>}
                        {sub.submitted_text && <span>· applied for "{sub.submitted_text}"</span>}
                        <span>· added {formatDistanceToNow(new Date(sub.created_at), { addSuffix: true })}</span>
                      </div>
                    </div>
                    {canHR && (
                      <div className="flex items-center gap-2 shrink-0">
                        {sub.suggested_role_id && (
                          <button
                            onClick={() => handleQuickResolve(sub)}
                            disabled={resolvingId === sub.candidate_id}
                            className="btn-primary text-xs py-1.5 px-3 whitespace-nowrap"
                          >
                            {resolvingId === sub.candidate_id ? <Spinner size="sm" /> : `Link to ${sub.suggested_role_title}`}
                          </button>
                        )}
                        <button onClick={() => setReconcileTarget(sub)} className="btn-secondary text-xs py-1.5 px-3 whitespace-nowrap">
                          Link to role
                        </button>
                        <button
                          onClick={() => setDeleteCandidate({ id: sub.candidate_id, full_name: sub.full_name })}
                          title="Delete candidate"
                          className="p-1.5 rounded-lg text-gray-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
              {unmatchedItems.length < unmatchedTotal && (
                <div className="flex justify-center py-3 border-t border-amber-100">
                  <button
                    onClick={() => setUnmatchedOffset(o => o + UNMATCHED_PAGE_SIZE)}
                    className="btn-secondary text-xs py-1.5 px-3"
                  >
                    Load more ({unmatchedItems.length} of {unmatchedTotal})
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Search + filters — single row; scrolls horizontally rather than
          wrapping if the viewport is too narrow to fit everything. */}
      <div className="flex gap-1.5 flex-nowrap overflow-x-auto pb-1">
        <div className="relative w-40 shrink-0">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          <input
            placeholder="Search by name or role…"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            className="input pl-9"
          />
        </div>
        <select
          value={filterStage}
          onChange={e => setFilterStage(e.target.value)}
          className="select w-32 shrink-0 text-xs"
        >
          <option value="all">All stages</option>
          {STAGES.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <div className="shrink-0"><MultiSelectFilter label="Department"       options={DEPARTMENTS}   selected={departments}  onChange={setDepartments} /></div>
        <div className="shrink-0"><MultiSelectFilter label="Location"         options={LOCATIONS}     selected={locations}    onChange={setLocations} /></div>
        <div className="shrink-0"><MultiSelectFilter label="Recruitment Mode" options={modeOptions}   selected={modes}         onChange={setModes} /></div>
        <div className="shrink-0"><MultiSelectFilter label="Priority"         options={PRIORITIES}    selected={priorities}   onChange={setPriorities} /></div>
        <div className="shrink-0"><MultiSelectFilter label="Gender" options={[{ value: 'M', label: 'Male' }, { value: 'F', label: 'Female' }, { value: 'UNKNOWN', label: 'Not tagged' }]} selected={genders} onChange={setGenders} /></div>
        <div className="shrink-0"><MultiSelectFilter label="Status"           options={APPLICATION_STATUSES} selected={applicationStatuses} onChange={setApplicationStatuses} /></div>
        <div className="shrink-0"><MultiSelectFilter label="Role" options={roleOptions} selected={roleIds} onChange={setRoleIds} /></div>
        <button
          onClick={() => setFilterSla(v => !v)}
          title={`Only applications with the red SLA tag. ${SLA_FLAG_INFO}`}
          className={`shrink-0 whitespace-nowrap px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
            filterSla ? 'bg-red-600 text-white border-red-600' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
          }`}
        >
          SLA breached only
        </button>
        <button
          onClick={() => setFilterInBudget(v => !v)}
          title={IN_BUDGET_FILTER_INFO}
          className={`shrink-0 whitespace-nowrap px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
            filterInBudget ? 'bg-red-600 text-white border-red-600' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
          }`}
        >
          In-budget only
        </button>
      </div>

      {canHR && selectedIds.size > 0 && (
        <div className="card px-4 py-2.5 flex items-center gap-3 bg-dp-50 border-dp-200">
          <span className="text-sm font-medium font-mono text-dp-800">{selectedIds.size} selected</span>
          <button onClick={() => setShowBulkStageModal(true)} className="btn-secondary text-xs py-1.5 px-3">Change Stage</button>
          <button onClick={() => setShowBulkStatusModal(true)} className="btn-secondary text-xs py-1.5 px-3">Change Status</button>
          <button onClick={() => setSelectedIds(new Set())} className="text-xs text-gray-500 hover:text-gray-700 ml-auto">Clear</button>
        </div>
      )}

      {/* Table — table-fixed with explicit per-column widths so the whole
          thing fits the card's width without clipping; overflow-x-auto is
          a safety net for narrow viewports rather than the primary fit
          mechanism. */}
      <div className="card overflow-x-auto">
        {isLoading ? (
          <div className="flex justify-center p-12"><Spinner size="lg" /></div>
        ) : filtered.length === 0 ? (
          <div className="p-12"><EmptyState title="No candidates match" /></div>
        ) : (
          <table className="w-full table-fixed">
            <thead className="border-b border-gray-100 bg-gray-50">
              <tr>
                {canHR && (
                  <th className="table-th px-2 w-[28px]">
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      ref={el => { if (el) el.indeterminate = someVisibleSelected && !allVisibleSelected; }}
                      onChange={toggleSelectAll}
                    />
                  </th>
                )}
                {/* Header labels are written out in full and WRAP (never truncate), so every
                    name is readable. A column's width is its longest unbreakable word at this
                    size (12px uppercase) + the 16px of padding (+ ~18px for each sort chevron or
                    info marker it carries) — a label only wraps at its spaces. Same rule as the
                    Ready for Review and Archived Pipeline tables. */}
                {[
                  { label: 'Candidate', width: 'w-[140px]' },
                  { label: 'Gender', width: 'w-[88px]' },
                  { label: 'Role', width: 'w-[100px]' },
                  { label: 'Stage', width: 'w-[90px]' },
                  { label: 'Fit', width: 'w-[84px]', sortKey: 'fit' as const },
                  { label: 'Current CTC → Expected CTC', width: 'w-[132px]' },
                  { label: 'Notice Period', width: 'w-[68px]' },
                  { label: 'Preferred Location', width: 'w-[110px]' },
                  { label: 'Company / Industry', width: 'w-[155px]' },
                  { label: 'Resume Link', width: 'w-[68px]' },
                  { label: 'Application Date', width: 'w-[134px]', sortKey: 'application_date' as const },
                  { label: 'Last Updated', width: 'w-[108px]', sortKey: 'last_updated' as const },
                  { label: '', width: 'w-[34px]' },
                ].map(col => (
                  // overflow-hidden stays as a safety net — content that's too wide for its fixed
                  // column clips inside its own cell instead of bleeding into the next column's
                  // header — except on a header that carries an info marker, whose popover hangs
                  // below the cell and was being clipped to a sliver by it. whitespace-normal
                  // overrides .table-th's nowrap so the label wraps instead of truncating.
                  <th key={col.label} title={HEADER_HOVER[col.label] ? `${col.label}: ${HEADER_HOVER[col.label]}` : col.label} className={`table-th px-2 tracking-normal whitespace-normal align-bottom leading-tight ${COLUMN_INFO[col.label] ? '' : 'overflow-hidden'} ${col.width}`}>
                    <div className="flex items-center gap-1 min-w-0">
                      {col.sortKey ? (
                        // InfoTooltip renders its own <button> internally, so it
                        // sits OUTSIDE the sort-toggle button as a sibling here
                        // — nesting a <button> inside a <button> is invalid HTML
                        // (browsers/screen readers handle it unpredictably).
                        <button
                          type="button"
                          onClick={() => toggleSort(col.sortKey)}
                          className="flex items-center gap-1 min-w-0 text-left uppercase hover:text-dp-600 transition-colors group"
                        >
                          <span>{col.label}</span>
                          {sortKey === col.sortKey ? (
                            sortDir === 'asc'
                              ? <ChevronUp className="w-3.5 h-3.5 shrink-0 text-dp-600" strokeWidth={3} />
                              : <ChevronDown className="w-3.5 h-3.5 shrink-0 text-dp-600" strokeWidth={3} />
                          ) : (
                            <ChevronsUpDown className="w-3.5 h-3.5 shrink-0 text-gray-400 group-hover:text-dp-500" strokeWidth={2.5} />
                          )}
                        </button>
                      ) : (
                        <span>{col.label}</span>
                      )}
                      {COLUMN_INFO[col.label] && <InfoTooltip text={COLUMN_INFO[col.label]} width="w-60" />}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="legacy-divide-y legacy-divide-gray-50">
              {sorted.map(app => (
                <tr key={app.id} className={`hover:bg-gray-50 transition-colors ${app.sla_breach ? 'bg-red-50/30' : ''}`}>
                  {canHR && (
                    <td className="table-td px-2 py-4">
                      <input type="checkbox" checked={selectedIds.has(app.id)} onChange={() => toggleSelected(app.id)} />
                    </td>
                  )}
                  <td className="table-td px-2 py-4">
                    <div className="min-w-0">
                      <Link to={`/candidates/${app.candidate_id}`} className="font-medium text-gray-900 hover:text-dp-600 block truncate">
                        {app.candidate_name}
                      </Link>
                      <div className="flex items-center gap-1 mt-0.5">
                        <span className="text-xs text-gray-400">{app.id}</span>
                        <SlaBadge breached={app.sla_breach} />
                        {app.founder_review_flag && (
                          <span className="text-xs bg-purple-100 text-purple-700 px-1 rounded-sm" title="Flagged for Founder Review: Leadership sees this candidate in My Tasks → Ready for Review.">Founder</span>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="table-td px-2 py-4"><GenderBadge gender={app.candidate_gender} /></td>
                  <td className="table-td px-2 py-4 truncate">
                    <Link to={`/roles/${app.role_id}`} className="text-sm text-gray-700 hover:text-dp-600 block truncate">
                      {app.role_title}
                    </Link>
                    {app.role_priority && <PriorityBadge priority={app.role_priority} />}
                  </td>
                  <td className="table-td px-2 py-4"><StageBadge stage={app.stage} /></td>
                  <td className="table-td px-2 py-4"><FitScore score={app.ai_fit_score} /></td>
                  <td className="table-td px-2 py-4 text-xs text-gray-500 truncate">
                    {/* Stacked, not side-by-side — CTC → ECTC sits directly
                        above the Over Budget badge so the figures
                        justifying the flag are the first thing read, not a
                        same-line afterthought easy to miss in a narrow
                        column. */}
                    <div className="flex flex-col gap-0.5">
                      <span className="truncate font-mono">
                        {app.candidate_ctc_fixed ? `₹${app.candidate_ctc_fixed}L` : '—'}
                        {' → '}
                        {app.candidate_expected_ctc ? `₹${app.candidate_expected_ctc}L` : '—'}
                      </span>
                      <OverBudgetBadge overBudget={isOverBudget(app.candidate_expected_ctc, app.role_ctc_band)} />
                    </div>
                  </td>
                  <td className="table-td px-2 py-4 text-xs font-mono text-gray-500 truncate">
                    {app.candidate_notice_period_days != null ? `${app.candidate_notice_period_days}d` : '—'}
                  </td>
                  <td className="table-td px-2 py-4 text-xs text-gray-500 truncate" title={app.preferred_location || ''}>{app.preferred_location || '—'}</td>
                  <td className="table-td px-2 py-4 text-xs text-gray-500 truncate" title={`${app.candidate_company || '—'} / ${app.candidate_industry || '—'}`}>
                    {app.candidate_company || '—'} / {app.candidate_industry || '—'}
                  </td>
                  <td className="table-td px-2 py-4 text-xs truncate">
                    {app.candidate_resume_link ? (
                      <a href={app.candidate_resume_link} target="_blank" rel="noreferrer" className="text-dp-600 hover:underline">
                        View
                      </a>
                    ) : '—'}
                  </td>
                  <td className="table-td px-2 py-4 text-xs font-mono text-gray-500 truncate">
                    {app.application_date ? `${Math.floor((Date.now() - new Date(app.application_date).getTime()) / 86400000)}d ago` : '—'}
                  </td>
                  <td className="table-td px-2 py-4 text-xs text-gray-400 truncate">
                    {app.last_updated ? formatDistanceToNow(new Date(app.last_updated), { addSuffix: true }) : '—'}
                    {app.last_activity_detail && (
                      <div className="text-[10px] text-gray-300 truncate" title={app.last_activity_detail}>
                        {app.last_activity_detail}
                      </div>
                    )}
                  </td>
                  <td className="table-td px-1 py-4">
                    <Link to={`/candidates/${app.candidate_id}`} className="text-gray-400 hover:text-dp-600">
                      <ChevronRight className="w-4 h-4" />
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {reconcileTarget && (
        <LinkToRoleModal
          candidate={{ id: reconcileTarget.candidate_id, full_name: reconcileTarget.full_name }}
          sourceChannel="Job Application Form"
          onClose={() => setReconcileTarget(null)}
          onLinked={() => removeResolvedItem(reconcileTarget.candidate_id)}
        />
      )}

      {deleteCandidate && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6 legacy-space-y-4">
            <h3 className="text-base font-semibold text-gray-900">Delete {deleteCandidate.full_name}?</h3>
            <p className="text-sm text-gray-500">
              This permanently deletes this candidate's record. This cannot be undone.
            </p>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setDeleteCandidate(null)} className="btn-secondary">Cancel</button>
              <button
                onClick={handleDelete}
                disabled={deleting}
                className="px-4 py-2 rounded-lg text-sm font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showBulkStageModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6">
            <h3 className="text-base font-semibold mb-1">Update stage</h3>
            <p className="text-sm font-mono text-gray-500 mb-4">{bulkRefused.length > 0 ? `${bulkRefused.length} of ${selectedIds.size} not moved` : `${selectedIds.size} candidates`}</p>
            <select value={bulkStageValue} onChange={e => setBulkStageValue(e.target.value)} disabled={bulkRefused.length > 0} className="select mb-4">
              {STAGES.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
            {bulkRefused.length > 0 && (
              <div className="mb-4 p-3 bg-amber-50 border border-amber-100 rounded-lg">
                <p className="text-xs text-amber-800 mb-2">
                  {bulkRefused.length === 1 ? 'This move is' : 'These moves are'} blocked by a check. To proceed anyway, write a reason: it is saved in each candidate's activity log. Leave it empty to try again once the check is met. Any other candidate that failed is not listed here.
                </p>
                <ul className="mb-3 text-xs text-gray-700 legacy-space-y-1 max-h-32 overflow-y-auto" data-testid="bulk-refused-list">
                  {bulkRefused.map(r => <li key={r.id}><span className="font-medium">{r.name}</span> — {r.message}</li>)}
                </ul>
                <label htmlFor="bulk-stage-skip-reason" className="block text-xs font-medium text-gray-600 mb-1.5">
                  Reason to proceed anyway
                </label>
                <textarea
                  id="bulk-stage-skip-reason"
                  value={bulkSkipReason}
                  onChange={e => setBulkSkipReason(e.target.value)}
                  placeholder="Why is this check being bypassed?"
                  className="input text-sm h-16 resize-none"
                />
              </div>
            )}
            {bulkRefused.length === 0 && bulkNeedsBudgetReason && (
              <div className="mb-4 legacy-space-y-3 p-3 bg-amber-50 border border-amber-100 rounded-lg">
                <p className="text-xs text-amber-800">
                  At least one selected candidate is 15%+ over the role's compensation band — select a reason to proceed. It is recorded only for
                  the {overBudgetIds.size === 1 ? 'one candidate who is' : `${overBudgetIds.size} candidates who are`} over, not for the others.
                </p>
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1.5">Reason <span className="text-red-500">*</span></label>
                  <select value={bulkBudgetReasonCat} onChange={e => setBulkBudgetReasonCat(e.target.value)} className="select text-sm">
                    <option value="">Select reason</option>
                    {OVER_BUDGET_SHORTLIST_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1.5">Additional detail <span className="text-gray-400">(optional)</span></label>
                  <textarea
                    value={bulkBudgetReasonDetail}
                    onChange={e => setBulkBudgetReasonDetail(e.target.value)}
                    placeholder="Optional context…"
                    className="input text-sm h-16 resize-none"
                  />
                </div>
              </div>
            )}
            <div className="flex gap-2 justify-end">
              {bulkRefused.length > 0 ? (
                <>
                  <button onClick={() => { closeBulkStageModal(); setSelectedIds(new Set()); }} className="btn-secondary">Close</button>
                  <button onClick={() => handleBulkStage(bulkRefused.map(r => r.id))} disabled={bulkSaving} className="btn-primary">{bulkSaving ? 'Updating…' : `Retry ${bulkRefused.length}`}</button>
                </>
              ) : (
                <>
                  <button onClick={closeBulkStageModal} className="btn-secondary">Cancel</button>
                  <button onClick={() => handleBulkStage()} disabled={bulkSaving || (bulkNeedsBudgetReason && !bulkBudgetReasonCat)} className="btn-primary">{bulkSaving ? 'Updating…' : 'Update'}</button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {showBulkStatusModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6 legacy-space-y-4 max-h-[90vh] overflow-y-auto">
            <div>
              <h3 className="text-base font-semibold">Update status</h3>
              <p className="text-sm font-mono text-gray-500">{selectedIds.size} candidates</p>
            </div>
            <select value={bulkStatusValue} onChange={e => setBulkStatusValue(e.target.value)} className="select">
              {['Active', 'Rejected', 'Withdrawn', 'Hold for Future'].map(s => <option key={s} value={s}>{s}</option>)}
            </select>
            {(bulkStatusValue === 'Rejected' || bulkStatusValue === 'Withdrawn') && (
              <>
                {bulkStatusValue === 'Rejected' ? (
                  <ReasonCheckboxList label="Reasons" required options={REJECTION_REASONS} selected={bulkRejectionCats} onChange={setBulkRejectionCats} />
                ) : (
                  <select value={bulkRejectionCat} onChange={e => setBulkRejectionCat(e.target.value)} className="select">
                    <option value="">Select reason *</option>
                    {WITHDRAWAL_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                )}
                <textarea placeholder="Additional detail (optional)" value={bulkRejectionDetail} onChange={e => setBulkRejectionDetail(e.target.value)} className="input h-20 resize-none" />
              </>
            )}
            {bulkStatusValue === 'Rejected' && (
              <RejectionEmailDraft
                reasons={bulkRejectionCats}
                bulkCount={selectedIds.size}
                onChange={setBulkRejectionEmail}
              />
            )}
            {/* Pinned to the bottom of the (scrolling) card so Update is always reachable on a short window */}
            <div className="flex gap-2 justify-end sticky bottom-0 bg-white pt-3 pb-1">
              <button onClick={() => setShowBulkStatusModal(false)} className="btn-secondary">Cancel</button>
              <button onClick={handleBulkStatus} disabled={bulkSaving} className="btn-primary">{bulkSaving ? 'Updating…' : 'Update'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
