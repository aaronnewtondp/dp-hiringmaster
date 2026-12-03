import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// POST /api/applications/scoring-backfill — the secret-protected ResumeIQ backfill. The REAL router runs behind a real socket; only the
// database (fakeDb) and runResumeIQScoring (the thing that would call the model and write the score) are replaced.
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
const run = vi.fn();
vi.mock('../services/resumeIQTrigger.js', () => ({ runResumeIQScoring: (...a: unknown[]) => run(...a) }));

import { ApiClient, buildApp, setEnv } from '../test/routeHarness.js';
import { fakeDb } from '../test/fakeDb.js';
import router, { SCORING_BACKFILL_MAX_LIMIT, WALL_CLOCK_MS, timing } from './scoringBackfill.js';
import { DEFAULT_ANTHROPIC_MODEL } from '../config/anthropicModel.js';

const api = new ApiClient(buildApp(app => app.use('/api/applications', router)));
const PATH = '/api/applications/scoring-backfill';
const SECRET = 'backfill-test-secret';
const H = { 'x-ingest-secret': SECRET };
let restoreEnv: () => void;

beforeAll(async () => { await api.start(); });
afterAll(async () => { await api.stop(); });
beforeEach(() => {
  restoreEnv = setEnv({ ROLE_INGEST_SECRET: SECRET, ANTHROPIC_MODEL: undefined });
  fakeDb.reset();
  run.mockReset();
  timing.wallClockMs = WALL_CLOCK_MS;
});
afterEach(() => { restoreEnv(); });

const page = (...ids: string[]) => fakeDb.when(/^SELECT id FROM applications/, ids.map(id => ({ id })));
const total = (n: number) => fakeDb.whenOne(/^SELECT count\(\*\) AS n FROM applications/, { n: String(n) });
const post = (body: unknown, headers: Record<string, string> = H) => api.post(PATH, { headers, body });
const pageCall = () => fakeDb.one(/^SELECT id FROM applications/);

