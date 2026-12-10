// LIGHT and pure: from the stored application inputs and the (already re-checked) model output to the RoleScreeningResult that is stored.
import { NOT_HIRING, OPEN_QUESTIONS, QUESTIONS, RED_FLAGS, TWO_RED_FLAGS_TEXT, B2B_SCORING, GATING_KEYS, PROFILE_ID, matchFormQuestion, F1_PART2_MATCH } from './b2bSalesLeader.js';
import { hrScreenResult as deriveHrScreenResult, scoreScreening } from './scoring.js';
import { RESULT_VERSION, type NotHiringResult, type QuestionKey, type QuestionResult, type RoleScreeningResult, type Verdict } from './types.js';
import type { AnalysisOutput } from './analyze.js';

export interface FormAnswer { key: QuestionKey; question: string; answer: string }

/** First matching stored answer per question key (a repeated form title keeps the first). Tolerates null, non-arrays and junk entries. */
export function formAnswers(screeningAnswers: unknown): Partial<Record<QuestionKey, FormAnswer>> {
  const out: Partial<Record<QuestionKey, FormAnswer>> = {};
  if (!Array.isArray(screeningAnswers)) return out;
  let f1a: { question: string; answer: string } | undefined;
  let f1b: { question: string; answer: string } | undefined;
  for (const qa of screeningAnswers) {
    if (!qa || typeof qa !== 'object') continue;
    const { question, answer } = qa as { question?: unknown; answer?: unknown };
    if (typeof question !== 'string' || typeof answer !== 'string') continue;
    const key = matchFormQuestion(question);
    if (key === 'F1') {
      const part2 = F1_PART2_MATCH.test(question);
      if (part2 ? !f1b : !f1a) { if (part2) f1b = { question, answer }; else f1a = { question, answer }; }
    } else if (key && !out[key]) out[key] = { key, question, answer };
  }
  const f1 = combineF1(f1a, f1b);
  if (f1) out.F1 = f1;
  return out;
}

/**
 * F1 rests on TWO form questions (HR Q1+Q2): sellers/years/hiring, and how many hit target with two names. The model sees both, each labelled, and
 * judges F1 as the worse of the two. A missing or blank second answer alone (an older application) costs nothing; a blank first answer is the
 * key's "can't say" only when nothing else was answered.
 */
function combineF1(a: { question: string; answer: string } | undefined, b: { question: string; answer: string } | undefined): FormAnswer | null {
  if (!a && !b) return null;
  const aOk = !!a && !isBlankAnswer(a.answer);
  const bOk = !!b && !isBlankAnswer(b.answer);
  if (!aOk && !bOk) return a ? { key: 'F1', question: a.question, answer: a.answer } : null;   // only a blank second answer: no F1 row at all
  if (aOk && !bOk) return { key: 'F1', question: a!.question, answer: a!.answer };           // the original single-answer shape
  const lines = [
    `Question 1 (sellers managed, years, did you hire them): ${aOk ? a!.answer : '(no answer given)'}`,
    `Question 2 (how many of those hit their target last year, and two hired sellers who did): ${b!.answer}`,
  ];
  return { key: 'F1', question: (a ?? b)!.question, answer: lines.join('\n') };
}

