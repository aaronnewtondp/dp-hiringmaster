import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

// A model reply that is not a scoring result must leave the application UNSCORED (score_avg NULL, nothing written, no activity row), so the
// scoring backfill — whose filter is `score_avg IS NULL` — picks it up again. It used to become an all-zero score saved as scored. Real
// scoreCandidate and runResumeIQScoring; only the SDK, the database and the outside world are faked.

const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create: createMock }; } }));
const savedKey = vi.hoisted(() => {
  const prev = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = prev ?? 'placeholder-key-for-tests';
  return prev;
});
const query = vi.fn();
const queryOne = vi.fn();
vi.mock('../db/index.js', () => ({ query: (...a: unknown[]) => query(...a), queryOne: (...a: unknown[]) => queryOne(...a) }));
vi.mock('./driveService.js', () => ({ fetchResumeText: vi.fn(async () => null), fetchResumeTextAndLinks: vi.fn(async () => ({ text: null, links: [] })) }));

import { runResumeIQScoring } from './resumeIQTrigger.js';

afterAll(() => { if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedKey; });

const dim = { score: 7, note: 'n' };
const GOOD = { technical: dim, experience: dim, industryFit: dim, cultureFit: dim, roleAlignment: dim, trajectory: dim, leadership: dim, communication: dim, avgScore: 7, strengths: ['a', 'b', 'c'], redFlags: [], summary: 's', recommendation: 'Yes' };
const reply = (text: string) => ({ content: [{ type: 'text', text }] });

beforeEach(() => {
  createMock.mockReset();
  query.mockReset().mockResolvedValue([]);
  queryOne.mockReset().mockImplementation(async (s: string) => {
    if (/FROM applications/.test(s)) return { id: 'A1', candidate_id: 'C1', role_id: 'R1', stage: 'Applied and Screened', score_avg: null, screening_answers: [] };
    if (/FROM candidates/.test(s)) return { id: 'C1', full_name: 'Synthetic Person', resume_drive_link: null };
    if (/FROM roles/.test(s)) return { id: 'R1', title: 'Role' };
    return null;
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('runResumeIQScoring with an unusable model reply', () => {
  it.each([
    ['prose only', 'I am sorry, I cannot do that.'],
    ['cut-off JSON', JSON.stringify(GOOD).slice(0, 100)],
    ['JSON of the wrong shape', '{"ok":true}'],
  ])('%s: scored false, no UPDATE, no activity row', async (_n, text) => {
    createMock.mockResolvedValue(reply(text));
    const r = await runResumeIQScoring('A1');
    expect(r.scored).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  it('prose before the JSON is read and saved normally (score_avg 7)', async () => {
    createMock.mockResolvedValue(reply('Here is the result:\n' + JSON.stringify(GOOD)));
    const r = await runResumeIQScoring('A1');
    expect(r.scored).toBe(true);
    expect(String(query.mock.calls[0][0])).toContain('UPDATE applications');
    expect(query.mock.calls[0][1]).toContain(7);
  });
});
