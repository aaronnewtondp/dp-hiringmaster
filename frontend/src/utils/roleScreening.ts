// Frontend side of role screening (roles with a screening profile, today R0023 VP - B2B Sales). The guide's answer key per form question is
// copied from backend/src/services/roleScreening/b2bSalesLeader.ts (QUESTIONS[].answerKey); crossPackageTwins-style drift is pinned by
// utils/roleScreening.test.ts, which reads the backend file as text.
import type { HrScreenResult, RoleScreeningQuestion, RoleScreeningResult, ScreeningQuestionKey, ScreeningVerdict } from '../types/index.ts';

export const ANSWER_KEYS: Record<ScreeningQuestionKey, { pass: string; flag: string; fail: string }> = {
  F1: {
    pass: 'Q1 (sellers, years, hiring): 3 or more sellers, for 3 years or more, hired some. Q2 (how many hit target last year): a number AND two names of sellers they hired who did.',
    flag: 'Q1: fewer sellers or fewer years, or did not hire them. Q2: a number but no names.',
    fail: 'Q1: never managed sellers. Q2: cannot say how many hit target. F1 is the worse of its two answers.',
  },
  F2: {
    pass: 'Technical services or solutions, designed for each customer (site assessment, proposal, performance commitments). Water or wastewater is a plus: note it.',
    flag: 'Products only, or a mix of designed solutions and a product list.',
    fail: 'Nothing technical, or only from a product list or rate contract.',
  },
  F3: { pass: 'Named industries; a plant head or corporate signer.', flag: 'Only a purchase officer signed.', fail: 'Buildings only, no industry.' },
  F4: { pass: 'A figure and named deals.', flag: 'A figure only, no deals.', fail: 'Closes nothing personally (a 0 answer).' },
  F5: { pass: 'A specific place, dates and numbers.', flag: 'Vague, or inherited.', fail: 'Never built one.' },
  F6: {
    pass: 'More than 25% of the time, or "It depends; I would like to discuss" (raise it on the HR call).',
    flag: 'Not used for this question.',
    fail: 'Up to 25% of the time: won\'t travel enough, the role is heavy travel across NCR, West, South. Counts like any Fail (pass to Mansi only if nothing is a Fail).',
  },
};

// Same patterns the backend matches the stored question title with, used only when a title is not an exact match of a stored verdict.
const MATCHERS: Array<[ScreeningQuestionKey, RegExp]> = [
  ['F1', /how many sellers have reported to you|how many of those you managed last year hit their target/i],
  ['F2', /what technical solutions or services have you sold/i],
  ['F3', /which industries have you personally sold to/i],
  ['F4', /what did you personally close in your last full financial year/i],
  ['F5', /territory or market you opened from zero/i],
  ['F6', /share of your time could you spend travelling/i],
];

/** The second form question behind F1: it has no verdict row of its own, it shares F1's. */
export const F1_PART2_MATCH = /how many of those you managed last year hit their target/i;

/** The stored verdict for a form question: exact title first, else by the question's wording. */
export function verdictFor(rs: RoleScreeningResult | null | undefined, question: string): RoleScreeningQuestion | null {
  if (!rs || rs.status === 'failed' || rs.status === 'pending' || !Array.isArray(rs.questions)) return null;
  const exact = rs.questions.find(q => q.question === question);
  if (exact) return exact;
  const hit = MATCHERS.find(([, re]) => re.test(question));
  return hit ? rs.questions.find(q => q.key === hit[0]) ?? null : null;
}

export const VERDICT_STYLE: Record<ScreeningVerdict, string> = {
  PASS: 'bg-green-100 text-green-800',
  FLAG: 'bg-amber-100 text-amber-800',
  FAIL: 'bg-red-100 text-red-800',
};

export const HR_RESULT_COPY: Record<HrScreenResult, { label: string; cls: string; hint: string }> = {
  pass_to_mansi: { label: 'Pass to Mansi', cls: 'bg-green-100 text-green-800', hint: 'No Fail (travel included), and every gating question (1-6 and 8) is a Pass.' },
  review: { label: 'Needs HR review', cls: 'bg-amber-100 text-amber-800', hint: 'No Fail, but at least one gating question is a Flag.' },
  fail: { label: 'Fail', cls: 'bg-red-100 text-red-800', hint: 'At least one question is a Fail (a gating question, or the travel question).' },
  incomplete: { label: 'Incomplete', cls: 'bg-gray-100 text-gray-600', hint: 'Some gating answers are missing from this application, so the result cannot be called.' },
};

export const fmtDelta = (n: number) => (n === 0 ? '0' : `${n < 0 ? '−' : '+'}${Math.abs(n).toFixed(2).replace(/\.?0+$/, '')}`);
