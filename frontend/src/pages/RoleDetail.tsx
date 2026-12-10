import { useState } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Users, ChevronRight, BarChart3, Pencil } from 'lucide-react';
import toast from 'react-hot-toast';
import { rolesApi } from '../services/api.ts';
import { Role, Application, STAGES, ROLE_STATUSES, LOCATIONS, DEPARTMENTS, EMPLOYMENT_TYPES, VACANCY_REASONS, RECRUITMENT_CHANNELS, PRIORITIES } from '../types/index.ts';
import { PriorityBadge, AgingBadge, StageBadge, FitScore, Spinner, EmptyState, RestrictedBadge } from '../components/shared/Badges.tsx';
import EditableSection from '../components/shared/EditableSection.tsx';
import { HIRING_MANAGER_FIELD_HINT } from '../utils/hiringManagers.ts';
import { SLA_FLAG_INFO } from '../utils/columnInfo.ts';
import BackButton from '../components/shared/BackButton.tsx';
import CompBenchmarkPanel from '../components/CompBenchmarkPanel.tsx';
import { useSourcingPlan, sourcingChip } from '../hooks/useSourcingPlan.ts';
import { useAuth } from '../contexts/AuthContext.tsx';
import { format } from 'date-fns';


export default function RoleDetail() {
  const { id } = useParams<{ id: string }>();
  const { canHR } = useAuth();
  const qc = useQueryClient();
  const navigate = useNavigate();

  const [showStatusModal, setShowStatusModal] = useState(false);
  const [statusValue, setStatusValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [approving, setApproving] = useState(false);
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [showDiscardModal, setShowDiscardModal] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [downloadingSummary, setDownloadingSummary] = useState(false);
  const [regeneratingJd, setRegeneratingJd] = useState(false);
  const [rerenderingJd, setRerenderingJd] = useState(false);

  const { data: roleData, isLoading: roleLoading } = useQuery<{ data: { role: Role } }>({
    queryKey: ['role', id],
    queryFn:  () => rolesApi.get(id!),
    refetchInterval: (query) => {
      const r = query.state.data?.data?.role;
      return r?.status === 'Approved' && !r.jd_drive_link ? 10_000 : false;
    },
  });

  const { data: pipelineData } = useQuery<{ data: { pipeline: Record<string, Application[]>; total: number } }>({
    queryKey: ['role-pipeline', id],
    queryFn:  () => rolesApi.pipeline(id!),
  });

  const { data: activityData } = useQuery<{ data: { activity: unknown[] } }>({
    queryKey: ['role-activity', id],
    queryFn:  () => rolesApi.activity(id!),
  });

  // Sourcing plan (null/hidden while the module is off or for someone who may not see it).
  const { data: sourcingData } = useSourcingPlan(id);
  const sourcingChipInfo = sourcingChip(sourcingData);
  // Once a plan exists it owns the channel list: Recruitment Mode is mirrored FROM it, so editing it here would drift.
  const planOwnsChannels = !!(sourcingData && sourcingData.enabled && sourcingData.plan);

  const role     = roleData?.data?.role;
  const pipeline = pipelineData?.data?.pipeline || {};
  const total    = pipelineData?.data?.total || 0;
  const activity = activityData?.data?.activity || [];

  // Approving (Draft/Under Review → Approved) is HR-tier only (HR/Admin,
  // Leadership, Super Admin) — a Hiring Manager can no longer approve even
  // their own role (2026-09-01 product decision). Mirrors the backend's own
  // check in roles.ts exactly.
  const canApproveThisRole = canHR;

  // The PATCH that moves a role to Approved awaits JD generation inline (30 s of Claude, two PDFs, two Drive uploads) and returns the outcome as
  // `jdGeneration`; it is only present for that transition, so every other status change says nothing about JDs. Both ways of approving (the Approve
  // Role button and the Change status window) go through this one function: the button used to ignore the field, so a failed generation was
  // invisible there and the role simply showed no JD link.
  const reportJdGeneration = (jdGeneration: { generated?: boolean; error?: string } | undefined) => {
    if (jdGeneration?.generated) {
      toast.success('Long-form and social JDs generated');
    } else if (jdGeneration && !jdGeneration.generated) {
      toast.error(`JD generation failed: ${jdGeneration.error}`);
    }
  };

  const handleApprove = async () => {
    setApproving(true);
    try {
      const res = await rolesApi.update(id!, { status: 'Approved' });
      toast.success('Role approved');
      reportJdGeneration(res.data?.jdGeneration);
      qc.invalidateQueries({ queryKey: ['role', id] });
      qc.invalidateQueries({ queryKey: ['role-activity', id] });
      // Approving makes the server seed this role's draft sourcing plan (before it responds), so the cached "no plan" is stale.
      qc.invalidateQueries({ queryKey: ['sourcing-plan', id] });
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      toast.error(msg || 'Failed to approve role');
    }
    setApproving(false);
  };

  const handleDownloadSummary = async () => {
    setDownloadingSummary(true);
    try {
      const res = await rolesApi.closureSummaryPdf(id!);
      const url = URL.createObjectURL(res.data as Blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${id}-closure-summary.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      toast.error('Failed to generate closure summary');
    }
    setDownloadingSummary(false);
  };

  const handleRegenerateJd = async () => {
    setRegeneratingJd(true);
    try {
      const res = await rolesApi.regenerateJd(id!);
      const jdGeneration = res.data?.jdGeneration;
      if (jdGeneration?.generated) {
        toast.success('Long-form and social JDs regenerated');
      } else {
        toast.error(`JD regeneration failed: ${jdGeneration?.error || 'Unknown error'}`);
      }
      qc.invalidateQueries({ queryKey: ['role', id] });
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      toast.error(msg || 'Failed to regenerate JD');
    }
    setRegeneratingJd(false);
  };

  // Re-render both JD PDFs from the STORED content (no model call): keeps hand-curated content, picks up a changed layout or apply link.
  const handleRerenderJd = async () => {
    setRerenderingJd(true);
    try {
      const res = await rolesApi.rerenderJd(id!);
      const jdGeneration = res.data?.jdGeneration;
      if (jdGeneration?.generated) {
        toast.success('Long-form and social JD files re-rendered from the stored content');
      } else {
        toast.error(`JD re-render failed: ${jdGeneration?.error || 'Unknown error'}`);
      }
      qc.invalidateQueries({ queryKey: ['role', id] });
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      toast.error(msg || 'Failed to re-render JD');
    }
    setRerenderingJd(false);
  };

  const handleSaveNote = async () => {
    setSavingNote(true);
    try {
      await saveRoleFields({ approval_note: noteDraft });
      setEditingNote(false);
    } catch { toast.error('Failed to save note'); }
    setSavingNote(false);
  };

  const handleDiscard = async () => {
    setDiscarding(true);
    try {
      await rolesApi.remove(id!);
      toast.success('Role discarded');
      navigate('/roles');
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      toast.error(msg || 'Failed to discard role');
      setDiscarding(false);
    }
  };

  const saveRoleFields = async (changes: Record<string, unknown>) => {
    const res = await rolesApi.update(id!, changes);
    qc.invalidateQueries({ queryKey: ['role', id] });
    // The role route keeps the sourcing plan in step with the role (a Recruitment Mode edit reconciles its channels, a status
    // change pauses/closes/seeds it) before it responds — and the plan is cached as "fresh" for 30 s, so re-read it explicitly.
    qc.invalidateQueries({ queryKey: ['sourcing-plan', id] });
    // The server matches the Hiring Manager field against HMS user names; a name nobody has (a typo, a person without an
    // account yet) is saved but gets no Hiring Manager access — say so instead of failing silently.
    const unmatched: string[] = res.data?.unmatched_hiring_managers ?? [];
    if (unmatched.length) {
      toast(`Saved. No HMS user is named ${unmatched.join(', ')} — they won't get Hiring Manager access until a user with exactly that name exists.`, { icon: '⚠️', duration: 9000 });
    }
  };

  const handleStatusUpdate = async () => {
    if (!statusValue) return;
    setSaving(true);
    try {
      const res = await rolesApi.update(id!, { status: statusValue });
      toast.success(`Status updated to ${statusValue}`);
      // jdGeneration is only present when this status change was the Draft/Under-Review → Approved transition (see roles.ts).
      reportJdGeneration(res.data?.jdGeneration);
      setShowStatusModal(false);
      qc.invalidateQueries({ queryKey: ['role', id] });
      // The change is logged as a "Status Changed" activity row; the timeline is its own query, so refresh it like handleApprove does.
      qc.invalidateQueries({ queryKey: ['role-activity', id] });
      // On Hold pauses the sourcing plan, Closed closes it, reopening returns it to draft — all done server-side before it responds.
      qc.invalidateQueries({ queryKey: ['sourcing-plan', id] });
    } catch { toast.error('Failed to update status'); }
    setSaving(false);
  };

  if (roleLoading) return <div className="flex justify-center p-12"><Spinner size="lg" /></div>;
  if (!role) return <EmptyState title="Role not found" />;

  // Shared canonical order from types/index.ts — this used to be a separately
  // hand-maintained copy that had already drifted out of sync (missing
  // Pre-Joining Documents/Joined, still using the old Interview – Round N
  // naming) before the stage-list rework.
  const STAGE_ORDER = STAGES;

  return (
    <div className="legacy-space-y-6">
      {/* Header */}
      <div>
        <BackButton fallback="/roles" label="Roles" />
        <div className="flex items-start gap-4">
          <div className="flex-1">
            <div className="flex items-center gap-3">
              <h1 className="text-xl font-semibold text-gray-900">{role.title}</h1>
              <PriorityBadge priority={role.priority} />
              <StageBadge stage={role.status} />
              {role.is_restricted === true && <RestrictedBadge />}
            </div>
            <div className="flex items-center gap-4 mt-1 text-sm text-gray-500">
              <span>{role.department}</span>
              <span>·</span>
              <span>{role.hiring_manager_name}</span>
              <span>·</span>
              <span>{role.location}</span>
              <span>·</span>
              <AgingBadge alert={role.aging_alert} daysOpen={role.days_open} daysOverdue={role.days_overdue} />
              {sourcingChipInfo && (
                <Link
                  to={`/sourcing?sourcing_role=${role.id}`}
                  title="Open this role's sourcing plan on the Sourcing page"
                  data-testid="sourcing-chip"
                  className={`px-2 py-0.5 rounded-full border text-[11px] font-medium ${
                    sourcingChipInfo.tone === 'red' ? 'bg-red-50 text-red-700 border-red-200'
                    : sourcingChipInfo.tone === 'amber' ? 'bg-amber-50 text-amber-700 border-amber-200'
                    : sourcingChipInfo.tone === 'green' ? 'bg-green-50 text-green-700 border-green-200'
                    : 'bg-gray-100 text-gray-600 border-gray-200'}`}
                >
                  {sourcingChipInfo.text}
                </Link>
              )}
            </div>
          </div>
          <div className="text-right shrink-0 legacy-space-y-2">
            <div>
              <div className="text-2xl font-bold text-gray-900">{total}</div>
              <div className="text-xs text-gray-500">active candidates</div>
            </div>
            {canHR && (
              <button
                onClick={() => { setStatusValue(role.status); setShowStatusModal(true); }}
                className="btn-secondary text-xs py-1.5 px-3"
              >
                Change status
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Role details — all fields inline-editable, per-section Save/Cancel */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <EditableSection
          canEdit={canHR}
          title="Basic Info"
          data={role}
          onSave={saveRoleFields}
          fields={[
            { key: 'title', label: 'Title', type: 'text' },
            { key: 'department', label: 'Department', type: 'select', options: DEPARTMENTS },
            { key: 'hiring_manager_name', label: 'Hiring Manager', type: 'text', hint: HIRING_MANAGER_FIELD_HINT },
            { key: 'priority', label: 'Priority', type: 'select', options: PRIORITIES },
            { key: 'new_or_replacement', label: 'New / Replacement', type: 'select', options: ['New Position', 'Replacement'] },
            { key: 'vacancy_reason', label: 'Vacancy Caused Due To', type: 'multiselect', options: VACANCY_REASONS },
            { key: 'location', label: 'Location', type: 'select', options: LOCATIONS },
            { key: 'employment_type', label: 'Employment Type', type: 'select', options: EMPLOYMENT_TYPES },
            { key: 'num_openings', label: 'Openings', type: 'number' },
          ]}
        />
        <EditableSection
          canEdit={canHR}
          title="Requirements"
          data={role}
          onSave={saveRoleFields}
          fields={[
            { key: 'yoe_required', label: 'Experience', type: 'text' },
            { key: 'qualification_required', label: 'Educational Qualifications', type: 'text' },
            { key: 'ctc_band', label: 'CTC Band', type: 'text', hidden: !canHR },
            { key: 'must_have_skills', label: 'Must-have skills', type: 'textarea' },
            { key: 'nice_to_have_skills', label: 'Nice-to-have skills', type: 'textarea' },
            { key: 'recruitment_mode', label: planOwnsChannels ? 'Recruitment Mode (managed in the Sourcing plan)' : 'Recruitment Mode', type: 'multiselect', options: RECRUITMENT_CHANNELS, readOnly: planOwnsChannels },
          ]}
        />
        {canHR && <CompBenchmarkPanel roleId={role.id} />}
        <EditableSection
          canEdit={canHR}
          title="Description"
          data={role}
          onSave={saveRoleFields}
          fields={[
            { key: 'job_description', label: 'Job Description', type: 'textarea' },
            { key: 'kpi_expectations', label: 'KPI Expectations', type: 'textarea' },
            { key: 'additional_remarks', label: 'Additional Remarks', type: 'textarea' },
          ]}
        />
        <EditableSection
          canEdit={canHR}
          title="Dates"
          tooltip="Open Date is set automatically when the role is approved and can't be edited. Close Target is when the role should be filled: the Age flag on the Roles page and the Dashboard counts the days past it, so moving it out clears an alert."
          data={role}
          onSave={saveRoleFields}
          fields={[
            { key: 'start_date', label: 'Open Date', type: 'date', readOnly: true },
            { key: 'target_closure_date', label: 'Close Target', type: 'date' },
          ]}
        />
        <div className="card p-5 legacy-space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-gray-900">Approval</h2>
            {!editingNote && canHR && (
              <button onClick={() => { setNoteDraft(role.approval_note || ''); setEditingNote(true); }} className="text-gray-400 hover:text-dp-600 p-1" title="Edit Approval Note">
                <Pencil className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <div className="legacy-space-y-2">
            <div>
              <div className="text-xs text-gray-400 mb-0.5">Approver</div>
              <div className="text-sm text-gray-700">{role.approver_name || '—'}</div>
            </div>
            <div>
              <div className="text-xs text-gray-400 mb-0.5">Approval Date</div>
              <div className="text-sm text-gray-700">{role.approval_date ? String(role.approval_date).slice(0, 10) : '—'}</div>
            </div>
            <div>
              <div className="text-xs text-gray-400 mb-0.5">Approval Note</div>
              {editingNote ? (
                <>
                  <textarea
                    className="input h-20 resize-none"
                    value={noteDraft}
                    onChange={e => setNoteDraft(e.target.value)}
                  />
                  <div className="flex gap-2 justify-end pt-1.5">
                    <button onClick={() => setEditingNote(false)} className="btn-secondary text-xs py-1.5 px-3">Cancel</button>
                    <button onClick={handleSaveNote} disabled={savingNote} className="btn-primary text-xs py-1.5 px-3">
                      {savingNote ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                </>
              ) : (
                <div className="text-sm text-gray-700 whitespace-pre-wrap break-words">{role.approval_note || '—'}</div>
              )}
            </div>
          </div>
          {canApproveThisRole && (role.status === 'Draft' || role.status === 'Under Review') && (
            <button
              onClick={handleApprove}
              disabled={approving}
              className="btn-primary text-xs py-1.5 px-3 w-full"
            >
              {approving ? 'Approving…' : 'Approve Role'}
            </button>
          )}
          {canHR && role.status === 'Draft' && (
            <button
              onClick={() => setShowDiscardModal(true)}
              className="text-xs text-red-600 hover:text-red-700 hover:bg-red-50 rounded-lg py-1.5 px-3 w-full transition-colors"
            >
              Discard role
            </button>
          )}
          {canApproveThisRole && (role.status === 'Closed – Filled' || role.status === 'Closed – Cancelled') && (
            <button
              onClick={handleDownloadSummary}
              disabled={downloadingSummary}
              className="btn-secondary text-xs py-1.5 px-3 w-full"
              title="A 1-page retrospective covering every candidate this role ever saw, SLA breaches, and time to close"
            >
              {downloadingSummary ? 'Generating…' : 'Download Closure Summary'}
            </button>
          )}
        </div>
        <div className="legacy-space-y-2">
          <EditableSection
            canEdit={canHR}
            title="Links & Assets"
            tooltip="Long-form and Social JD are generated automatically when a role is Approved. While it is still Approved, HR can re-run them with Regenerate JD (it overwrites both links); once the role moves on they can't be regenerated here. Some roles have a long-form JD written outside the system — for those the link points straight at that document, Regenerate JD doesn't appear, and ResumeIQ scores against it. Assignment Link is the brief emailed to the candidate by Send Assignment."
            data={role}
            onSave={saveRoleFields}
            pendingLabels={role.status === 'Approved' ? {
              jd_drive_link: 'Generating JD…',
              social_jd_drive_link: 'Generating social JD…',
            } : undefined}
            fields={[
              { key: 'jd_drive_link', label: 'Long-form JD', type: 'text', linkify: true },
              { key: 'social_jd_drive_link', label: 'Social JD', type: 'text', linkify: true },
              { key: 'approval_summary_link', label: 'Assignment Link', type: 'text', linkify: true },
            ]}
          />
          {role.jd_source === 'manual' && (
            <p className="text-xs text-gray-400 text-right">Long-form JD manually provided — not system-generated or regenerable here.</p>
          )}
          {canHR && role.status === 'Approved' && role.jd_drive_link && role.jd_source !== 'manual' && (
            <div className="flex justify-end gap-2">
              <button
                onClick={handleRerenderJd}
                disabled={rerenderingJd || regeneratingJd}
                className="btn-secondary text-xs py-1.5 px-3"
                title="Draws both JD PDFs again from the content already stored for this role (no new draft is written), then replaces the two links"
              >
                {rerenderingJd ? 'Re-rendering…' : 'Re-render JD files'}
              </button>
              <button
                onClick={handleRegenerateJd}
                disabled={regeneratingJd}
                className="btn-secondary text-xs py-1.5 px-3"
                title="Re-runs JD content generation and PDF rendering, overwriting the current Long-form and Social JD links"
              >
                {regeneratingJd ? 'Regenerating…' : 'Regenerate JD'}
              </button>
            </div>
          )}
        </div>
      </div>
      <div className="text-xs text-gray-400 -mt-2">
        Openings: {role.num_openings}
      </div>

      {/* Pipeline */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
            <Users className="w-4 h-4 text-gray-400" />
            Pipeline
          </h2>
          <Link to={`/my-tasks?role_id=${role.id}`} className="btn-secondary text-xs py-1.5 px-3 flex items-center gap-1.5">
            <BarChart3 className="w-3.5 h-3.5" />
            Scorecard Summary
          </Link>
        </div>
        {total === 0 ? (
          <div className="card p-8"><EmptyState title="No active candidates in this pipeline" /></div>
        ) : (
          <div className="legacy-space-y-3">
            {STAGE_ORDER.filter(s => pipeline[s]?.length).map(stage => (
              <div key={stage} className="card overflow-hidden">
                <div className="px-4 py-2.5 bg-gray-50 border-b border-gray-100 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <StageBadge stage={stage} />
                    <span className="text-xs text-gray-500">{pipeline[stage].length} candidate{pipeline[stage].length !== 1 ? 's' : ''}</span>
                  </div>
                </div>
                <table className="w-full">
                  <tbody className="legacy-divide-y legacy-divide-gray-50">
                    {pipeline[stage].map(app => (
                      <tr key={app.id} className={`hover:bg-gray-50 ${app.sla_breach ? 'bg-red-50/20' : ''}`}>
                        <td className="table-td font-medium text-gray-900 w-56">
                          <Link to={`/candidates/${app.candidate_id}`} className="hover:text-dp-600">
                            {(app as Application & { candidate_name?: string }).candidate_name}
                          </Link>
                        </td>
                        <td className="table-td text-xs text-gray-500">{app.source_channel}</td>
                        <td className="table-td"><FitScore score={app.ai_fit_score} /></td>
                        <td className="table-td text-xs text-gray-400">{app.recruiter_screening_status}</td>
                        <td className="table-td">
                          {app.sla_breach && (
                            <span className="text-xs bg-red-100 text-red-700 px-1.5 py-0.5 rounded-sm font-medium" title={SLA_FLAG_INFO}>SLA</span>
                          )}
                        </td>
                        <td className="table-td">
                          <Link to={`/candidates/${app.candidate_id}`} className="text-gray-400 hover:text-dp-600">
                            <ChevronRight className="w-4 h-4" />
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
          </div>
        )}
      </div>


      {/* Activity timeline — mirrors CandidateDetail.tsx's own (item #25) */}
      <div className="card overflow-hidden">
        <div className="px-5 py-3 border-b border-gray-100">
          <h2 className="text-sm font-semibold text-gray-900">Activity timeline</h2>
        </div>
        {activity.length === 0 ? (
          <div className="p-8"><EmptyState title="No activity logged yet" /></div>
        ) : (
          <div className="legacy-divide-y legacy-divide-gray-50 max-h-80 overflow-y-auto">
            {(activity as Array<Record<string, unknown>>).map((evt, i) => (
              <div key={i} className="px-5 py-3 flex items-start gap-3">
                <div className="w-2 h-2 rounded-full bg-dp-400 mt-1.5 shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-gray-900">{String(evt.event_type)}</span>
                    <span className="text-xs text-gray-400">by {String(evt.performed_by_name || 'System')}</span>
                  </div>
                  {evt.event_detail && <p className="text-xs text-gray-500 mt-0.5">{String(evt.event_detail)}</p>}
                </div>
                <span className="text-xs text-gray-400 whitespace-nowrap shrink-0">{evt.created_at ? format(new Date(String(evt.created_at)), 'MMM d, h:mm a') : ''}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {showStatusModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6 legacy-space-y-4">
            <h3 className="text-base font-semibold">Update status</h3>
            <select value={statusValue} onChange={e => setStatusValue(e.target.value)} className="select">
              {ROLE_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setShowStatusModal(false)} className="btn-secondary">Cancel</button>
              <button onClick={handleStatusUpdate} disabled={saving} className="btn-primary">{saving ? 'Saving…' : 'Update'}</button>
            </div>
          </div>
        </div>
      )}

      {showDiscardModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6 legacy-space-y-4">
            <h3 className="text-base font-semibold text-gray-900">Discard {role.title}?</h3>
            <p className="text-sm text-gray-500">
              This permanently deletes this Draft role. This cannot be undone.
            </p>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setShowDiscardModal(false)} className="btn-secondary">Cancel</button>
              <button
                onClick={handleDiscard}
                disabled={discarding}
                className="px-4 py-2 rounded-lg text-sm font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                {discarding ? 'Discarding…' : 'Discard'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
