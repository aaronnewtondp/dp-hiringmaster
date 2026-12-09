import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// routes/portfolio.ts on a RESTRICTED role (roles.is_restricted + role_access). authenticate() is applied PER ROUTE in this router,
// so a router.param guard would run before it: the check lives in the handlers. A hidden application answers the same 404 as an
// unknown id, before the stored review is read and before the resume fetch / queue; anonymous callers still get 401, never a 404;
// the secret-protected backfill is not user-scoped. Real router and real authenticate / requireHR; the database and everything
// outside it (Drive, link picking, the queue) are replaced.

const h = vi.hoisted(() => ({
  fetchResumeTextAndLinks: vi.fn(), pickPortfolioLinks: vi.fn(), pickAnswerLinks: vi.fn(), preparePortfolioReview: vi.fn(), prepareMarketingReview: vi.fn(),
}));
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
vi.mock('../services/driveService.js', () => ({ fetchResumeTextAndLinks: h.fetchResumeTextAndLinks }));
vi.mock('../services/portfolio/links.js', () => ({ pickPortfolioLinks: h.pickPortfolioLinks }));
vi.mock('../services/portfolio/answerLinks.js', () => ({ pickAnswerLinks: h.pickAnswerLinks }));
vi.mock('../services/portfolio/enqueue.js', () => ({ preparePortfolioReview: h.preparePortfolioReview, prepareMarketingReview: h.prepareMarketingReview }));

import portfolioRouter, { requeue } from './portfolio.js';
import { fakeDb } from '../test/fakeDb.js';
import { setRestrictedRoles, clearRestrictedRoles } from '../test/restrictedRoles.js';
import { invalidateUserAccess } from '../middleware/auth.js';
import { ApiClient, TEST_JWT_SECRET, TEST_USERS, buildApp, setEnv, type Actor } from '../test/routeHarness.js';
import type { JwtPayload } from '../types/index.js';

const api = new ApiClient(buildApp(app => app.use('/api/applications', portfolioRouter)));
let restoreEnv: () => void = () => undefined;

const ROLE = 'R0023';
const APP_ID = 'A9023';
const ALLOWED_ADMIN = TEST_USERS.super_admin;
const ALLOWED_HR = TEST_USERS.hr_recruiter;
const OTHER_HR: JwtPayload = { userId: 'U9010', email: 'other.hr@example.test', name: 'Other HR', persona: 'hr_recruiter' };
const NOT_ALLOWED: Array<[string, Actor]> = [['an HR user who is not on the list', OTHER_HR], ['leadership', 'leadership'], ['a hiring_manager', 'hiring_manager']];

const GET_APP = /^SELECT a\.id, a\.role_id, a\.portfolio_urls/;
const FULL_APP = /^SELECT \* FROM applications WHERE id=\$1$/;
const ANALYSIS = /^SELECT analysis FROM portfolio_analyses WHERE application_id=\$1$/;
const getRow = (roleId: string | null = ROLE) => ({
  id: APP_ID, role_id: roleId, portfolio_urls: null, portfolio_analysis_status: 'completed', portfolio_analysis_error: null,
  portfolio_analyzed_at: null, score_portfolio: 7, score_portfolio_note: null, review_kind: 'marketing_work',
});
const fullApp = (roleId = ROLE) => ({ id: APP_ID, candidate_id: 'C9023', role_id: roleId, score_avg: '7.4', portfolio_analysis_status: null, portfolio_started_at: null, screening_answers: [] });

beforeAll(async () => { await api.start(); });
afterAll(async () => { await api.stop(); });
beforeEach(() => {
  fakeDb.reset(); invalidateUserAccess();
  setRestrictedRoles([{ id: ROLE, allowed: [ALLOWED_ADMIN.userId, ALLOWED_HR.userId] }]);
  Object.values(h).forEach(m => m.mockReset());
  restoreEnv = setEnv({ JWT_SECRET: TEST_JWT_SECRET, ROLE_INGEST_SECRET: 'ingest-secret' });
});
afterEach(() => { restoreEnv(); clearRestrictedRoles(); });

