import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Restricted roles on routes/applications.ts: an application on a role the caller may not see answers EXACTLY what a nonexistent id
// answers (404, same body), for every `/:id...` route and every persona, before any body check, persona gate, write or side effect;
// the list, its count window and the founder/or_role union exclude it; an allowed user (and a world with nothing restricted) is unchanged.
// The real router with the real authenticate / require* middleware and signed JWTs; only the database, scoring and Gmail are replaced.

const h = vi.hoisted(() => ({ runResumeIQScoring: vi.fn(), sendAssignmentEmail: vi.fn() }));
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
vi.mock('../services/resumeIQTrigger.js', () => ({ runResumeIQScoring: h.runResumeIQScoring }));
vi.mock('../services/gmailService.js', () => ({ sendAssignmentEmail: h.sendAssignmentEmail }));

import applicationsRouter from './applications.js';
import { fakeDb } from '../test/fakeDb.js';
import { setRestrictedRoles, clearRestrictedRoles } from '../test/restrictedRoles.js';
import { ApiClient, ALL_PERSONAS, TEST_JWT_SECRET, TEST_USERS, buildApp, setEnv, type Actor } from '../test/routeHarness.js';

const api = new ApiClient(buildApp(app => app.use('/api/applications', applicationsRouter)));
let restoreEnv: () => void = () => undefined;

const HIDDEN_ROLE = 'R9023';
const ALLOWED_USER = TEST_USERS.super_admin.userId; // the one person on the allow-list
const HIDDEN_APP = 'A9023';
const VISIBLE_APP = 'A9001';
const GUARD = /^SELECT role_id FROM applications WHERE id = \$1$/;
const LIST = /^SELECT a\.\*, c\.full_name AS candidate_name/;

const APPS: Record<string, Record<string, unknown>> = {
  [HIDDEN_APP]:  { id: HIDDEN_APP,  candidate_id: 'C9023', role_id: HIDDEN_ROLE, stage: 'Applied and Screened', status: 'Active', score_avg: 6, ai_fit_score: 60 },
  [VISIBLE_APP]: { id: VISIBLE_APP, candidate_id: 'C9001', role_id: 'R9001',     stage: 'Applied and Screened', status: 'Active', score_avg: 6, ai_fit_score: 60 },
};

/** The statements the guard and the handlers read, answered from APPS (a missing id answers no row). */
function program() {
  fakeDb.when(GUARD, params => {
    const a = APPS[String(params[0])];
    return a ? [{ role_id: a.role_id }] : [];
  });
  fakeDb.when(/^SELECT \* FROM applications WHERE id ?= ?\$1$/, params => (APPS[String(params[0])] ? [APPS[String(params[0])]] : []));
  fakeDb.when(/^SELECT a\.\*, c\.full_name AS candidate_name, c\.email, c\.phone, c\.linkedin_url/, params => (APPS[String(params[0])] ? [APPS[String(params[0])]] : []));
  fakeDb.when(/^SELECT id, score_avg FROM applications WHERE id=\$1$/, params => (APPS[String(params[0])] ? [APPS[String(params[0])]] : []));
  fakeDb.when(/^SELECT a\.\*, r\.hiring_manager_name FROM applications a JOIN roles r/, [{ ...APPS[VISIBLE_APP], hiring_manager_name: 'x' }]);
}

