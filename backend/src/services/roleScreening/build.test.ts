import { describe, it, expect } from 'vitest';
import { blankVerdict, buildResult, formAnswers, isBlankAnswer, isNilCloseAnswer, modelQuestions, travelVerdict } from './build.js';
import { F1B_ANSWER, Q, STRONG_ANSWERS } from './fixtures.js';
import { TWO_RED_FLAGS_TEXT } from './b2bSalesLeader.js';
import type { AnalysisOutput } from './analyze.js';
import type { NotHiringId, QuestionKey } from './types.js';

const NOW = new Date('2026-12-09T10:00:00Z');
function analysis(over: { q?: Partial<Record<QuestionKey, 'PASS' | 'FLAG' | 'FAIL'>>; n?: Partial<Record<NotHiringId, 'hit' | 'no_hit' | 'unclear'>>; flags?: string[] } = {}): AnalysisOutput {
  const questions: AnalysisOutput['questions'] = {};
  for (const k of ['F1', 'F2', 'F3', 'F4', 'F5'] as const) questions[k] = { verdict: over.q?.[k] ?? 'PASS', reason: `${k} reason`, quoteChecked: 'none' };
  const notHiring = {} as AnalysisOutput['notHiring'];
  for (let i = 1; i <= 8; i++) { const id = `N${i}` as NotHiringId; const v = over.n?.[id] ?? 'no_hit'; notHiring[id] = { verdict: v, reason: 'r', ...(v === 'hit' ? { evidence: 'a verified quote here' } : {}) }; }
  const redFlagSignals: AnalysisOutput['redFlagSignals'] = {};
  for (const f of over.flags ?? []) (redFlagSignals as Record<string, unknown>)[f] = { yes: true, evidence: 'e' };
  return { model: 'm', questions, notHiring, redFlagSignals, notes: [] };
}
const answers = formAnswers(STRONG_ANSWERS);
const build = (a: AnalysisOutput | null, ans = answers, base = 8) => buildResult({ base, answers: ans, analysis: a, model: 'm', resumeRead: true, now: NOW });

describe('formAnswers', () => {
  it('finds the six answers by title, keeps the stored question text, and ignores everything else', () => {
    const a = formAnswers([...STRONG_ANSWERS, { question: 'Current CTC', answer: '30' }, null, { question: 5, answer: 'x' }, { question: Q.F1, answer: 'second copy' }]);
    expect(Object.keys(a).sort()).toEqual(['F1', 'F2', 'F3', 'F4', 'F5', 'F6']);
    expect(a.F1?.question).toBe(Q.F1);
    expect(a.F1?.answer).toMatch(/Seven sellers/);          // the first match wins
  });
  it('tolerates null, undefined and non-arrays', () => { for (const v of [null, undefined, 'x', 3, {}]) expect(formAnswers(v)).toEqual({}); });
});

