import { resolveModel } from '../config/anthropicModel.js';
import Anthropic from '@anthropic-ai/sdk';
import { Candidate, Role } from '../types/index.js';

const client = new Anthropic();

// ─── Types matching the digitalpaani-candidate-scoring skill rubric exactly ──
export interface DimensionScore {
  score: number;   // 0–10 integer
  note:  string;   // max ~8 words
}

export interface ResumeIQResult {
  technical:      DimensionScore;
  experience:     DimensionScore;
  industryFit:    DimensionScore;
  cultureFit:     DimensionScore;
  roleAlignment:  DimensionScore;
  trajectory:     DimensionScore;
  leadership:     DimensionScore;
  communication:  DimensionScore;
  avgScore:       number;   // mean of the 8 scores, 1 decimal
  strengths:      string[]; // exactly 3
  redFlags:       string[]; // empty if none
  summary:        string;   // max 2 sentences
  recommendation: 'Strong Yes' | 'Yes' | 'Maybe' | 'No';
  resumeRead:     boolean;  // false if resume text could not be fetched
}

/** A model call is bounded well inside the 60 s function limit (see the call in scoreCandidate). */
export const SCORING_REQUEST_TIMEOUT_MS = 30_000;
export const SCORING_REQUEST_RETRIES = 1;

const DIMENSION_KEYS = ['technical', 'experience', 'industryFit', 'cultureFit', 'roleAlignment', 'trajectory', 'leadership', 'communication'] as const;

/** Is this the shape the rest of the pipeline writes to the database? An object with the 8 dimensions and a finite average. */
function isScoringShape(v: unknown): v is Omit<ResumeIQResult, 'resumeRead'> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.avgScore === 'number' && Number.isFinite(o.avgScore)
    && DIMENSION_KEYS.every(k => !!o[k] && typeof o[k] === 'object' && !Array.isArray(o[k]));
}

/**
 * Reads the model's reply. Strips markdown fences, and when the reply is prose around one JSON object (a different model may add a
 * sentence before it) reads the outermost {...}. A reply that still is not a usable scoring result THROWS: it must never become an
 * all-zero "score" — that was persisted as score_avg=0, counted as scored by the backfill and never revisited. The caller
 * (runResumeIQScoring) turns the throw into {scored:false} and leaves score_avg NULL, so the application is retried.
 */
export function parseScoringReply(rawText: string): Omit<ResumeIQResult, 'resumeRead'> {
  const cleaned = rawText.replace(/```json|```/g, '').trim();
  const candidates = [cleaned];
  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(cleaned.slice(first, last + 1));
  for (const text of candidates) {
    try {
      const v = JSON.parse(text);
      if (isScoringShape(v)) return v;
    } catch { /* try the next reading */ }
  }
  throw new Error('ResumeIQ: the model reply was not a usable scoring result (not JSON, cut off, or missing dimensions); nothing was saved');
}

// ─── Main scoring function ────────────────────────────────────────────────────
// Mirrors the digitalpaani-candidate-scoring skill's Step 5 prompt exactly, so
// scores are consistent whether generated from the HMS app or the Claude skill.
export async function scoreCandidate(
  candidate: Candidate,
  role: Role,
  resumeText?: string | null,
  preferredLocation?: string | null,
  screeningAnswers?: Array<{ question: string; answer: string }> | null
): Promise<ResumeIQResult> {

  const resumeRead = !!resumeText;

  const screeningSection = screeningAnswers && screeningAnswers.length
    ? `\n\nROLE-SPECIFIC SCREENING ANSWERS:\n${screeningAnswers
        .map(qa => `Q: ${qa.question}\nA: ${qa.answer}`)
        .join('\n\n')}`
    : '';

  // Without an explicit date the model assumes "today" is near its own training
  // cutoff and flags legitimately recent resume dates as "future date" errors.
  const today = new Date().toISOString().slice(0, 10);

  const prompt = `You are a senior HR analyst for DigitalPaani, a water-tech AI company.

TODAY'S DATE: ${today}
Dates up to and including today are in the past and must not be flagged as future dates; only flag a date that is genuinely after today.

ROLE: ${role.title}

${buildRoleRequirementsSection(role)}

CANDIDATE PROFILE:
Name: ${candidate.full_name}
Current CTC: ${formatCtc(candidate)}
Expected CTC: ${candidate.expected_ctc ? `${candidate.expected_ctc} LPA` : 'Not specified'}
Notice Period: ${candidate.notice_period_days != null ? `${candidate.notice_period_days} days` : 'Not specified'}
Location: ${candidate.current_location || 'Not specified'}${preferredLocation ? ` (Preferred: ${preferredLocation})` : ''}
Current Company: ${candidate.current_company || 'Not specified'}
Current Designation: ${candidate.current_designation || 'Not specified'}
Industry: ${candidate.current_industry || 'Not specified'}
Years of Experience: ${candidate.years_of_experience != null ? candidate.years_of_experience : 'Not specified'}

RESUME CONTENT:
${resumeText || '(No resume text available — score based on profile fields only)'}${screeningSection}

Score this candidate. Return ONLY valid JSON, no markdown, no code fences:
{
  "technical": {"score": 0, "note": ""},
  "experience": {"score": 0, "note": ""},
  "industryFit": {"score": 0, "note": ""},
  "cultureFit": {"score": 0, "note": ""},
  "roleAlignment": {"score": 0, "note": ""},
  "trajectory": {"score": 0, "note": ""},
  "leadership": {"score": 0, "note": ""},
  "communication": {"score": 0, "note": ""},
  "avgScore": 0.0,
  "strengths": ["", "", ""],
  "redFlags": [],
  "summary": "",
  "recommendation": ""
}

Rules: scores 0-10 integers, avgScore = mean of 8 scores (1 decimal),
notes max 8 words, summary max 2 sentences,
recommendation = "Strong Yes"|"Yes"|"Maybe"|"No",
strengths = exactly 3 strings, redFlags = array (empty if none).`;

  const response = await client.messages.create({
    model: resolveModel(),
    // 1024 was tight enough that a verbose strengths/redFlags/summary could
    // truncate the JSON mid-response, causing a JSON.parse failure — 2048
    // gives real headroom without materially raising cost/latency.
    max_tokens: 2048,
    messages: [{ role: 'user', content: prompt }],
  }, {
    // The SDK default is 10 minutes with 2 retries, far past a 60 s function: bound the call so a stalled one fails (and is retried by the
    // caller, never persisted) instead of running on after the request has answered.
    timeout: SCORING_REQUEST_TIMEOUT_MS,
    maxRetries: SCORING_REQUEST_RETRIES,
  });

  const textBlock = response.content.find(b => b.type === 'text');
  const rawText = textBlock && 'text' in textBlock ? textBlock.text : '';

  const parsed = parseScoringReply(rawText);

  return { ...parsed, resumeRead };
}

