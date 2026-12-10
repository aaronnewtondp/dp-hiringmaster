import type { Application, RoleScreeningResult } from '../types/index.ts';

export const F_QUESTIONS = {
  F1: 'VP - B2B Sales: How many sellers have reported to you, for how many years, and did you hire them?',
  F1B: 'How many of those you managed last year hit their target? Name two sellers that you hired that did.',
  F2: 'VP - B2B Sales: What technical solutions or services have you sold or led sales of, and how was each specified and priced for a customer? Mention any water or wastewater work.',
  F3: 'VP - B2B Sales: Which industries have you personally sold to, and what was the job title of the person who signed the contract?',
  F4: 'VP - B2B Sales: What did you personally close in your last full financial year, in rupees, and which deals made up that figure? If nothing, write 0.',
  F5: 'VP - B2B Sales: Describe a territory or market you opened from zero: where, when, what existed at the start, and what it was booking about two years later.',
  F6: 'VP - B2B Sales: This role involves frequent travel across NCR, West and South. What share of your time could you spend travelling?',
} as const;

export const screeningAnswers = () => [
  ...Object.values(F_QUESTIONS).map(question => ({ question, answer: `answer to ${question.slice(14, 40)}` })),
  { question: 'Mention any relevant qualifications, skills, experience to support your application', answer: 'MBA' },
];

export const roleScreening = (over: Partial<RoleScreeningResult> = {}): RoleScreeningResult => ({
  version: 1, profile: 'b2b_sales_leader', status: 'completed', model: 'claude-sonnet-4-6', computedAt: '2026-12-09T10:00:00Z',
  base: 7.4, adjustment: -2.5, final: 4, caps: [{ id: 'gating_fail', max: 4, reason: 'A Fail on a gating question caps the score at 4.' }], capLowered: true,
  questions: [
    { key: 'F1', question: F_QUESTIONS.F1, hrQuestions: [1, 2], gating: true, verdict: 'PASS', reason: 'Led 5 sellers for 4 years and hired them.', penalty: 0 },
    { key: 'F2', question: F_QUESTIONS.F2, hrQuestions: [3, 5], gating: true, verdict: 'FLAG', reason: 'Mostly products.', penalty: 0.5 },
    { key: 'F3', question: F_QUESTIONS.F3, hrQuestions: [4], gating: true, verdict: 'FAIL', reason: 'Buildings only.', penalty: 2, countedUnder: undefined },
    { key: 'F4', question: F_QUESTIONS.F4, hrQuestions: [6], gating: true, verdict: 'PASS', reason: 'Named deals.', penalty: 0 },
    { key: 'F5', question: F_QUESTIONS.F5, hrQuestions: [8], gating: true, verdict: 'PASS', reason: 'Opened Pune in 2021.', penalty: 0 },
    { key: 'F6', question: F_QUESTIONS.F6, hrQuestions: [11], gating: false, verdict: 'PASS', reason: 'Willing to travel heavily.', penalty: 0, byCode: true },
  ],
  notHiring: [
    { id: 'N1', label: "Hasn't sold to industry", verdict: 'hit', evidence: 'sold only to residential buildings', penalty: 0, countedUnder: 'F3' },
    { id: 'N3', label: 'Sold mainly ready-made products', verdict: 'unclear', penalty: 0 },
    { id: 'N8', label: 'Three or more moves in five years', verdict: 'no_hit', penalty: 0 },
  ],
  redFlags: ['Leadership role under 18 months'], hrScreenResult: 'fail', missingQuestions: [], resumeRead: true,
  ...over,
});

export const b2bApp = (over: Partial<Application> = {}): Application => ({
  id: 'A0100', score_avg: 4, score_technical: 6, score_experience: 7, score_industry_fit: 6, score_culture_fit: 7,
  score_role_alignment: 7, score_trajectory: 7, score_leadership: 7, score_communication: 7, score_recommendation: 'Maybe',
  role_screening_profile: 'b2b_sales_leader', role_screening: roleScreening(), screening_answers: screeningAnswers(),
  ...over,
} as unknown as Application);