describe('isBlankAnswer / blankVerdict / travelVerdict', () => {
  it('blank and N/A-like answers are blank; a bare 0 and real text are not', () => {
    for (const t of ['', '   ', 'N/A', 'na', 'None', 'nil', '-', "can't say", 'Cannot say', 'Under NDA', undefined, null]) expect(isBlankAnswer(t as string)).toBe(true);
    for (const t of ['0', '0 - closed nothing', 'Rs 5 Cr', 'Not much but some deals']) expect(isBlankAnswer(t)).toBe(false);
  });
  it('REVIEW: punctuation around a non-answer does not make it an answer', () => {
    for (const t of ['N/A.', 'N.A.', 'None!', ' - ', 'n/a;']) expect(isBlankAnswer(t)).toBe(true);
  });
  it('REVIEW: F4 zero answers are the key\'s Fail, decided in code (not left to the model, not a blank Flag)', () => {
    for (const t of ['0', '0.', 'Rs 0', '₹0', '0 Cr', 'Rs. 0', 'zero', 'nil', 'None', 'Nothing', 'no']) expect(isNilCloseAnswer(t)).toBe(true);
    for (const t of ['0 - but my team closed 4 Cr', 'Rs 5 Cr', '10', 'N/A', '0.5 Cr', '']) expect(isNilCloseAnswer(t)).toBe(false);
    const ans = formAnswers(STRONG_ANSWERS.map(a => (a.question === Q.F4 ? { ...a, answer: '0' } : a)));
    expect(modelQuestions(ans).map(a => a.key)).toEqual(['F1', 'F2', 'F3', 'F5']);
    const r = build(analysis({ q: { F4: 'PASS' } }), ans);       // even if the model had said PASS it is never asked
    expect(r.questions.find(q => q.key === 'F4')).toMatchObject({ verdict: 'FAIL', byCode: true, penalty: 2 });
    expect(r.caps.map(c => c.id)).toContain('gating_fail');
    expect(r.hrScreenResult).toBe('fail');
  });
  it('REVIEW: a blank travel answer gives no row (not a PASS)', () => {
    const ans = formAnswers(STRONG_ANSWERS.map(a => (a.question === Q.F6 ? { ...a, answer: '' } : a)));
    expect(build(analysis(), ans).questions.map(q => q.key)).toEqual(['F1', 'F2', 'F3', 'F4', 'F5']);
  });
  it('a blank F1 is a Fail (the key: "can\'t say"); any other blank is a Flag', () => {
    expect(blankVerdict('F1').verdict).toBe('FAIL');
    for (const k of ['F2', 'F3', 'F4', 'F5'] as const) expect(blankVerdict(k).verdict).toBe('FLAG');
  });
  it('travel: Up to 25% -> FAIL; every other option PASS', () => {
    expect(travelVerdict('Up to 25%').verdict).toBe('FAIL');
    expect(travelVerdict('Up to 25%').reason).toMatch(/heavy travel across NCR, West, South/);
    for (const t of ['More than 25% and up to 50%', 'More than 50% and up to 75%', 'More than 75%']) expect(travelVerdict(t).verdict).toBe('PASS');
    expect(travelVerdict('It depends; I would like to discuss')).toMatchObject({ verdict: 'PASS' });
    expect(travelVerdict('It depends; I would like to discuss').reason).toMatch(/discuss/);
    expect(travelVerdict('I could do about 30 percent').verdict).toBe('PASS');
  });
});

describe('buildResult', () => {
  it('a clean applicant: completed, pass_to_mansi, no adjustment, no caps, not copying the answers', () => {
    const r = build(analysis());
    expect(r).toMatchObject({ version: 1, profile: 'b2b_sales_leader', status: 'completed', base: 8, adjustment: 0, final: 8, caps: [], capLowered: false, hrScreenResult: 'pass_to_mansi', missingQuestions: [], resumeRead: true });
    expect(r.questions.map(q => q.key)).toEqual(['F1', 'F2', 'F3', 'F4', 'F5', 'F6']);
    expect(r.questions.every(q => !('answer' in q))).toBe(true);
    expect(r.questions[0]).toMatchObject({ question: Q.F1, hrQuestions: [1, 2], gating: true });
    expect(r.notHiring).toHaveLength(8);
    expect(r.openQuestions?.join(' ')).toMatch(/9th/);
    expect(JSON.stringify(r)).not.toMatch(/Seven sellers reported/);
  });
  it('a FAIL and an N1 hit on the same fact: the question carries it, the hit says so', () => {
    const r = build(analysis({ q: { F3: 'FAIL' }, n: { N1: 'hit' } }), answers, 9);
    expect(r.adjustment).toBe(-2);
    expect(r.final).toBe(4);
    expect(r.hrScreenResult).toBe('fail');
    expect(r.questions.find(q => q.key === 'F3')).toMatchObject({ penalty: 2 });
    expect(r.notHiring.find(n => n.id === 'N1')).toMatchObject({ verdict: 'hit', penalty: 0, countedUnder: 'F3', evidence: 'a verified quote here' });
    expect(r.caps.map(c => c.id).sort()).toEqual(['core_not_hiring', 'gating_fail']);
  });
  it('the travel radio is decided by code even if the model says something', () => {
    const r = build(analysis(), formAnswers([...STRONG_ANSWERS.slice(0, 5), { question: Q.F6, answer: 'Up to 25%' }]), 8);
    expect(r.questions.find(q => q.key === 'F6')).toMatchObject({ verdict: 'FAIL', byCode: true, penalty: 2 });
    expect(r.adjustment).toBe(-2);
    expect(r.hrScreenResult).toBe('fail');      // F6 FAIL counts like any Fail
    expect(r.final).toBeLessThanOrEqual(4);
    expect(r.caps.map(c => c.id)).toEqual(['gating_fail']);
  });
  it('blank answers are decided by code, with no model verdict needed', () => {
    const ans = formAnswers([{ question: Q.F1, answer: 'N/A' }, { question: Q.F2, answer: '' }]);
    const r = build(null, ans, 7);
    expect(r.questions.find(q => q.key === 'F1')).toMatchObject({ verdict: 'FAIL', byCode: true });
    expect(r.questions.find(q => q.key === 'F2')).toMatchObject({ verdict: 'FLAG', byCode: true });
    expect(r.missingQuestions).toEqual(['F3', 'F4', 'F5']);
    expect(r.hrScreenResult).toBe('fail');
  });
  it('a model verdict missing for a question that needed one is an error, never a silent pass', () => {
    const a = analysis(); delete a.questions.F2;
    expect(() => build(a)).toThrow(/no model verdict for F2/);
  });
  it('a manually added candidate with no form answers: not-hiring check only, incomplete, nothing deducted for missing questions', () => {
    const r = build(analysis({ n: { N6: 'hit' } }), {}, 7);
    expect(r.questions).toEqual([]);
    expect(r.missingQuestions).toEqual(['F1', 'F2', 'F3', 'F4', 'F5']);
    expect(r.hrScreenResult).toBe('incomplete');
    expect(r.adjustment).toBe(-1.5);
  });
  it('red flags: the verified signals plus N8 as "three or more moves"; two or more add the send-to-Mansi line', () => {
    expect(build(analysis()).redFlags).toEqual([]);
    expect(build(analysis({ flags: ['teamSizeMismatch'] })).redFlags).toEqual(['A team size that does not fit the title']);
    const two = build(analysis({ flags: ['teamSizeMismatch'], n: { N8: 'hit' } }));
    expect(two.redFlags).toEqual(['Three or more moves in five years', 'A team size that does not fit the title', TWO_RED_FLAGS_TEXT]);
    expect(two.adjustment).toBe(-1.5);                       // only N8 deducts; the flags themselves do not
  });
  it('model notes are kept as the message', () => {
    const a = analysis(); a.notes = ['N3: the quoted evidence is not in the resume or the answers, so the hit was not counted'];
    expect(build(a).message).toMatch(/N3/);
  });
});