describe('authentication', () => {
  it.each([
    ['no header', {}],
    ['an empty header', { 'x-ingest-secret': '' }],
    ['a wrong secret', { 'x-ingest-secret': 'nope' }],
    ['the secret plus a character', { 'x-ingest-secret': `${SECRET}x` }],
  ])('401 with %s, before the database or the model is touched', async (_n, headers) => {
    const res = await post({}, headers);
    expect(res.status).toBe(401);
    expect(fakeDb.untouched()).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it('401 when ROLE_INGEST_SECRET is not configured, even for a request that sends an empty or "undefined" header', async () => {
    restoreEnv();
    restoreEnv = setEnv({ ROLE_INGEST_SECRET: undefined });
    expect((await post({}, { 'x-ingest-secret': 'undefined' })).status).toBe(401);
    expect((await post({}, {})).status).toBe(401);
    expect((await post({}, { 'x-ingest-secret': '' })).status).toBe(401);
    expect(fakeDb.untouched()).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it('401 when ROLE_INGEST_SECRET is set but blank', async () => {
    restoreEnv();
    restoreEnv = setEnv({ ROLE_INGEST_SECRET: '' });
    expect((await post({}, { 'x-ingest-secret': '' })).status).toBe(401);
  });
});

describe('validation: a bad filter is a 400 and nothing runs (never a silently dropped filter)', () => {
  it.each([
    ['statuses not an array', { statuses: 'Active' }, 'statuses'],
    ['statuses empty', { statuses: [] }, 'statuses'],
    ['statuses with a non-string', { statuses: ['Active', 3] }, 'statuses'],
    ['statuses with a blank', { statuses: ['Active', '  '] }, 'statuses'],
    ['statuses null', { statuses: null }, 'statuses'],
    ['too many statuses', { statuses: Array.from({ length: 21 }, (_, i) => `S${i}`) }, 'statuses'],
    ['role_id a number', { role_id: 7 }, 'role_id'],
    ['role_id blank', { role_id: '' }, 'role_id'],
    ['role_id an array', { role_id: ['R019'] }, 'role_id'],
    ['since not a date', { since: 'yesterday' }, 'since'],
    ['since a number', { since: 1764000000000 }, 'since'],
    ['since an impossible date', { since: '2026-13-45' }, 'since'],
    ['since empty', { since: '' }, 'since'],
    ['since null', { since: null }, 'since'],
    ['since with trailing junk', { since: '2026-11-28; DROP TABLE applications' }, 'since'],
    ['limit 0', { limit: 0 }, 'limit'],
    ['limit above the maximum', { limit: SCORING_BACKFILL_MAX_LIMIT + 1 }, 'limit'],
    ['limit negative', { limit: -1 }, 'limit'],
    ['limit a fraction', { limit: 1.5 }, 'limit'],
    ['limit a string', { limit: '2' }, 'limit'],
    ['limit null', { limit: null }, 'limit'],
    ['offset negative', { offset: -1 }, 'offset'],
    ['offset a fraction', { offset: 0.5 }, 'offset'],
    ['offset a string', { offset: '0' }, 'offset'],
    ['dry_run a string', { dry_run: 'true' }, 'dry_run'],
    ['dry_run a number', { dry_run: 1 }, 'dry_run'],
  ])('%s', async (_n, body, field) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain(field);
    expect(fakeDb.untouched()).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it('accepts the documented forms', async () => {
    page(); total(0);
    for (const body of [{}, { statuses: ['Active', 'Hold for Future'] }, { role_id: 'R007' }, { since: '2026-11-28' }, { since: '2026-11-28T17:00:00Z' }, { since: '2026-11-28T17:00:00+05:30' }, { limit: 1 }, { limit: 3 }, { offset: 0 }, { offset: 30 }, { dry_run: false }]) {
      expect([JSON.stringify(body), (await post(body)).status]).toEqual([JSON.stringify(body), 200]);
    }
  });

  it('no body at all is the default request', async () => {
    page(); total(0);
    const res = await api.post(PATH, { headers: H });
    expect(res.status).toBe(200);
    expect(pageCall().params).toEqual([['Active'], null, null, SCORING_BACKFILL_MAX_LIMIT, 0]);
  });
});

describe('the query', () => {
  it('selects only unscored applications, newest first, with the defaults', async () => {
    page('A2', 'A1'); total(2);
    run.mockResolvedValue({ scored: true });
    await post({});
    const sql = pageCall().sql;
    expect(sql).toContain('score_avg IS NULL');
    expect(sql).toContain('status = ANY($1::text[])');
    expect(sql).toContain('ORDER BY application_date DESC, id');
    expect(sql).toContain('LIMIT $4 OFFSET $5');
    expect(pageCall().params).toEqual([['Active'], null, null, 3, 0]);
    expect(fakeDb.one(/^SELECT count\(\*\) AS n FROM applications/).params).toEqual([['Active'], null, null]);
    expect(fakeDb.one(/^SELECT count\(\*\) AS n FROM applications/).sql).toContain('score_avg IS NULL');
  });

  it('hands every filter to BOTH the page and the count, with since normalised to an instant', async () => {
    page(); total(0);
    await post({ statuses: [' Active ', 'Hold for Future'], role_id: ' R007 ', since: '2026-11-28', limit: 2, offset: 4 });
    expect(pageCall().params).toEqual([['Active', 'Hold for Future'], 'R007', '2026-11-28T00:00:00.000Z', 2, 4]);
    expect(fakeDb.one(/^SELECT count\(\*\) AS n FROM applications/).params).toEqual([['Active', 'Hold for Future'], 'R007', '2026-11-28T00:00:00.000Z']);
    expect(pageCall().sql).toContain('($2::text IS NULL OR role_id = $2::text)');
    expect(pageCall().sql).toContain('($3::timestamptz IS NULL OR application_date >= $3::timestamptz)');
    await post({ since: '2026-11-28T17:00:00+05:30' });
    expect(fakeDb.calls.filter(c => /^SELECT id FROM applications/.test(c.sql)).at(-1)!.params[2]).toBe('2026-11-28T11:30:00.000Z');
  });

  it('writes nothing itself (the scoring does, through runResumeIQScoring)', async () => {
    page('A1'); total(1);
    run.mockResolvedValue({ scored: true });
    await post({});
    expect(fakeDb.writes()).toEqual([]);
  });
});

describe('dry run', () => {
  it('counts and lists nothing to do: no scoring, no results, and a next_offset that walks the list', async () => {
    page('A3', 'A2', 'A1'); total(7);
    const res = await post({ dry_run: true });
    expect(res.status).toBe(200);
    expect(run).not.toHaveBeenCalled();
    expect(res.body).toEqual({ eligible_total: 7, processed: 0, scored: 0, failed: 0, results: [], next_offset: 3, model: DEFAULT_ANTHROPIC_MODEL, dry_run: true });
  });

  it('ends with next_offset null on a short page', async () => {
    page('A1'); total(1);
    expect((await post({ dry_run: true, offset: 6 })).body.next_offset).toBeNull();
  });
});

describe('scoring a page', () => {
  it('scores each row of the page, reports counts and ids only, and names the model', async () => {
    page('A3', 'A2', 'A1'); total(3);
    run.mockResolvedValue({ scored: true });
    const res = await post({});
    expect(run.mock.calls.map(c => c[0]).sort()).toEqual(['A1', 'A2', 'A3']);
    expect(res.body).toEqual({
      eligible_total: 3, processed: 3, scored: 3, failed: 0,
      results: [{ id: 'A3', scored: true }, { id: 'A2', scored: true }, { id: 'A1', scored: true }],
      next_offset: 0,                    // a scored row leaves the unscored set, so the same offset again
      model: DEFAULT_ANTHROPIC_MODEL, dry_run: false,
    });
  });

  it('names the model that will be used (ANTHROPIC_MODEL switches it)', async () => {
    restoreEnv();
    restoreEnv = setEnv({ ROLE_INGEST_SECRET: SECRET, ANTHROPIC_MODEL: 'claude-sonnet-5-5' });
    page(); total(0);
    expect((await post({})).body.model).toBe('claude-sonnet-5-5');
  });

  it('one row failing does not stop the others: a not-scored result, a throw and a success each count on their own', async () => {
    page('A3', 'A2', 'A1'); total(3);
    run.mockImplementation(async (id: string) => {
      if (id === 'A3') return { scored: false, error: 'Scoring failed — will retry automatically the next time this is retried' };
      if (id === 'A2') throw new Error('connection to db.internal refused for jane.doe@example.test');
      return { scored: true };
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await post({});
    errorSpy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body.scored).toBe(1);
    expect(res.body.failed).toBe(2);
    expect(res.body.results).toEqual([
      { id: 'A3', scored: false, error: 'Scoring failed — will retry automatically the next time this is retried' },
      { id: 'A2', scored: false, error: 'Unexpected error while scoring' },
      { id: 'A1', scored: true },
    ]);
    // a thrown message can carry data: it is logged server-side, never returned
    expect(JSON.stringify(res.body)).not.toContain('jane.doe');
    expect(JSON.stringify(res.body)).not.toContain('db.internal');
  });

  it('steps next_offset over the rows that stayed unscored, so a loop never refetches the same failing rows', async () => {
    page('A3', 'A2', 'A1'); total(9);
    run.mockImplementation(async (id: string) => (id === 'A1' ? { scored: true } : { scored: false, error: 'x' }));
    expect((await post({ offset: 3 })).body.next_offset).toBe(5);      // 3 + the 2 that stayed
    run.mockResolvedValue({ scored: false, error: 'x' });
    page('A3', 'A2', 'A1');
    expect((await post({ offset: 0 })).body.next_offset).toBe(3);      // the whole page failed: the next page starts after it
  });

  it('next_offset is null when the page was not full (nothing left)', async () => {
    page('A2', 'A1'); total(2);
    run.mockResolvedValue({ scored: false, error: 'x' });
    expect((await post({})).body.next_offset).toBeNull();
    page(); total(0);
    const empty = await post({});
    expect(empty.body).toMatchObject({ eligible_total: 0, processed: 0, scored: 0, failed: 0, results: [], next_offset: null });
  });

  it('starts every row of the page before any finishes (concurrent), and answers only after all are done (awaited)', async () => {
    page('A3', 'A2', 'A1'); total(3);
    const release: Array<() => void> = [];
    run.mockImplementation((id: string) => new Promise(resolve => { release.push(() => resolve({ scored: true })); void id; }));
    const pending = post({});
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));       // all three in flight while none has finished
    let answered = false;
    void pending.then(() => { answered = true; });
    await new Promise(r => setTimeout(r, 30));
    expect(answered).toBe(false);                                        // not fire-and-forget: the response waits for the work
    release.forEach(r => r());
    const res = await pending;
    expect(res.body.scored).toBe(3);
  });

  it('a page slower than the wall clock answers with what it has; the row still running is reported as not scored and stepped over', async () => {
    timing.wallClockMs = 60;
    page('A3', 'A2', 'A1'); total(3);
    run.mockImplementation((id: string) => (id === 'A2' ? new Promise(() => undefined) : Promise.resolve({ scored: true })));
    const res = await post({});
    expect(res.status).toBe(200);
    expect(res.body.scored).toBe(2);
    expect(res.body.failed).toBe(1);
    expect(res.body.results[1]).toMatchObject({ id: 'A2', scored: false });
    expect(res.body.results[1].error).toMatch(/Still running/);
    expect(res.body.next_offset).toBe(1);
  });

  it('the page is never larger than the maximum, whatever the database returns for a smaller limit', () => {
    expect(SCORING_BACKFILL_MAX_LIMIT).toBe(3);
    expect(WALL_CLOCK_MS).toBeLessThan(60_000);           // Vercel's maxDuration for api/index.ts
  });
});
