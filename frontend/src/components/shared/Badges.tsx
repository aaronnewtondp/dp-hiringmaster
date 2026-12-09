import { PRIORITY_COLORS, Priority, AgingAlert } from '../../types/index.ts';
import { priorityInfo, SLA_FLAG_INFO, AGING_NO_TARGET_INFO, FIT_GREEN_FROM, FIT_AMBER_FROM } from '../../utils/columnInfo.ts';

// ─── Priority badge ───────────────────────────────────────────────────────────
export function PriorityBadge({ priority }: { priority: Priority }) {
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${PRIORITY_COLORS[priority]}`} title={priorityInfo(priority)}>
      {priority}
    </span>
  );
}

// ─── Restricted-role badge ────────────────────────────────────────────────────
// Shown beside a role's title when the backend says the role is restricted (roles.is_restricted). The backend sends the role only to the people on its
// access list, so seeing this badge means "you are one of the few who may see this": it is a reminder not to share it, never a control.
export const RESTRICTED_ROLE_INFO = 'Restricted role: only the people on its access list can see this role, its candidates, sourcing and tasks. Being HR, Leadership or Super Admin does not grant access to it.';
export function RestrictedBadge() {
  return (
    <span
      data-testid="restricted-badge"
      className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-slate-800 text-white whitespace-nowrap"
      title={RESTRICTED_ROLE_INFO}
    >
      Restricted
    </span>
  );
}

// ─── Stage badge ──────────────────────────────────────────────────────────────
export function StageBadge({ stage }: { stage: string }) {
  const color =
    stage === 'Joined'            ? 'bg-green-100 text-green-800' :
    stage === 'Offer Accepted'    ? 'bg-emerald-100 text-emerald-800' :
    stage === 'Offer Released'    ? 'bg-teal-100 text-teal-800' :
    stage === 'Offer Discussion'  ? 'bg-cyan-100 text-cyan-800' :
    stage === 'Rejected'          ? 'bg-red-100 text-red-800' :
    stage === 'Withdrawn'         ? 'bg-gray-100 text-gray-600' :
    stage.startsWith('Interview') ? 'bg-dp-100 text-dp-800' :
    stage === 'Founders Round'    ? 'bg-indigo-100 text-indigo-800' :
    stage === 'Assignment Round'  ? 'bg-violet-100 text-violet-700' :
    stage === 'Applied and Screened' ? 'bg-yellow-100 text-yellow-800' :
    'bg-gray-100 text-gray-600';

  return (
    // max-w-full + truncate is load-bearing in any narrow table column — a
    // long stage name ("Pre-Joining Documents", "Interview Round 1") is
    // wider than several of this app's fixed-width Stage columns, and
    // without this the badge just overflowed past its own <td> into the
    // next column instead of clipping (this component has no width of its
    // own to constrain against otherwise). Self-contained here so every
    // table using this badge is protected, not just the one a bug report
    // happened to be filed against.
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium max-w-full truncate ${color}`}
      title={stage}
    >
      {stage}
    </span>
  );
}

// ─── Status badge ─────────────────────────────────────────────────────────────
export function StatusBadge({ status }: { status: string }) {
  const color =
    status === 'Active'          ? 'bg-green-100 text-green-700' :
    status === 'Rejected'        ? 'bg-red-100 text-red-700' :
    status === 'Withdrawn'       ? 'bg-gray-100 text-gray-600' :
    status === 'Joined'          ? 'bg-emerald-100 text-emerald-700' :
    status === 'Hold for Future' ? 'bg-purple-100 text-purple-700' :
    'bg-gray-100 text-gray-600';
  return (
    <span className={`inline-flex px-2 py-0.5 rounded-md text-xs font-medium ${color}`}>
      {status}
    </span>
  );
}

// ─── Aging indicator ─────────────────────────────────────────────────────────
// "Nd over" is days past the Close Target. A flagged role with 0 days over has no Close Target (utils/aging.ts flags it
// on days open instead and reports 0 days over), so it reads "no target" instead of a misleading "0d over", and its hover
// says why it is flagged.
export function AgingBadge({ alert, daysOpen, daysOverdue }: { alert: AgingAlert; daysOpen: number; daysOverdue: number }) {
  const hover = daysOverdue > 0 ? `${daysOpen}d since the role opened; ${daysOverdue}d past its Close Target` : `${daysOpen}d since the role opened. ${AGING_NO_TARGET_INFO}`;
  const text = daysOverdue > 0 ? `${daysOverdue}d over · ${daysOpen}d open` : `${daysOpen}d open · no target`;
  if (alert === 'red')    return <span className="text-xs font-medium font-mono text-red-600" title={hover}>🔴 {text}</span>;
  if (alert === 'yellow') return <span className="text-xs font-medium font-mono text-amber-600" title={hover}>🟡 {text}</span>;
  return <span className="text-xs font-mono text-gray-500">{daysOpen}d open</span>;
}

// ─── Gender tag — 'M'/'F' shown as-is, unrecognized/ambiguous names show a
// plain dash rather than guessing (see backend genderClassifier.ts) ─────────
export function GenderBadge({ gender }: { gender?: 'M' | 'F' | null }) {
  if (!gender) return <span className="text-xs text-gray-400" title="Unknown">—</span>;
  return <span className="text-xs font-medium text-gray-600">{gender}</span>;
}

// ─── Fit score ────────────────────────────────────────────────────────────────
export function FitScore({ score }: { score?: number | null }) {
  if (score == null) return <span className="text-xs text-gray-400">—</span>;
  const color = score >= FIT_GREEN_FROM ? 'text-green-700 font-semibold' : score >= FIT_AMBER_FROM ? 'text-amber-700' : 'text-red-600';
  return <span className={`text-sm font-mono ${color}`}>{score}</span>;
}

// ─── SLA indicator ────────────────────────────────────────────────────────────
export function SlaBadge({ breached }: { breached: boolean }) {
  if (!breached) return null;
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-700" title={SLA_FLAG_INFO}>
      SLA
    </span>
  );
}

export function OverBudgetBadge({ overBudget }: { overBudget: boolean }) {
  if (!overBudget) return null;
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-700">
      Over Budget
    </span>
  );
}

// ─── Empty state ──────────────────────────────────────────────────────────────
export function EmptyState({ title, message }: { title: string; message?: string }) {
  return (
    <div className="text-center py-12">
      <p className="text-sm font-medium text-gray-500">{title}</p>
      {message && <p className="text-xs text-gray-400 mt-1">{message}</p>}
    </div>
  );
}

// ─── Loading spinner ──────────────────────────────────────────────────────────
export function Spinner({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  const sz = size === 'sm' ? 'h-4 w-4' : size === 'lg' ? 'h-10 w-10' : 'h-6 w-6';
  return (
    <div className={`animate-spin rounded-full border-2 border-gray-200 border-t-dp-600 ${sz}`} />
  );
}

// ─── Section header ───────────────────────────────────────────────────────────
export function SectionHeader({ title, subtitle, action }: {
  title: string; subtitle?: string; action?: React.ReactNode
}) {
  return (
    <div className="flex items-start justify-between mb-4">
      <div>
        <h2 className="text-base font-semibold text-gray-900">{title}</h2>
        {subtitle && <p className="text-sm text-gray-500 mt-0.5">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}