describe('modelQuestions', () => {
  it('returns only non-blank F1-F5 answers (never the travel question)', () => {
    const ans = formAnswers([...STRONG_ANSWERS.slice(0, 3), { question: Q.F4, answer: 'N/A' }, { question: Q.F6, answer: 'Up to 25%' }]);
    expect(modelQuestions(ans).map(a => a.key)).toEqual(['F1', 'F2', 'F3']);
  });
});

describe('F1 rests on two form questions', () => {
  it('both answers are merged into one F1 answer, each labelled', () => {
    const a = formAnswers([...STRONG_ANSWERS, { question: Q.F1B, answer: F1B_ANSWER }]);
    expect(a.F1?.answer).toMatch(/Question 1[^\n]*Seven sellers[\s\S]*Question 2[^\n]*Asha Rao/);
    expect(a.F1?.question).toBe(Q.F1);
  });
  it('the second question is found with or without the "VP - B2B Sales:" prefix', () => {
    const a = formAnswers([{ question: Q.F1, answer: 'Four sellers, three years, hired two' }, { question: `VP - B2B Sales: ${Q.F1B}`, answer: 'Three' }]);
    expect(a.F1?.answer).toMatch(/Question 2[^\n]*Three/);
  });
  it('a missing or blank second answer alone costs nothing: F1 is the first answer unchanged', () => {
    expect(formAnswers(STRONG_ANSWERS).F1?.answer).toBe(STRONG_ANSWERS[0].answer);
    expect(formAnswers([...STRONG_ANSWERS, { question: Q.F1B, answer: 'N/A' }]).F1?.answer).toBe(STRONG_ANSWERS[0].answer);
  });
  it('a blank second answer with no first answer gives no F1 row', () => {
    expect(formAnswers([{ question: Q.F1B, answer: '' }]).F1).toBeUndefined();
  });
  it('only the second answer: F1 is judged from it, the first marked as not answered', () => {
    expect(formAnswers([{ question: Q.F1B, answer: 'Four' }]).F1?.answer).toMatch(/Question 1[^\n]*no answer given[\s\S]*Question 2[^\n]*Four/);
  });
  it('a blank first answer with a real second one is still judged (not auto-FAIL)', () => {
    const a = formAnswers([{ question: Q.F1, answer: 'N/A' }, { question: Q.F1B, answer: 'Four' }]);
    expect(isBlankAnswer(a.F1?.answer)).toBe(false);
  });
});
