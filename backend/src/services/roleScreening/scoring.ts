// LIGHT and pure: verdicts -> adjustment, caps and the final score. No database, no model. All numbers come from B2B_SCORING.
import { B2B_SCORING, NOT_HIRING_MAPPING, GATING_KEYS } from './b2bSalesLeader.js';
import type { CapResult, HrScreenResult, NotHiringId, NotHiringVerdict, QuestionKey, Verdict } from './types.js';

export const round1 = (n: number): number => Math.round(n * 10) / 10;

export interface ScoringInput {
  /** Verdict per form question that exists on the application. A question that is absent is simply not in the map. */
  questions: Partial<Record<QuestionKey, Verdict>>;
  notHiring: Partial<Record<NotHiringId, NotHiringVerdict>>;
  base: number;
}

export interface ScoringOutput {
  /** Penalty counted per question after de-duplication (positive numbers). */
  questionPenalty: Partial<Record<QuestionKey, number>>;
  notHiringPenalty: Partial<Record<NotHiringId, number>>;
  /** Which item carries the shared fact when the other one's penalty was dropped. */
  questionCountedUnder: Partial<Record<QuestionKey, NotHiringId>>;
  notHiringCountedUnder: Partial<Record<NotHiringId, QuestionKey>>;
  /** Sum of counted penalties, negative, after the floor. */
  adjustment: number;
  caps: CapResult[];
  final: number;
  capLowered: boolean;
}

/** The raw (before de-duplication) penalty for a question's verdict. */
export function rawQuestionPenalty(key: QuestionKey, verdict: Verdict): number {
  if (key === 'F6') return verdict === 'FAIL' ? B2B_SCORING.travelFail : verdict === 'FLAG' ? B2B_SCORING.travelFlag : 0;
  return B2B_SCORING.question[verdict];
}

export function scoreScreening(input: ScoringInput): ScoringOutput {
  const qPen: Partial<Record<QuestionKey, number>> = {};
  for (const [k, v] of Object.entries(input.questions) as Array<[QuestionKey, Verdict]>) qPen[k] = rawQuestionPenalty(k, v);
  const nPen: Partial<Record<NotHiringId, number>> = {};
  for (const [id, v] of Object.entries(input.notHiring) as Array<[NotHiringId, NotHiringVerdict]>) nPen[id] = v === 'hit' ? B2B_SCORING.notHiringHit : 0;

  // De-duplication, in item order (N1..N8). For each hit: the group is the hit plus the not-yet-suppressed penalised questions it maps to;
  // only the largest member counts (a question wins a tie), the rest are suppressed and say where their fact is counted.
  const questionCountedUnder: Partial<Record<QuestionKey, NotHiringId>> = {};
  const notHiringCountedUnder: Partial<Record<NotHiringId, QuestionKey>> = {};
  const ids = Object.keys(NOT_HIRING_MAPPING) as NotHiringId[];
  for (const id of ids) {
    if ((nPen[id] ?? 0) <= 0 || notHiringCountedUnder[id]) continue;
    const mapped = NOT_HIRING_MAPPING[id].filter(q => (qPen[q] ?? 0) > 0 && !questionCountedUnder[q]);
    if (!mapped.length) continue;
    const best = mapped.reduce((a, b) => ((qPen[b] ?? 0) > (qPen[a] ?? 0) ? b : a));
    if ((qPen[best] ?? 0) >= (nPen[id] ?? 0)) {
      // the question carries the fact: the hit is not counted again. The OTHER mapped questions stay counted: a hit such as N1 ("no industry OR nothing
      // technical") is one fact paid for once, by its best question; a second question that failed on its own (F2 nothing technical AND F3 buildings only)
      // is a separate fact and costs its own points.
      notHiringCountedUnder[id] = best;
    } else {
      // the hit is the larger: the mapped questions are the same fact counted smaller, so they are dropped
      for (const q of mapped) questionCountedUnder[q] = id;
    }
  }
  const questionPenalty: Partial<Record<QuestionKey, number>> = {};
  for (const [k, p] of Object.entries(qPen) as Array<[QuestionKey, number]>) questionPenalty[k] = questionCountedUnder[k] ? 0 : p;
  const notHiringPenalty: Partial<Record<NotHiringId, number>> = {};
  for (const [id, p] of Object.entries(nPen) as Array<[NotHiringId, number]>) notHiringPenalty[id] = notHiringCountedUnder[id] ? 0 : p;

  const sum = Object.values(questionPenalty).reduce((a, b) => a + (b ?? 0), 0) + Object.values(notHiringPenalty).reduce((a, b) => a + (b ?? 0), 0);
  const adjustment = Math.max(B2B_SCORING.floor, Math.round(-sum * 100) / 100) + 0;   // + 0: no negative zero

  // Caps depend on the VERDICTS, never on which duplicate was dropped.
  const caps: CapResult[] = [];
  const gatingVerdicts = GATING_KEYS.map(k => input.questions[k]).filter((v): v is Verdict => !!v);
  if (gatingVerdicts.includes('FAIL') || input.questions.F6 === 'FAIL') caps.push({ id: 'gating_fail', max: B2B_SCORING.caps.failOrCoreHit, reason: 'A screening answer is a Fail' });
  const core = B2B_SCORING.coreNotHiring.filter(id => input.notHiring[id] === 'hit');
  if (core.length) caps.push({ id: 'core_not_hiring', max: B2B_SCORING.caps.failOrCoreHit, reason: `Confirmed not-hiring match (${core.join(', ')})` });
  if (gatingVerdicts.filter(v => v === 'FLAG').length >= B2B_SCORING.twoFlagsThreshold) {
    caps.push({ id: 'two_flags', max: B2B_SCORING.caps.twoFlags, reason: 'Two or more screening answers are Flags' });
  }
  const uncapped = Math.max(0, round1(input.base + adjustment));
  const capMax = caps.length ? Math.min(...caps.map(c => c.max)) : Infinity;
  const final = round1(Math.min(uncapped, capMax));
  return {
    questionPenalty, notHiringPenalty, questionCountedUnder, notHiringCountedUnder,
    adjustment, caps, final, capLowered: final < uncapped,
  };
}

/** Derived "HR screen result": the guide's rule "pass to Mansi if nothing is a Fail and questions 1-6 and 8 are Pass". */
export function hrScreenResult(questions: Partial<Record<QuestionKey, Verdict>>): HrScreenResult {
  const v = GATING_KEYS.map(k => questions[k]);
  if (v.includes('FAIL') || questions.F6 === 'FAIL') return 'fail';
  if (v.includes('FLAG')) return 'review';
  if (v.some(x => x === undefined)) return 'incomplete';
  return 'pass_to_mansi';
}

/**
 * Applies a stored, completed role screening to a freshly computed average (the portfolio review recomputes score_avg from its own inputs
 * and must not wipe the screening's adjustment). Same arithmetic as scoreScreening's final, from the stored adjustment and cap list.
 */
export function applyStoredScreening(avg: number, stored: unknown): number {
  const s = stored as { status?: unknown; adjustment?: unknown; caps?: unknown } | null | undefined;
  if (!s || s.status !== 'completed' || typeof s.adjustment !== 'number' || !Number.isFinite(s.adjustment)) return avg;
  const caps = Array.isArray(s.caps) ? s.caps.map(c => (c as { max?: unknown }).max).filter((m): m is number => typeof m === 'number' && Number.isFinite(m)) : [];
  const uncapped = Math.max(0, round1(avg + s.adjustment));
  return round1(Math.min(uncapped, caps.length ? Math.min(...caps) : Infinity));
}
