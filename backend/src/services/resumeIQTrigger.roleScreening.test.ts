import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

// runResumeIQScoring and the role-specific screening hook (roles.screening_profile). The base 8-dimension score is saved first, the screening is
// awaited AFTER it and never undoes it; a role without a profile pays nothing (no call, no extra query). Everything outside the function is mocked.
const query = vi.fn();
const queryOne = vi.fn();
vi.mock('../db/index.js', () => ({ query: (...a: unknown[]) => query(...a), queryOne: (...a: unknown[]) => queryOne(...a) }));
const scoreCandidate = vi.fn();
const savedKey = vi.hoisted(() => { const prev = process.env.ANTHROPIC_API_KEY; process.env.ANTHROPIC_API_KEY = prev ?? 'placeholder-key-for-tests'; return prev; });
vi.mock('./resumeIQ.js', async () => ({ ...(await vi.importActual<typeof import('./resumeIQ.js')>('./resumeIQ.js')), scoreCandidate: (...a: unknown[]) => scoreCandidate(...a) }));
const fetchResumeText = vi.fn();
vi.mock('./driveService.js', () => ({ fetchResumeText: (...a: unknown[]) => fetchResumeText(...a), fetchResumeTextAndLinks: vi.fn() }));
const runRoleScreening = vi.fn();
vi.mock('./roleScreening/run.js', () => ({ runRoleScreening: (...a: unknown[]) => runRoleScreening(...a) }));

import { runResumeIQScoring } from './resumeIQTrigger.js';

afterAll(() => { if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedKey; });

const SCREENING = [{ question: 'VP - B2B Sales: How many sellers have reported to you', answer: 'Seven' }];
const APP = { id: 'A1', candidate_id: 'C1', role_id: 'R0023', stage: 'Applied and Screened', score_avg: null, screening_answers: SCREENING };
const CANDIDATE = { id: 'C1', full_name: 'Synthetic Person', resume_drive_link: 'https://drive.google.com/file/d/abc/view' };
const dim = (s: number) => ({ score: s, note: 'n' });
const SCORED = { technical: dim(7), experience: dim(7), industryFit: dim(7), cultureFit: dim(7), roleAlignment: dim(7), trajectory: dim(7), leadership: dim(7), communication: dim(7), avgScore: 7, strengths: ['a', 'b', 'c'], redFlags: [], summary: 's', recommendation: 'Yes', resumeRead: true };
const RESUME = 'Regional Sales Head with seven years of selling water treatment service contracts to industry.';

function arrange(role: Record<string, unknown>) {
  queryOne.mockImplementation(async (s: string) => (/FROM applications/.test(s) ? APP : /FROM candidates/.test(s) ? CANDIDATE : /FROM roles/.test(s) ? role : null));
}
beforeEach(() => {
  query.mockReset().mockResolvedValue([]);
  queryOne.mockReset();
  scoreCandidate.mockReset().mockResolvedValue(SCORED);
  fetchResumeText.mockReset().mockResolvedValue(RESUME);
  runRoleScreening.mockReset().mockResolvedValue({ status: 'completed', hrScreenResult: 'pass_to_mansi', base: 7, adjustment: 0, final: 7 });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('role screening hook', () => {
  it('a role with a profile: the base score is saved, THEN the screening runs with the resume text that scoring already fetched, and its summary is returned', async () => {
    arrange({ id: 'R0023', title: 'VP - B2B Sales', screening_profile: 'b2b_sales_leader' });
    const r = await runResumeIQScoring('A1');
    expect(r).toEqual({ scored: true, roleScreening: { status: 'completed', hrScreenResult: 'pass_to_mansi', base: 7, adjustment: 0, final: 7 } });
    expect(fetchResumeText).toHaveBeenCalledTimes(1);                       // not fetched twice
    expect(runRoleScreening).toHaveBeenCalledTimes(1);
    expect(runRoleScreening.mock.calls[0][0]).toMatchObject({ resumeText: RESUME, resumeRead: true, role: { id: 'R0023' }, application: { id: 'A1' } });
    const updateOrder = query.mock.invocationCallOrder[0];
    expect(updateOrder).toBeLessThan(runRoleScreening.mock.invocationCallOrder[0]);
    expect(String(query.mock.calls[0][0])).toMatch(/UPDATE applications SET/);
  });
  it('the screening failing (it never throws, it returns a status) leaves the scored application scored', async () => {
    arrange({ id: 'R0023', screening_profile: 'b2b_sales_leader' });
    runRoleScreening.mockResolvedValue({ status: 'failed', message: 'busy' });
    expect(await runResumeIQScoring('A1')).toMatchObject({ scored: true, roleScreening: { status: 'failed' } });
  });
  it('a role without a profile: no screening call and an unchanged result shape', async () => {
    arrange({ id: 'R1', title: 'Quality Assurance Engineer' });
    expect(await runResumeIQScoring('A1')).toEqual({ scored: true });
    expect(runRoleScreening).not.toHaveBeenCalled();
  });
  it('an unknown profile value is no profile', async () => {
    arrange({ id: 'R1', screening_profile: 'astrology' });
    expect(await runResumeIQScoring('A1')).toEqual({ scored: true });
    expect(runRoleScreening).not.toHaveBeenCalled();
  });
  it('base scoring failing means no screening at all (nothing to adjust)', async () => {
    arrange({ id: 'R0023', screening_profile: 'b2b_sales_leader' });
    scoreCandidate.mockRejectedValue(new Error('model down'));
    expect(await runResumeIQScoring('A1')).toMatchObject({ scored: false });
    expect(runRoleScreening).not.toHaveBeenCalled();
  });
  it('an unreadable resume is passed on as such (the screening then uses the answers only)', async () => {
    arrange({ id: 'R0023', screening_profile: 'b2b_sales_leader' });
    fetchResumeText.mockResolvedValue(null);
    scoreCandidate.mockResolvedValue({ ...SCORED, resumeRead: false });
    await runResumeIQScoring('A1');
    expect(runRoleScreening.mock.calls[0][0]).toMatchObject({ resumeText: null, resumeRead: false });
  });
});
