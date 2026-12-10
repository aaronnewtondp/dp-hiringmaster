// Test-only fixtures: the form's real question titles and a few synthetic applicants (no real people).
export const Q = {
  F1: 'VP - B2B Sales: How many sellers have reported to you, for how many years, and did you hire them?',
  F1B: 'How many of those you managed last year hit their target? Name two sellers that you hired that did.',
  F2: 'VP - B2B Sales: What technical solutions or services have you sold or led sales of, and how was each specified and priced for a customer? Mention any water or wastewater work.',
  F3: 'VP - B2B Sales: Which industries have you personally sold to, and what was the job title of the person who signed the contract?',
  F4: 'VP - B2B Sales: What did you personally close in your last full financial year, in rupees, and which deals made up that figure? If nothing, write 0.',
  F5: 'VP - B2B Sales: Describe a territory or market you opened from zero: where, when, what existed at the start, and what it was booking about two years later.',
  F6: 'VP - B2B Sales: This role involves frequent travel across NCR, West and South. What share of your time could you spend travelling?',
} as const;

export const F1B_ANSWER = 'Six of the seven. Two I hired who did: Asha Rao and Vikram Sethi.';

export const STRONG_ANSWERS = [
  { question: Q.F1, answer: 'Seven sellers reported to me for five years across Mumbai and Pune; I hired five of them. Six of the seven met target last year.' },
  { question: Q.F2, answer: 'Membrane and RO O&M contracts, each with a site assessment, proposal and performance commitments. Several in wastewater.' },
  { question: Q.F3, answer: 'Pharma and food processing plants; contracts were signed by plant heads and the corporate engineering head.' },
  { question: Q.F4, answer: 'Closed Rs 7.2 Cr last year: the Alpha Foods O&M renewal and the Beta Pharma ZLD retrofit.' },
  { question: Q.F5, answer: 'Opened Gujarat in 2019 with no accounts; two years later it booked Rs 11 Cr a year.' },
  { question: Q.F6, answer: 'More than 50% and up to 75%' },
];

export const RESUME = 'Regional Sales Head, Aqua Services Ltd, 2018 to 2024. Led seven sellers across Mumbai and Pune. Sold scoped water treatment service contracts to pharma and food plants. Previously sales manager at Flow Tech for four years.';

export function replyFor(over: { questions?: Record<string, unknown>; notHiring?: Record<string, unknown>; redFlagSignals?: Record<string, unknown> } = {}): string {
  const questions: Record<string, unknown> = {};
  for (const k of ['F1', 'F2', 'F3', 'F4', 'F5']) questions[k] = { verdict: 'PASS', reason: 'Meets the key.' };
  const notHiring: Record<string, unknown> = {};
  for (let i = 1; i <= 8; i++) notHiring[`N${i}`] = { verdict: 'no_hit', reason: 'No sign of it.' };
  return JSON.stringify({ questions: { ...questions, ...over.questions }, notHiring: { ...notHiring, ...over.notHiring }, redFlagSignals: { ...over.redFlagSignals } });
}