const BLANK_LIKE = /^(?:n\/?a|na|n\.a\.?|none|nil|nothing|not applicable|not available|no|-+|\.+|_+|can'?t say|cannot say|cant say|unknown|will share (?:later|on request)|under nda|confidential)$/i;
/** Blank, or an "N/A"-like non-answer. A bare "0" is NOT blank: it is the real answer to F4 ("If nothing, write 0"). */
export function isBlankAnswer(answer: string | null | undefined): boolean {
  // trailing/leading punctuation does not make a non-answer an answer ("N/A.", "None!")
  const t = String(answer ?? '').replace(/[​-‏⁠﻿]/g, '').trim().replace(/^[\s.!,;:]+|[\s.!,;:]+$/g, '');
  return t === '' || BLANK_LIKE.test(t) || /^n\.a$/i.test(t);
}

/**
 * F4 ("What did you personally close ... If nothing, write 0"): a zero is the REAL answer the key calls a Fail ("closes nothing personally"), so code
 * decides it - "0", "Rs 0", "0 Cr", "zero", and "nil / none / nothing / no" - instead of leaving a Fail (a 2-point deduction and a 4.0 cap) to the model.
 */
export function isNilCloseAnswer(answer: string | null | undefined): boolean {
  const t = String(answer ?? '').replace(/[​-‏⁠﻿]/g, '').trim().replace(/[\s.!,;:]+$/g, '').toLowerCase();
  return /^(?:(?:rs\.?|inr|₹)\s*)?0+(?:[.,]0+)?\s*(?:cr(?:ores?)?|lakhs?|lacs?|l|k|m|mn|million)?(?:\s*(?:rs\.?|inr|rupees))?$/.test(t)
    || /^(?:zero|nil|none|nothing|no|not any|nothing personally|none personally)$/.test(t);
}

/** The travel radio is decided in code, never by the model: Up to 25% -> FAIL (owner decision 2026-12-10; the role is heavy travel), anything else PASS. Not part of the FLAG gate. */
export function travelVerdict(answer: string): { verdict: Verdict; reason: string } {
  const t = answer.toLowerCase();
  if (/up to 25\s*(?:%|per\s?cent|percent)/.test(t)) return { verdict: 'FAIL', reason: "Won't travel enough: could spend up to 25% of the time travelling, the role is heavy travel across NCR, West, South" };
  if (/more than 75|more than 50|more than 25/.test(t)) return { verdict: 'PASS', reason: 'Can travel more than 25% of the time' };
  if (/depends|discuss/.test(t)) return { verdict: 'PASS', reason: 'Wants to discuss travel: raise it on the HR call' };
  return { verdict: 'PASS', reason: 'Free-text answer, not a standard option: read it by hand' };
}

/** What code decides without the model for a gating question: a blank answer. F1 blank is "can't say" (a Fail in the key); the others are a Flag. */
export function blankVerdict(key: QuestionKey): { verdict: Verdict; reason: string } {
  return key === 'F1'
    ? { verdict: 'FAIL', reason: 'No answer: the key treats "can\'t say" as a Fail' }
    : { verdict: 'FLAG', reason: 'No answer given' };
}

export interface BuildInput {
  base: number;
  answers: Partial<Record<QuestionKey, FormAnswer>>;
  /** null when the model was not needed (every answer blank) ; otherwise its re-checked output. */
  analysis: AnalysisOutput | null;
  model: string | null;
  resumeRead: boolean;
  now: Date;
}

export function buildResult(i: BuildInput): RoleScreeningResult {
  const verdicts: Partial<Record<QuestionKey, Verdict>> = {};
  const rows: Array<Omit<QuestionResult, 'penalty'>> = [];
  for (const q of QUESTIONS) {
    const a = i.answers[q.key];
    if (!a) continue;
    let v: { verdict: Verdict; reason: string; byCode?: boolean };
    if (q.key === 'F6') {
      if (isBlankAnswer(a.answer)) continue;   // an empty optional radio is no verdict, not a PASS
      v = { ...travelVerdict(a.answer), byCode: true };
    } else if (q.key === 'F4' && isNilCloseAnswer(a.answer)) v = { verdict: 'FAIL', reason: 'Closed nothing personally last year: the key\'s Fail', byCode: true };
    else if (isBlankAnswer(a.answer)) v = { ...blankVerdict(q.key), byCode: true };
    else {
      const m = i.analysis?.questions[q.key];
      if (!m) throw new Error(`no model verdict for ${q.key}`);
      v = { verdict: m.verdict, reason: m.reason };
    }
    verdicts[q.key] = v.verdict;
    rows.push({ key: q.key, question: a.question, hrQuestions: q.hrQuestions, gating: q.gating, verdict: v.verdict, reason: v.reason, ...(v.byCode ? { byCode: true } : {}) });
  }

  const nhVerdicts = Object.fromEntries(NOT_HIRING.map(n => [n.id, i.analysis?.notHiring[n.id]?.verdict ?? 'unclear'])) as Record<string, 'hit' | 'no_hit' | 'unclear'>;
  const s = scoreScreening({ questions: verdicts, notHiring: nhVerdicts, base: i.base });

  const questions: QuestionResult[] = rows.map(r => ({
    ...r, penalty: s.questionPenalty[r.key] ?? 0, ...(s.questionCountedUnder[r.key] ? { countedUnder: s.questionCountedUnder[r.key] } : {}),
  }));
  const notHiring: NotHiringResult[] = NOT_HIRING.map(n => {
    const m = i.analysis?.notHiring[n.id];
    const verdict = nhVerdicts[n.id];
    return {
      id: n.id, label: n.label, verdict,
      ...(verdict === 'hit' && m?.evidence ? { evidence: m.evidence } : {}),
      ...(m?.reason ? { reason: m.reason } : {}),
      penalty: s.notHiringPenalty[n.id] ?? 0,
      ...(s.notHiringCountedUnder[n.id] ? { countedUnder: s.notHiringCountedUnder[n.id] } : {}),
    };
  });

  // Pre-call red flags: the model's verified signals, plus N8 (the same fact as "three or more moves"); no deduction of their own.
  const redFlags: string[] = [];
  for (const f of RED_FLAGS) {
    if (i.analysis?.redFlagSignals[f.id]?.yes || (f.id === 'threeMovesInFiveYears' && nhVerdicts.N8 === 'hit')) redFlags.push(f.text);
  }
  if (redFlags.length >= B2B_SCORING.redFlagsToMansi) redFlags.push(TWO_RED_FLAGS_TEXT);

  return {
    version: RESULT_VERSION, profile: PROFILE_ID, status: 'completed', model: i.model, computedAt: i.now.toISOString(),
    base: i.base, adjustment: s.adjustment, final: s.final, caps: s.caps, capLowered: s.capLowered,
    questions, notHiring, redFlags,
    hrScreenResult: deriveHrScreenResult(verdicts),
    missingQuestions: GATING_KEYS.filter(k => !i.answers[k]),
    resumeRead: i.resumeRead,
    ...(i.analysis?.notes.length ? { message: i.analysis.notes.join('; ') } : {}),
    openQuestions: [...OPEN_QUESTIONS],
  };
}

/** Does this stored answer set have anything for the model to judge (a non-blank F1-F5 answer)? */
export function modelQuestions(answers: Partial<Record<QuestionKey, FormAnswer>>): FormAnswer[] {
  return GATING_KEYS.map(k => answers[k]).filter((a): a is FormAnswer => !!a && !isBlankAnswer(a.answer) && !(a.key === 'F4' && isNilCloseAnswer(a.answer)));
}
