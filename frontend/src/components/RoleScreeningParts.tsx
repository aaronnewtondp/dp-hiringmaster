import { useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { RefreshCw } from 'lucide-react';
import { applicationsApi } from '../services/api.ts';
import { useAuth } from '../contexts/AuthContext.tsx';
import type { Application, RoleScreeningQuestion, RoleScreeningResult } from '../types/index.ts';
import { ANSWER_KEYS, F1_PART2_MATCH, HR_RESULT_COPY, VERDICT_STYLE, fmtDelta, verdictFor } from '../utils/roleScreening.ts';

// Roles with a screening profile (today VP - B2B Sales) only. Every export renders nothing for a role without one.
export const hasRoleScreening = (app: Pick<Application, 'role_screening' | 'role_screening_profile'>) =>
  !!app.role_screening || !!app.role_screening_profile;

/** PASS / FLAG / FAIL beside one form question, with the one-line reason and the guide's key (title tooltip + a details expander). */
export function QuestionVerdict({ app, question }: { app: Pick<Application, 'role_screening'>; question: string }) {
  const q = verdictFor(app.role_screening, question);
  if (!q) return null;
  const key = ANSWER_KEYS[q.key];
  return (
    <div className="mt-1" data-testid={`verdict-${q.key}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`text-[11px] px-1.5 py-0.5 rounded-sm font-semibold ${VERDICT_STYLE[q.verdict]}`}
          title={`Guide key. Pass: ${key.pass} Flag: ${key.flag} Fail: ${key.fail}`}>{q.verdict}</span>
        {F1_PART2_MATCH.test(question) && <span className="text-[10px] text-gray-400">(part of F1)</span>}
        <span className="text-[11px] text-gray-500">{q.reason}</span>
        {q.byCode && <span className="text-[10px] text-gray-400">(decided by rule)</span>}
        {!q.gating && <span className="text-[10px] text-gray-400">(not part of the gate)</span>}
      </div>
      <details className="mt-0.5">
        <summary className="text-[11px] text-dp-600 cursor-pointer hover:underline">Guide answer key</summary>
        <ul className="text-[11px] text-gray-500 mt-0.5 legacy-space-y-0.5">
          <li><strong className="text-green-700">Pass:</strong> {key.pass}</li>
          <li><strong className="text-amber-700">Flag:</strong> {key.flag}</li>
          <li><strong className="text-red-700">Fail:</strong> {key.fail}</li>
        </ul>
        {q.countedUnder && <p className="text-[11px] text-gray-400 mt-0.5">Its deduction is counted under Not-hiring item {q.countedUnder}, so it is not taken twice.</p>}
      </details>
    </div>
  );
}

/** The overall HR-screen result line, above the answers. */
export function HrScreenResultLine({ rs }: { rs: RoleScreeningResult | null | undefined }) {
  if (!rs || (rs.status !== 'completed' && rs.status !== 'needs_review')) return null;
  const c = HR_RESULT_COPY[rs.hrScreenResult];
  if (!c) return null;
  const mansi = (rs.redFlags?.length ?? 0) >= 2;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-2" data-testid="hr-screen-result">
      <span className="text-xs text-gray-500">HR screen result:</span>
      <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${c.cls}`} title={c.hint}>{c.label}</span>
      {rs.missingQuestions?.length > 0 && <span className="text-[11px] text-gray-400">No answer on file for {rs.missingQuestions.join(', ')} (not penalised).</span>}
      {mansi && <span className="text-[11px] text-red-600 font-medium">Two or more pre-call red flags: send to Mansi before the HR call.</span>}
    </div>
  );
}

function RerunButton({ app }: { app: Application }) {
  const { canHR } = useAuth();
  const qc = useQueryClient();
  const rerun = useMutation({
    mutationFn: () => applicationsApi.rerunRoleScreening(app.id),
    onSuccess: () => {
      toast.success('Role screening re-run');
      qc.invalidateQueries({ queryKey: ['candidate'] });
      qc.invalidateQueries({ queryKey: ['applications'] });
    },
    onError: (err: unknown) => {
      const e = err as { response?: { data?: { error?: string } } };
      toast.error(e.response?.data?.error || 'Could not re-run the role screening');
    },
  });
  if (!canHR) return null;
  return (
    <button onClick={() => rerun.mutate()} disabled={rerun.isPending}
      className="inline-flex items-center gap-1 text-[11px] text-dp-600 hover:text-dp-700 hover:underline font-medium disabled:opacity-50">
      <RefreshCw className={`w-3 h-3 ${rerun.isPending ? 'animate-spin' : ''}`} /> Re-run role screening
    </button>
  );
}

const penalty = (q: { penalty: number }) => (q.penalty ? fmtDelta(-Math.abs(q.penalty)) : '0');

/** "Role screening adjustments": base score, each deduction with its reason, the caps, the final score. */
export function RoleScreeningAdjustments({ app }: { app: Application }) {
  if (!hasRoleScreening(app)) return null;
  const rs = app.role_screening;
  const header = (
    <div className="flex items-center justify-between mb-1.5">
      <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Role screening adjustments</span>
      <RerunButton app={app} />
    </div>
  );
  if (!rs) {
    return <div className="border-t border-gray-100 pt-3 mt-3" data-testid="role-screening-adjustments">{header}
      <p className="text-xs text-gray-400">Not run yet for this application. HR can run it with Re-run.</p></div>;
  }
  const failed = rs.status === 'failed' || rs.status === 'pending' || rs.status === 'needs_review';
  const deductions: RoleScreeningQuestion[] = (rs.questions ?? []).filter(q => q.penalty > 0 || q.countedUnder);
  const hits = (rs.notHiring ?? []).filter(n => n.verdict === 'hit');
  return (
    <div className="border-t border-gray-100 pt-3 mt-3" data-testid="role-screening-adjustments">
      {header}
      {failed && (
        <p className="text-xs text-amber-700 bg-amber-50 rounded-sm px-2 py-1 mb-1.5">
          {rs.status === 'needs_review' ? 'Needs a human look: ' : rs.status === 'pending' ? 'Still running: ' : 'Could not complete: '}
          {rs.message || 'no adjustment was applied to the score.'}
        </p>
      )}
      {rs.lastError && <p className="text-[11px] text-amber-700 mb-1.5">The latest re-run did not complete ({rs.lastError.message}); the earlier result below still applies.</p>}
      {rs.status === 'completed' || rs.base != null ? (
        <>
          <table className="w-full text-xs">
            <tbody>
              <tr className="border-b border-gray-50"><td className="py-1 px-1 text-gray-500 w-44">ResumeIQ score before screening</td><td className="py-1 px-1 w-14 text-right">{rs.base != null ? Number(rs.base).toFixed(1) : '—'}</td><td /></tr>
              {deductions.map(q => (
                <tr key={q.key} className="border-b border-gray-50">
                  <td className="py-1 px-1 text-gray-500">Question {q.key} ({q.verdict})</td>
                  <td className="py-1 px-1 text-right text-red-600">{penalty(q)}</td>
                  <td className="py-1 px-2 text-gray-400 italic">{q.reason}{q.countedUnder ? ` Counted under ${q.countedUnder}.` : ''}</td>
                </tr>
              ))}
              {hits.map(n => (
                <tr key={n.id} className="border-b border-gray-50">
                  <td className="py-1 px-1 text-gray-500">Not hiring {n.id}</td>
                  <td className="py-1 px-1 text-right text-red-600">{penalty(n)}</td>
                  <td className="py-1 px-2 text-gray-400 italic">{n.label}{n.countedUnder ? ` Counted under ${n.countedUnder}.` : ''}</td>
                </tr>
              ))}
              <tr className="border-b border-gray-50"><td className="py-1 px-1 text-gray-500">Total adjustment</td><td className="py-1 px-1 text-right">{fmtDelta(rs.adjustment)}</td><td className="py-1 px-2 text-gray-400 italic">Never below −6</td></tr>
              {rs.caps?.map(c => <tr key={c.id}><td className="py-1 px-1 text-gray-500">Cap {c.max.toFixed(1)}</td><td /><td className="py-1 px-2 text-gray-400 italic">{c.reason}</td></tr>)}
              <tr><td className="py-1 px-1 font-medium text-gray-700">Final score</td><td className="py-1 px-1 text-right font-semibold text-gray-900">{rs.final != null ? Number(rs.final).toFixed(1) : '—'}</td>
                <td className="py-1 px-2 text-gray-400 italic">{rs.capLowered ? 'A cap lowered it.' : ''}</td></tr>
            </tbody>
          </table>
          {!rs.resumeRead && <p className="text-[11px] text-gray-400 mt-1">The resume could not be read, so this rests on the form answers.</p>}
        </>
      ) : null}
    </div>
  );
}

/** "Not-hiring check": hits with the evidence quote, and the items that could not be verified. */
export function NotHiringCheck({ app }: { app: Application }) {
  const rs = app.role_screening;
  if (!rs || !Array.isArray(rs.notHiring) || rs.notHiring.length === 0) return null;
  const hits = rs.notHiring.filter(n => n.verdict === 'hit');
  const unclear = rs.notHiring.filter(n => n.verdict === 'unclear');
  const clear = rs.notHiring.filter(n => n.verdict === 'no_hit');
  return (
    <div className="border-t border-gray-100 pt-3 mt-3" data-testid="not-hiring-check">
      <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Not-hiring check</span>
      {hits.length === 0 ? <p className="text-xs text-green-700 mt-1">No item from "Who we're not hiring" was confirmed.</p> : (
        <ul className="mt-1 text-xs legacy-space-y-1">
          {hits.map(n => (
            <li key={n.id}>
              <span className="text-red-600 font-medium">{n.id} — {n.label}</span>
              {n.evidence && <blockquote className="border-l-2 border-red-200 pl-2 text-gray-500 italic">"{n.evidence}"</blockquote>}
              {n.reason && <span className="text-gray-400"> {n.reason}</span>}
            </li>
          ))}
        </ul>
      )}
      {unclear.length > 0 && (
        <p className="text-[11px] text-gray-500 mt-1.5"><span className="font-medium">Not verified</span> (no deduction; check by hand): {unclear.map(n => `${n.id} ${n.label}`).join('; ')}</p>
      )}
      {clear.length > 0 && <p className="text-[11px] text-gray-400 mt-1">Not found: {clear.map(n => n.id).join(', ')}.</p>}
      {rs.redFlags?.length > 0 && (
        <div className="mt-1.5">
          <div className="text-[11px] text-red-500 font-medium">Pre-call red flags</div>
          <ul className="text-[11px] text-gray-600 legacy-space-y-0.5">{rs.redFlags.map((f, i) => <li key={i}>• {f}</li>)}</ul>
        </div>
      )}
    </div>
  );
}
