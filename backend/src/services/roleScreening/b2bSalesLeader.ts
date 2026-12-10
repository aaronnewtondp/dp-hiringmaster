// LIGHT and pure. The 'b2b_sales_leader' screening profile (R0023 VP - B2B Sales): the answer key for the application form's screening
// questions and the "Who we're not hiring" list, both taken from the hiring guide's VP - B2B Sales section ("HR screen (for HR)" table and
// "Who we're not hiring"). Every number that moves a score lives in B2B_SCORING below, in ONE place, so the owner can tune it.
import type { NotHiringId, QuestionKey } from './types.js';

export const PROFILE_ID = 'b2b_sales_leader' as const;

/**
 * THE PRODUCT DECISIONS (owner: Aaron, 2026-12). Base = the ResumeIQ average (0-10) of the stored dimension scores; the screening produces an
 * adjustment on it. Idempotent: always recomputed from the stored base, never from the previous average.
 */
export const B2B_SCORING = {
  /** Deducted per gating question F1-F5 (HR questions 1-6 and 8) by verdict. */
  question: { PASS: 0, FLAG: 0.5, FAIL: 2.0 },
  /** F6 (travel; HR question 11) is outside the FLAG gate: a FLAG costs this. */
  travelFlag: 0.25,
  /** F6 FAIL ("Up to 25%": won't travel enough; owner decision 2026-12-10), counted like any FAIL. */
  travelFail: 2.0,
  /** Deducted per not-hiring item with a verified hit. `unclear` and `no_hit` cost nothing (benefit of the doubt, listed as "not verified"). */
  notHiringHit: 1.5,
  /** The total adjustment never goes below this. */
  floor: -6.0,
  caps: {
    /** Any FAIL on F1-F5, or a confirmed hit on a core not-hiring item: the final score cannot exceed this. */
    failOrCoreHit: 4.0,
    /** Two or more FLAGs on F1-F5: the final score cannot exceed this. */
    twoFlags: 6.5,
  },
  twoFlagsThreshold: 2,
  /** The guide: two or more pre-call red flags go to Mansi BEFORE the call. */
  redFlagsToMansi: 2,
  /** N1 (never sold to industry / scoped technical solutions) and N2 (never managed 3 sellers for 3+ years) are the two the guide treats as disqualifying. */
  coreNotHiring: ['N1', 'N2'] as readonly NotHiringId[],
} as const;

export interface QuestionDef {
  key: QuestionKey;
  /** Matches the question title stored on the application (the form's wording; the "VP - B2B Sales:" prefix may drift, the rest may not). */
  match: RegExp;
  /** HR screen question numbers from the guide. */
  hrQuestions: number[];
  /** In the gate "pass to Mansi if nothing is a Fail and questions 1-6 and 8 are Pass". F6 (travel) is not. */
  gating: boolean;
  short: string;
  /** The guide's key for this question, as shown to HR (tooltip). */
  answerKey: { pass: string; flag: string; fail: string };
}

export const QUESTIONS: readonly QuestionDef[] = [
  {
    key: 'F1', hrQuestions: [1, 2], gating: true,
    match: /how many sellers have reported to you|how many of those you managed last year hit their target/i,
    short: 'Team: sellers managed, years, hiring, and how many hit target',
    answerKey: {
      pass: 'Q1 (sellers, years, hiring): 3 or more sellers, for 3 years or more, hired some. Q2 (how many hit target last year): a number AND two names of sellers they hired who did.',
      flag: 'Q1: fewer sellers or fewer years, or did not hire them. Q2: a number but no names.',
      fail: 'Q1: never managed sellers. Q2: cannot say how many hit target. F1 is the worse of its two answers.',
    },
  },
  {
    key: 'F2', hrQuestions: [3, 5], gating: true,
    match: /what technical solutions or services have you sold/i,
    short: 'What was sold, and how it was specified and priced',
    answerKey: {
      pass: 'Technical services or solutions, designed for each customer (site assessment, proposal, performance commitments). Water or wastewater is a plus: note it.',
      flag: 'Products only, or a mix of designed solutions and a product list.',
      fail: 'Nothing technical, or only from a product list or rate contract.',
    },
  },
  {
    key: 'F3', hrQuestions: [4], gating: true,
    match: /which industries have you personally sold to/i,
    short: 'Industries sold to, and the title of the signer',
    answerKey: {
      pass: 'Named industries; a plant head or corporate signer.',
      flag: 'Only a purchase officer signed.',
      fail: 'Buildings only, no industry.',
    },
  },
  {
    key: 'F4', hrQuestions: [6], gating: true,
    match: /what did you personally close in your last full financial year/i,
    short: 'Personally closed last financial year, in rupees, and which deals',
    answerKey: {
      pass: 'A figure and named deals.',
      flag: 'A figure only, no deals.',
      fail: 'Closes nothing personally (a 0 answer).',
    },
  },
  {
    key: 'F5', hrQuestions: [8], gating: true,
    match: /territory or market you opened from zero/i,
    short: 'A territory or market opened from zero',
    answerKey: {
      pass: 'A specific place, dates and numbers.',
      flag: 'Vague, or inherited.',
      fail: 'Never built one.',
    },
  },
  {
    key: 'F6', hrQuestions: [11], gating: false,
    match: /share of your time could you spend travelling/i,
    short: 'Travel share (NCR, West and South)',
    answerKey: {
      pass: 'More than 25% of the time, or "It depends; I would like to discuss" (raise it on the HR call).',
      flag: 'Not used for this question.',
      fail: 'Up to 25% of the time: won\'t travel enough, the role is heavy travel across NCR, West, South. Counts like any Fail (pass to Mansi only if nothing is a Fail).',
    },
  },
];