type Call = (as: Actor, id: string) => Promise<{ status: number; body: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ROUTES: Array<{ name: string; notFound: string; call: Call }> = [
  { name: 'GET /:id', notFound: 'Application not found', call: (as, id) => api.get(`/api/applications/${id}`, { as }) },
  { name: 'POST /:id/stage', notFound: 'Application not found', call: (as, id) => api.post(`/api/applications/${id}/stage`, { as, body: { new_stage: 'Interview Round 1' } }) },
  { name: 'POST /:id/stage (empty body)', notFound: 'Application not found', call: (as, id) => api.post(`/api/applications/${id}/stage`, { as, body: {} }) },
  { name: 'POST /:id/status', notFound: 'Application not found', call: (as, id) => api.post(`/api/applications/${id}/status`, { as, body: { new_status: 'Hold for Future' } }) },
  { name: 'POST /:id/status (rejection e-mail)', notFound: 'Application not found', call: (as, id) => api.post(`/api/applications/${id}/status`, { as, body: { new_status: 'Rejected', rejection_reason_cats: ['x'], send_rejection_email: true, rejection_email_subject: 's', rejection_email_body: 'b' } }) },
  { name: 'POST /:id/screening', notFound: 'Application not found', call: (as, id) => api.post(`/api/applications/${id}/screening`, { as, body: { new_screening_status: 'HM Shortlisted' } }) },
  { name: 'PATCH /:id/notes', notFound: 'Application not found', call: (as, id) => api.patch(`/api/applications/${id}/notes`, { as, body: { hr_recruiter_summary: 'x' } }) },
  { name: 'POST /:id/founder-flag', notFound: 'Not found', call: (as, id) => api.post(`/api/applications/${id}/founder-flag`, { as, body: { set: true } }) },
  { name: 'POST /:id/retry-scoring', notFound: 'Application not found', call: (as, id) => api.post(`/api/applications/${id}/retry-scoring`, { as }) },
];

beforeAll(async () => { await api.start(); });
afterAll(async () => { await api.stop(); });
beforeEach(() => {
  fakeDb.reset();
  clearRestrictedRoles();
  setRestrictedRoles([{ id: HIDDEN_ROLE, allowed: [ALLOWED_USER] }]);
  h.runResumeIQScoring.mockReset().mockResolvedValue({ scored: true });
  h.sendAssignmentEmail.mockReset().mockResolvedValue(undefined);
  restoreEnv = setEnv({ JWT_SECRET: TEST_JWT_SECRET });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  program();
});
afterEach(() => { restoreEnv(); clearRestrictedRoles(); vi.restoreAllMocks(); });

describe('restricted role: an application on it', () => {
  for (const route of ROUTES) {
    it(`${route.name}: the same 404 as a nonexistent id, for every persona not on the list, nothing written or sent`, async () => {
      for (const persona of ALL_PERSONAS.filter(p => TEST_USERS[p].userId !== ALLOWED_USER)) {
        const hidden = await route.call(persona, HIDDEN_APP);
        const missing = await route.call(persona, 'A0000-missing');
        expect([persona, hidden.status, hidden.body]).toEqual([persona, 404, { error: route.notFound }]);
        expect([persona, missing.status, missing.body]).toEqual([persona, 404, { error: route.notFound }]);
      }
      expect(fakeDb.writes()).toEqual([]);
      expect(fakeDb.tx.started).toBe(0);
      expect(h.runResumeIQScoring).not.toHaveBeenCalled();
      expect(h.sendAssignmentEmail).not.toHaveBeenCalled();
    });
  }

  it('a visible application is not affected for the same callers (the guard lets it through to the normal handler)', async () => {
    const res = await api.get(`/api/applications/${VISIBLE_APP}`, { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    expect(res.body.application.id).toBe(VISIBLE_APP);
    expect(fakeDb.one(GUARD).params).toEqual([VISIBLE_APP]);
  });

  it('a handler-level refusal still comes from the handler for a VISIBLE application (the guard does not swallow it)', async () => {
    const res = await api.post(`/api/applications/${VISIBLE_APP}/stage`, { as: 'hiring_manager', body: { new_stage: 'Offer Released' } });
    expect(res.status).toBe(403);
  });

  it('the person on the allow-list sees it: no guard query, normal answers', async () => {
    const res = await api.get(`/api/applications/${HIDDEN_APP}`, { as: 'super_admin' });
    expect(res.status).toBe(200);
    expect(res.body.application.id).toBe(HIDDEN_APP);
    expect(fakeDb.find(GUARD)).toHaveLength(0);
  });

  it('a person on the allow-list who is not super_admin (persona never grants, the list does)', async () => {
    setRestrictedRoles([{ id: HIDDEN_ROLE, allowed: [TEST_USERS.hr_recruiter.userId] }]);
    expect((await api.get(`/api/applications/${HIDDEN_APP}`, { as: 'hr_recruiter' })).status).toBe(200);
    for (const persona of ['leadership', 'super_admin', 'hiring_manager'] as const) {
      expect([persona, (await api.get(`/api/applications/${HIDDEN_APP}`, { as: persona })).status]).toEqual([persona, 404]);
    }
  });

  it('with nothing restricted there is no extra query and nothing changes', async () => {
    clearRestrictedRoles();
    const res = await api.get(`/api/applications/${HIDDEN_APP}`, { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    expect(fakeDb.find(GUARD)).toHaveLength(0);
  });

  it('a failed restricted-roles lookup fails closed (503) before any route work', async () => {
    fakeDb.failRestrictedLookup(true);
    const res = await api.get(`/api/applications/${VISIBLE_APP}`, { as: 'hr_recruiter' });
    expect(res.status).toBe(503);
    expect(fakeDb.find(GUARD)).toHaveLength(0);
  });

  it('a database failure in the guard is an error response, never a pass-through', async () => {
    fakeDb.failing(GUARD);
    const res = await api.post(`/api/applications/${HIDDEN_APP}/status`, { as: 'hr_recruiter', body: { new_status: 'Hold for Future' } });
    expect(res.status).toBe(500);
    expect(fakeDb.writes()).toEqual([]);
  });
});

describe('GET /api/applications with a restricted role', () => {
  beforeEach(() => { fakeDb.when(LIST, []); });
  const FRAG = (n: number) => `COALESCE(a.role_id::text, '') <> ALL($${n}::text[])`;

  it('excludes the hidden role in SQL, with the hidden ids as one bound parameter', async () => {
    const res = await api.get('/api/applications?limit=500', { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    const call = fakeDb.one(LIST);
    expect(call.sql).toContain(FRAG(1));
    expect(call.params[0]).toEqual([HIDDEN_ROLE]);
    expect(call.params.slice(-2)).toEqual([500, 0]);
  });

  it('binds the founder_flag + or_role_id union too: the hidden filter is a top-level AND outside the parenthesised OR', async () => {
    await api.get(`/api/applications?founder_flag=true&or_role_id=${HIDDEN_ROLE}`, { as: 'hr_recruiter' });
    const sql = fakeDb.one(LIST).sql;
    const orGroup = sql.indexOf('(a.founder_review_flag = true OR a.role_id = ANY(');
    const frag = sql.indexOf("COALESCE(a.role_id::text, '') <> ALL(");
    expect(orGroup).toBeGreaterThan(-1);
    expect(frag).toBeGreaterThan(orGroup + sql.slice(orGroup).indexOf(')'));
  });

  it('still binds when a role filter names the hidden role (the filter cannot reach it)', async () => {
    await api.get(`/api/applications?role_id=${HIDDEN_ROLE}`, { as: 'hr_recruiter' });
    const call = fakeDb.one(LIST);
    expect(call.sql).toContain('r.id = ANY(');
    expect(call.sql).toContain("COALESCE(a.role_id::text, '') <> ALL(");
  });

  it('free-text search cannot find it (the predicate is an AND next to the search)', async () => {
    await api.get('/api/applications?q=VP', { as: 'hr_recruiter' });
    const call = fakeDb.one(LIST);
    expect(call.sql).toMatch(/ILIKE \$1\)? .*COALESCE\(a\.role_id::text, ''\) <> ALL\(\$2::text\[\]\)/s);
  });

  it('adds nothing for the person on the allow-list, nor when nothing is restricted', async () => {
    await api.get('/api/applications', { as: 'super_admin' });
    expect(fakeDb.one(LIST).sql).not.toContain('<> ALL(');
    fakeDb.calls.length = 0;
    clearRestrictedRoles();
    await api.get('/api/applications', { as: 'hr_recruiter' });
    expect(fakeDb.one(LIST).sql).not.toContain('<> ALL(');
  });
});