describe('GET /:id/portfolio-analysis — the handler guard (authenticate is per route here)', () => {
  it.each(NOT_ALLOWED)('%s: the same 404 body an unknown id gets, and the stored review is never read', async (_n, who) => {
    fakeDb.whenOne(GET_APP, getRow());
    fakeDb.whenOne(ANALYSIS, { analysis: { kind: 'marketing_work' } });
    const hidden = await api.get(`/api/applications/${APP_ID}/portfolio-analysis`, { as: who });
    fakeDb.reset(); fakeDb.whenOne(GET_APP, null);
    const unknown = await api.get(`/api/applications/${APP_ID}/portfolio-analysis`, { as: who });
    expect([hidden.status, hidden.body]).toEqual([404, { error: 'Application not found' }]);
    expect([hidden.status, hidden.body]).toEqual([unknown.status, unknown.body]);
    fakeDb.reset(); fakeDb.whenOne(GET_APP, getRow()); fakeDb.whenOne(ANALYSIS, { analysis: {} });
    await api.get(`/api/applications/${APP_ID}/portfolio-analysis`, { as: who });
    expect(fakeDb.find(ANALYSIS)).toEqual([]);
  });

  it.each([['super_admin on the list', ALLOWED_ADMIN], ['hr_recruiter on the list', ALLOWED_HR]])('%s: gets the review as before', async (_n, who) => {
    fakeDb.whenOne(GET_APP, getRow());
    fakeDb.whenOne(ANALYSIS, { analysis: { kind: 'marketing_work', score: 7 } });
    const res = await api.get(`/api/applications/${APP_ID}/portfolio-analysis`, { as: who });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: 'marketing_work', status: 'completed', score: 7 });
  });

  it('an application on an ordinary role is visible to a non-allowed user', async () => {
    fakeDb.whenOne(GET_APP, getRow('R9001'));
    fakeDb.whenOne(ANALYSIS, null);
    expect((await api.get(`/api/applications/${APP_ID}/portfolio-analysis`, { as: 'leadership' })).status).toBe(200);
  });

  it('anonymous is 401, never the 404 (authenticate still runs first, and the database is not touched)', async () => {
    fakeDb.whenOne(GET_APP, getRow());
    const res = await api.get(`/api/applications/${APP_ID}/portfolio-analysis`, { as: null });
    expect(res.status).toBe(401);
    expect(fakeDb.untouched()).toBe(true);
  });
});

describe('POST /:id/portfolio-analysis (HR Re-run) — hidden role', () => {
  const rerun = (as: Actor) => api.post(`/api/applications/${APP_ID}/portfolio-analysis`, { as });

  it('a non-allowed HR-tier user gets the unknown-id 404 before the role, candidate, Drive and queue are touched', async () => {
    fakeDb.whenOne(FULL_APP, fullApp());
    for (const who of [OTHER_HR, 'leadership' as Actor]) {
      const res = await rerun(who);
      expect([res.status, res.body]).toEqual([404, { error: 'Application not found' }]);
    }
    expect(fakeDb.find(/FROM roles|FROM candidates/)).toEqual([]);
    expect(h.fetchResumeTextAndLinks).not.toHaveBeenCalled();
    expect(h.preparePortfolioReview).not.toHaveBeenCalled();
    expect(h.prepareMarketingReview).not.toHaveBeenCalled();
    expect(fakeDb.writes()).toEqual([]);
  });

  it('the 404 body equals the one for an unknown application', async () => {
    fakeDb.whenOne(FULL_APP, null);
    const unknown = await rerun(OTHER_HR);
    fakeDb.reset(); fakeDb.whenOne(FULL_APP, fullApp());
    const hidden = await rerun(OTHER_HR);
    expect([hidden.status, hidden.body]).toEqual([unknown.status, unknown.body]);
  });

  it('a hiring_manager is 403 as always (a role gate independent of the id) and anonymous 401', async () => {
    fakeDb.whenOne(FULL_APP, fullApp());
    expect((await rerun('hiring_manager')).status).toBe(403);
    expect((await rerun(null)).status).toBe(401);
  });

  it('an allowed user gets past the guard (here it stops at the next rule: the role does not have the review on)', async () => {
    fakeDb.whenOne(FULL_APP, fullApp());
    fakeDb.whenOne(/^SELECT \* FROM roles WHERE id=\$1$/, { id: ROLE, portfolio_analysis_enabled: false });
    const res = await rerun(ALLOWED_ADMIN);
    expect([res.status, res.body]).toEqual([400, { error: 'Portfolio review is not enabled for this role' }]);
  });
});

describe('requeue() and the secret-protected backfill', () => {
  it('requeue with a hidden set that holds the role is a 404; without one (the backfill, no user) it proceeds', async () => {
    fakeDb.whenOne(FULL_APP, fullApp());
    fakeDb.whenOne(/^SELECT \* FROM roles WHERE id=\$1$/, { id: ROLE, portfolio_analysis_enabled: false });
    expect(await requeue(APP_ID, { hiddenRoleIds: [ROLE] })).toEqual({ ok: false, code: 404, error: 'Application not found' });
    expect(fakeDb.find(/FROM roles/)).toEqual([]);
    expect(await requeue(APP_ID, { hiddenRoleIds: ['R0099'] })).toMatchObject({ ok: false, code: 400 });
    expect(await requeue(APP_ID)).toMatchObject({ ok: false, code: 400 });
  });

  it('POST /portfolio-backfill is secret-only: no user token is consulted (401 without the secret) and it is not role-filtered', async () => {
    expect((await api.post('/api/applications/portfolio-backfill', { as: ALLOWED_ADMIN, body: { role_id: ROLE } })).status).toBe(401);
    fakeDb.whenOne(/^SELECT id, portfolio_analysis_enabled, portfolio_review_kind FROM roles WHERE id=\$1$/, { id: ROLE, portfolio_analysis_enabled: true, portfolio_review_kind: 'marketing_work' });
    fakeDb.when(/^SELECT id FROM applications/, []);
    fakeDb.whenOne(/^SELECT count\(\*\) AS n FROM applications/, { n: '0' });
    const res = await api.post('/api/applications/portfolio-backfill', { as: null, body: { role_id: ROLE, dry_run: true }, headers: { 'x-ingest-secret': 'ingest-secret' } });
    expect(res.status).toBe(200);
  });
});