// ─── Fetch resume text from a Google Drive link ───────────────────────────────
// Extracts the file ID from either URL format used by the Google Form:
//   https://drive.google.com/open?id=FILE_ID
//   https://drive.google.com/file/d/FILE_ID/view
export function extractDriveFileId(url: string): string | null {
  const openMatch = url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (openMatch) return openMatch[1];
  const fileMatch = url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (fileMatch) return fileMatch[1];
  return null;
}

// ─── Helper: role requirements section of the prompt ─────────────────────────
// Prefers the rich structured content generated for the role's JD PDFs
// (jdContent.ts's JdContent, persisted as roles.generated_jd_content) over the
// short must_have_skills/nice_to_have_skills/kpi_expectations DB fields — but
// only once a role has actually been through the Approved+JD-generation flow.
// Falls back to the original three-field format unchanged for any role
// without generated content, so scoring behavior for those roles is identical
// to before this change.
interface GeneratedJdContentForScoring {
  aboutRoleParagraph?: string;
  keyResponsibilities?: string[];
  mustHaves?: string[];
  goodToHaves?: string[];
  goodToHaveLabel?: string;
  tags?: Array<{ text: string }>;
}

export function bulletList(items?: string[]): string {
  return items && items.length ? items.map(i => `- ${i}`).join('\n') : 'Not specified';
}

export function buildRoleRequirementsSection(role: Role): string {
  const content = role.generated_jd_content as GeneratedJdContentForScoring | null | undefined;

  if (!content) {
    return `JOB REQUIREMENTS (Must Have):
${role.must_have_skills || 'Not specified'}

NICE TO HAVE:
${role.nice_to_have_skills || 'Not specified'}

KEY RESPONSIBILITIES:
${role.kpi_expectations || 'Not specified'}`;
  }

  const tags = content.tags && content.tags.length ? content.tags.map(t => t.text).join(', ') : 'Not specified';

  return `ABOUT THE ROLE:
${content.aboutRoleParagraph || 'Not specified'}

KEY RESPONSIBILITIES:
${bulletList(content.keyResponsibilities)}

MUST HAVES:
${bulletList(content.mustHaves)}

${(content.goodToHaveLabel || 'GOOD TO HAVE').toUpperCase()}:
${bulletList(content.goodToHaves)}

SKILL/TECH TAGS: ${tags}`;
}

// ─── Helper: format current CTC breakdown for the prompt ─────────────────────
function formatCtc(candidate: Candidate): string {
  const parts: string[] = [];
  if (candidate.current_ctc_fixed != null) parts.push(`${candidate.current_ctc_fixed} Fixed`);
  if (candidate.current_ctc_variable != null) parts.push(`${candidate.current_ctc_variable} Variable`);
  if (candidate.current_esops != null) parts.push(`${candidate.current_esops} ESOPs`);
  return parts.length ? `${parts.join(' + ')} LPA` : 'Not specified';
}

// ─── Priority bucket derived from avgScore (for dashboard filtering/sorting) ──
export function priorityBucketFromScore(avgScore: number): 'Strong Fit' | 'Review' | 'Low Priority' | 'Reject' {
  if (avgScore >= 8) return 'Strong Fit';
  if (avgScore >= 6) return 'Review';
  if (avgScore >= 4) return 'Low Priority';
  return 'Reject';
}
