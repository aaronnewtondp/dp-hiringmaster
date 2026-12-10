// LIGHT: types only. The shape stored in applications.role_screening (JSONB). Versioned: bump RESULT_VERSION when a field's meaning changes.
export const RESULT_VERSION = 1;

export type ScreeningProfileId = 'b2b_sales_leader';
export type Verdict = 'PASS' | 'FLAG' | 'FAIL';
export type NotHiringVerdict = 'hit' | 'no_hit' | 'unclear';
export type QuestionKey = 'F1' | 'F2' | 'F3' | 'F4' | 'F5' | 'F6';
export type NotHiringId = 'N1' | 'N2' | 'N3' | 'N4' | 'N5' | 'N6' | 'N7' | 'N8';
/** pass_to_mansi: no FAIL and F1-F5 all PASS. review: no FAIL, some FLAG. fail: any FAIL. incomplete: no FAIL/FLAG but a gating answer is missing. */
export type HrScreenResult = 'pass_to_mansi' | 'review' | 'fail' | 'incomplete';
export type ScreeningStatus = 'completed' | 'failed' | 'pending' | 'needs_review';

export interface QuestionResult {
  key: QuestionKey;
  /** The exact question title as stored in applications.screening_answers (the page matches on it). The answer is NOT copied here. */
  question: string;
  /** The HR-screen question numbers (guide) this form question stands for. */
  hrQuestions: number[];
  gating: boolean;
  verdict: Verdict;
  reason: string;
  /** Points deducted for this verdict (0 when it passed, or when it was counted under a not-hiring item instead). */
  penalty: number;
  /** Set when this question's own penalty was dropped because the same fact is already counted under this not-hiring item. */
  countedUnder?: NotHiringId;
  /** True when code (not the model) decided it: a blank answer, or the travel radio. */
  byCode?: boolean;
}

export interface NotHiringResult {
  id: NotHiringId;
  label: string;
  verdict: NotHiringVerdict;
  /** A verbatim quote from the resume or the answers, verified in code. Only present on a hit. */
  evidence?: string;
  reason?: string;
  penalty: number;
  /** Set when this hit's own penalty was dropped because a question (or another item) already carries the same fact. */
  countedUnder?: QuestionKey;
}

export interface CapResult { id: 'gating_fail' | 'core_not_hiring' | 'two_flags'; max: number; reason: string }

export interface RoleScreeningResult {
  version: number;
  profile: ScreeningProfileId;
  status: ScreeningStatus;
  model: string | null;
  computedAt: string;
  /** ResumeIQ average before the screening (0-10). null when no verdict was applied. */
  base: number | null;
  /** Total deduction after the floor (<= 0). */
  adjustment: number;
  /** The score written to applications.score_avg after the adjustment and the caps. */
  final: number | null;
  /** Caps that APPLY to this candidate (whether or not they lowered the number). */
  caps: CapResult[];
  /** True when a cap really lowered the final score below base + adjustment. */
  capLowered: boolean;
  questions: QuestionResult[];
  notHiring: NotHiringResult[];
  /** The guide's HR pre-call red flags (plain sentences). */
  redFlags: string[];
  hrScreenResult: HrScreenResult;
  /** Gating questions with no answer on the application at all (a manually added candidate). */
  missingQuestions: QuestionKey[];
  resumeRead: boolean;
  message?: string;
  /** A re-run that could not complete while an earlier result stands: why. */
  lastError?: { message: string; at: string };
  /** Decisions waiting for the owner, shown nowhere to candidates. */
  openQuestions?: string[];
}