/** The second form question behind F1 (HR Q2; its stored title has no "VP - B2B Sales:" prefix). */
export const F1_PART2_MATCH = /how many of those you managed last year hit their target/i;

export const GATING_KEYS: readonly QuestionKey[] = QUESTIONS.filter(q => q.gating).map(q => q.key);

export function questionDef(key: QuestionKey): QuestionDef {
  const d = QUESTIONS.find(q => q.key === key);
  if (!d) throw new Error(`unknown question key ${key}`);
  return d;
}

/** Which key (F1-F6) a stored question title is, or null for any other question (qualifications, CTC, ...). */
export function matchFormQuestion(question: string | null | undefined): QuestionKey | null {
  if (typeof question !== 'string') return null;
  for (const q of QUESTIONS) if (q.match.test(question)) return q.key;
  return null;
}

/** The guide's "Who we're not hiring" bullets, exact wording. */
export const NOT_HIRING: ReadonlyArray<{ id: NotHiringId; label: string }> = [
  { id: 'N1', label: 'Hasn\'t sold to industry, or hasn\'t sold scoped, technical solutions or services' },
  { id: 'N2', label: 'Hasn\'t managed at least 3 sellers for 3 or more years, with hiring decisions' },
  { id: 'N3', label: 'Sold mainly ready-made products, chemicals by the kilo, or equipment through dealers' },
  { id: 'N4', label: 'Results came only from tenders or an inherited distributor channel' },
  { id: 'N5', label: 'Has only run established territories they inherited' },
  { id: 'N6', label: 'Needs a big team, a big brand and inbound leads to perform' },
  { id: 'N7', label: 'Stopped selling as a manager, or a star seller who never made others hit target' },
  { id: 'N8', label: 'Three or more moves in five years at this level' },
];

/*
 * OPEN QUESTION FOR THE OWNER (do not "fix" in code): the guide's 9th bullet under "Who we're not hiring" reads
 * "People who have built from small to larger - they're up for the startup challenge". That is a POSITIVE signal and contradicts the list
 * it sits in (and the must-have "Has built from scratch"). It is deliberately NOT a rule here: no deduction, no prompt line. Aaron has not
 * decided whether it is a typo for "People who have only worked at large brands" (which N6 and the red flag "only large-brand roles with
 * inherited territories" already cover) or something else.
 */
export const OPEN_QUESTIONS: readonly string[] = [
  'The guide\'s 9th "not hiring" bullet ("People who have built from small to larger - they\'re up for the startup challenge") reads as a positive and was not used for negative marking.',
];

/**
 * No double counting. The same fact can surface twice: as a weak answer to a form question AND as a not-hiring hit (a candidate who never
 * sold to industry fails F3 and hits N1). Each not-hiring item lists the form questions that rest on the same HR criterion; when both carry a
 * penalty only the LARGER is counted (the question wins a tie). N4, N6 and N8 have no form question: they are judged from the resume only.
 */
export const NOT_HIRING_MAPPING: Readonly<Record<NotHiringId, readonly QuestionKey[]>> = {
  N1: ['F3', 'F2'],   // no industry (HR 4) or nothing technical / scoped (HR 3, 5)
  N2: ['F1'],         // never managed 3 sellers for 3 years with hiring (HR 1)
  N3: ['F2'],         // products, chemicals, dealers (HR 3 products only, HR 5 product list)
  N4: [],
  N5: ['F5'],         // inherited territories only (HR 8: "Flag: vague, or inherited")
  N6: [],
  N7: ['F4'],         // stopped selling (HR 6: "closes nothing personally")
  N8: [],
};

/** The guide's HR pre-call red flags, "marked in HMS"; no deduction of their own (N8 already carries the moves one). */
export const RED_FLAGS = [
  { id: 'threeMovesInFiveYears', text: 'Three or more moves in five years' },
  { id: 'leadershipUnder18Months', text: 'A leadership role under 18 months without a clear reason' },
  { id: 'teamSizeMismatch', text: 'A team size that does not fit the title' },
  { id: 'onlyLargeBrandInherited', text: 'Only large-brand roles with inherited territories' },
] as const;
export type RedFlagId = typeof RED_FLAGS[number]['id'];

export const TWO_RED_FLAGS_TEXT = 'Two or more pre-call red flags: send to Mansi before the HR call';
