import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Restricted roles in the Sourcing API (routes/sourcing.ts + routes/sourcingDetail.ts). The routers, the real authenticate() / requireHR and the
// real restricted-roles lookup run; the database is faked (src/test/fakeDb.ts) and the plan MUTATIONS are spies, so a request that must be
// refused is asserted twice: the answer (the SAME 404 body a nonexistent id gets) AND that no mutation and no write happened.
// Persona never grants a restricted role: super_admin, leadership and hr_recruiter who are not on the allow-list are all refused.
const h = vi.hoisted(() => ({
  activatePlan: vi.fn(), closeChannel: vi.fn(), completeCommitment: vi.fn(), reopenChannel: vi.fn(), reopenCommitment: vi.fn(), resolveException: vi.fn(),
  setChannelState: vi.fn(), skipCommitment: vi.fn(), updateChannelSettings: vi.fn(), updatePlan: vi.fn(), ensureDraftPlansForOpenRoles: vi.fn(),
  getPlanView: vi.fn(), getPlanRowById: vi.fn(), getAdvice: vi.fn(), maybeRunSourcingCheck: vi.fn(),
  getPlanDetail: vi.fn(), updatePlanDetail: vi.fn(), applyTemplate: vi.fn(), prefillPlan: vi.fn(), submitCheckin: vi.fn(),
  uploadOutreach: vi.fn(), getReminders: vi.fn(), getOverview: vi.fn(), listCompanies: vi.fn(), getCompany: vi.fn(),
}));
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
vi.mock('../services/sourcingPlans.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../services/sourcingPlans.js')>();
  return {
    ...actual,
    activatePlan: h.activatePlan, closeChannel: h.closeChannel, completeCommitment: h.completeCommitment, reopenChannel: h.reopenChannel,
    reopenCommitment: h.reopenCommitment, resolveException: h.resolveException, setChannelState: h.setChannelState, skipCommitment: h.skipCommitment,
    updateChannelSettings: h.updateChannelSettings, updatePlan: h.updatePlan, ensureDraftPlansForOpenRoles: h.ensureDraftPlansForOpenRoles,
    getPlanView: h.getPlanView, getPlanRowById: h.getPlanRowById,
  };
});
vi.mock('../services/sourcingAdvisor.js', () => ({ getAdvice: h.getAdvice }));
vi.mock('../jobs/sourcingChecker.js', () => ({ maybeRunSourcingCheck: h.maybeRunSourcingCheck }));
vi.mock('../services/sourcingDetail.js', () => ({
  getPlanDetail: h.getPlanDetail, updatePlanDetail: h.updatePlanDetail, applyTemplate: h.applyTemplate, prefillPlan: h.prefillPlan, submitCheckin: h.submitCheckin,
  uploadOutreach: h.uploadOutreach, getReminders: h.getReminders, getOverview: h.getOverview, listTemplates: vi.fn(), saveDetailThresholds: vi.fn(), updateTemplate: vi.fn(),
}));
vi.mock('../services/sourcingCompanies.js', () => ({
  listCompanies: h.listCompanies, getCompany: h.getCompany, deleteCompany: vi.fn(), importCompanies: vi.fn(), importCompaniesCsv: vi.fn(),
  listCompanyLists: vi.fn(), markChecked: vi.fn(), saveCompany: vi.fn(), setExcluded: vi.fn(),
}));

import sourcingRouter from './sourcing.js';
import sourcingDetailRouter from './sourcingDetail.js';
import { SourcingError } from '../services/sourcingPlans.js';
import { fakeDb } from '../test/fakeDb.js';
import { setRestrictedRoles, clearRestrictedRoles } from '../test/restrictedRoles.js';
import { ApiClient, TEST_JWT_SECRET, TEST_USERS, buildApp, setEnv } from '../test/routeHarness.js';
import { invalidateUserAccess } from '../middleware/auth.js';
import { invalidateRoleAccess } from '../services/roleAccess.js';

const api = new ApiClient(buildApp(app => { app.use('/api/sourcing', sourcingRouter); app.use('/api/sourcing', sourcingDetailRouter); }));
let restoreEnv: () => void = () => undefined;
const HIDDEN = ['R0023'];
const ALLOWED_USER = TEST_USERS.super_admin;                       // the allow-list in these tests: this one person
const OTHER_ADMIN = { ...TEST_USERS.super_admin, userId: 'U9777' }; // a super_admin who is NOT on it

beforeAll(async () => { await api.start(); });
afterAll(async () => { await api.stop(); });
beforeEach(() => {
  fakeDb.reset(); invalidateUserAccess(); clearRestrictedRoles();
  for (const f of Object.values(h)) f.mockReset();
  restoreEnv = setEnv({ JWT_SECRET: TEST_JWT_SECRET, SOURCING_ENABLED: 'true' });
  h.getPlanView.mockResolvedValue(null);
  h.getAdvice.mockResolvedValue(null);
  h.getPlanDetail.mockResolvedValue(null);
  h.getPlanRowById.mockResolvedValue({ id: '7', role_id: 'R0023' });
  h.maybeRunSourcingCheck.mockResolvedValue(undefined);
  h.getReminders.mockResolvedValue([]);
  h.getOverview.mockResolvedValue({ summary: {}, rows: [] });
  h.listCompanies.mockResolvedValue({ companies: [], total: 0, recheck_count: 0 });
  h.getCompany.mockResolvedValue(null);
  h.uploadOutreach.mockResolvedValue({ ok: true });
  // The ids: plan 7, commitment 8 and exception 9 belong to R0023; plan 70 / commitment 80 / exception 90 to an ordinary role; anything else is unknown.
  fakeDb.when(/^SELECT role_id FROM sourcing_plans WHERE id = \$1::bigint$/, p => (p[0] === '7' ? [{ role_id: 'R0023' }] : p[0] === '70' ? [{ role_id: 'R0010' }] : []));
  fakeDb.when(/FROM sourcing_commitments c JOIN sourcing_plan_channels ch/, p => (p[0] === '8' ? [{ role_id: 'R0023' }] : p[0] === '80' ? [{ role_id: 'R0010' }] : []));
  fakeDb.when(/FROM sourcing_exceptions e JOIN sourcing_plans p ON p.id = e.plan_id WHERE e.id/, p => (p[0] === '9' ? [{ role_id: 'R0023' }] : p[0] === '90' ? [{ role_id: 'R0010' }] : []));
});
afterEach(() => { restoreEnv(); clearRestrictedRoles(); });

const restrict = () => setRestrictedRoles([{ id: 'R0023', allowed: [ALLOWED_USER.userId, 'U-GARIMA'] }]);

// Every by-id mutation: [label, method, path for the restricted id, path for an ordinary id, path for an unknown id, body, the spy that would change data]
type Case = { label: string; method: 'post' | 'patch' | 'put'; hidden: string; ordinary: string; unknown: string; body?: unknown; spy: () => ReturnType<typeof vi.fn>; message: string };
const BODY_RESOLVE = { path: 'catch_up', reason: 'because', snooze_until: '2099-01-01' };
const CASES: Case[] = [
  { label: 'activate', method: 'post', hidden: '/api/sourcing/plans/7/activate', ordinary: '/api/sourcing/plans/70/activate', unknown: '/api/sourcing/plans/999/activate', body: { channels: [] }, spy: () => h.activatePlan, message: 'Plan not found' },
  { label: 'edit plan', method: 'patch', hidden: '/api/sourcing/plans/7', ordinary: '/api/sourcing/plans/70', unknown: '/api/sourcing/plans/999', body: { strategy_note: 'x' }, spy: () => h.updatePlan, message: 'Plan not found' },
  { label: 'channel state', method: 'put', hidden: '/api/sourcing/plans/7/channel', ordinary: '/api/sourcing/plans/70/channel', unknown: '/api/sourcing/plans/999/channel', body: { state: 'planned', channel: 'LinkedIn' }, spy: () => h.setChannelState, message: 'Plan not found' },
  { label: 'close channel', method: 'post', hidden: '/api/sourcing/plans/7/channel/close', ordinary: '/api/sourcing/plans/70/channel/close', unknown: '/api/sourcing/plans/999/channel/close', body: { channel: 'LinkedIn', reason: 'because' }, spy: () => h.closeChannel, message: 'Plan not found' },
  { label: 'reopen channel', method: 'post', hidden: '/api/sourcing/plans/7/channel/reopen', ordinary: '/api/sourcing/plans/70/channel/reopen', unknown: '/api/sourcing/plans/999/channel/reopen', body: { channel: 'LinkedIn' }, spy: () => h.reopenChannel, message: 'Plan not found' },
  { label: 'channel settings', method: 'patch', hidden: '/api/sourcing/plans/7/channel-settings', ordinary: '/api/sourcing/plans/70/channel-settings', unknown: '/api/sourcing/plans/999/channel-settings', body: { channel: 'LinkedIn', weekly_target: 5 }, spy: () => h.updateChannelSettings, message: 'Plan not found' },
  { label: 'complete commitment', method: 'post', hidden: '/api/sourcing/commitments/8/complete', ordinary: '/api/sourcing/commitments/80/complete', unknown: '/api/sourcing/commitments/999/complete', body: {}, spy: () => h.completeCommitment, message: 'Commitment not found' },
  { label: 'skip commitment', method: 'post', hidden: '/api/sourcing/commitments/8/skip', ordinary: '/api/sourcing/commitments/80/skip', unknown: '/api/sourcing/commitments/999/skip', body: { reason: 'because' }, spy: () => h.skipCommitment, message: 'Commitment not found' },
  { label: 'reopen commitment', method: 'post', hidden: '/api/sourcing/commitments/8/reopen', ordinary: '/api/sourcing/commitments/80/reopen', unknown: '/api/sourcing/commitments/999/reopen', body: {}, spy: () => h.reopenCommitment, message: 'Commitment not found' },
  { label: 'resolve exception', method: 'post', hidden: '/api/sourcing/exceptions/9/resolve', ordinary: '/api/sourcing/exceptions/90/resolve', unknown: '/api/sourcing/exceptions/999/resolve', body: BODY_RESOLVE, spy: () => h.resolveException, message: 'Exception not found' },
  { label: 'plan detail edit', method: 'patch', hidden: '/api/sourcing/plans/7/detail', ordinary: '/api/sourcing/plans/70/detail', unknown: '/api/sourcing/plans/999/detail', body: {}, spy: () => h.updatePlanDetail, message: 'Plan not found' },
  { label: 'apply template', method: 'post', hidden: '/api/sourcing/plans/7/template', ordinary: '/api/sourcing/plans/70/template', unknown: '/api/sourcing/plans/999/template', body: { template_key: 'k' }, spy: () => h.applyTemplate, message: 'Plan not found' },
  { label: 'prefill', method: 'post', hidden: '/api/sourcing/plans/7/prefill', ordinary: '/api/sourcing/plans/70/prefill', unknown: '/api/sourcing/plans/999/prefill', body: {}, spy: () => h.prefillPlan, message: 'Plan not found' },
  { label: 'check-in', method: 'post', hidden: '/api/sourcing/plans/7/checkin', ordinary: '/api/sourcing/plans/70/checkin', unknown: '/api/sourcing/plans/999/checkin', body: {}, spy: () => h.submitCheckin, message: 'Plan not found' },
];

describe('by-id mutations on a restricted role', () => {
  describe.each(CASES)('$label', c => {
    it.each([
      ['hr_recruiter', TEST_USERS.hr_recruiter], ['leadership', TEST_USERS.leadership], ['super_admin who is not listed', OTHER_ADMIN],
    ] as const)('an unlisted %s gets exactly the 404 of an unknown id, and nothing is changed', async (_who, actor) => {
      restrict();
      h.getPlanRowById.mockResolvedValue(null);                       // an unknown plan: the check-in route's own lookup finds nothing
      for (const f of [h.activatePlan, h.updatePlan, h.setChannelState, h.closeChannel, h.reopenChannel, h.updateChannelSettings, h.completeCommitment, h.skipCommitment, h.reopenCommitment, h.resolveException, h.updatePlanDetail, h.applyTemplate, h.prefillPlan, h.submitCheckin]) {
        f.mockRejectedValue(new SourcingError(404, c.message));       // what the service answers for an id that does not exist
      }
      const unknown = await api[c.method](c.unknown, { as: actor, body: c.body });
      c.spy().mockClear();
      fakeDb.calls.length = 0;
      const hidden = await api[c.method](c.hidden, { as: actor, body: c.body });
      expect(unknown.status).toBe(404);
      expect(hidden.status).toBe(404);
      expect(hidden.body).toEqual(unknown.body);                       // byte-identical: nothing tells a hidden id from a missing one
      expect(hidden.body).toEqual({ error: c.message });
      expect(c.spy()).not.toHaveBeenCalled();                          // refused BEFORE the service ran
      expect(fakeDb.writes()).toEqual([]);
    });

    it('a listed user reaches the service', async () => {
      restrict();
      c.spy().mockResolvedValue({ planId: '7', roleId: 'R0023' });
      const res = await api[c.method](c.hidden, { as: ALLOWED_USER, body: c.body });
      expect(res.status).not.toBe(404);
      expect(c.spy()).toHaveBeenCalledTimes(1);
    });

    it('an ordinary role is untouched for the same unlisted caller', async () => {
      restrict();
      c.spy().mockResolvedValue({ planId: '70', roleId: 'R0010' });
      const res = await api[c.method](c.ordinary, { as: TEST_USERS.hr_recruiter, body: c.body });
      expect(res.status).not.toBe(404);
      expect(c.spy()).toHaveBeenCalledTimes(1);
    });
  });

  it('with nothing restricted a by-id mutation costs no extra query (the role lookup is skipped)', async () => {
    h.completeCommitment.mockResolvedValue({ planId: '7', roleId: 'R0010' });
    await api.post('/api/sourcing/commitments/80/complete', { as: 'hr_recruiter', body: {} });
    expect(fakeDb.statements().filter(s => /sourcing_commitments c JOIN sourcing_plan_channels/.test(s))).toEqual([]);
  });

  it('an id that is not a number is the same 400 as before (the guard does not run first)', async () => {
    restrict();
    const res = await api.post('/api/sourcing/commitments/abc/complete', { as: 'hr_recruiter', body: {} });
    expect(res.status).toBe(400);
  });
});

describe('GET /plans/:roleId and /plans/:roleId/advice', () => {
  it('an unlisted caller: the plan of the restricted role answers "Role not found" like an unknown role, and nothing is seeded or read', async () => {
    restrict();
    const unknown = await api.get('/api/sourcing/plans/R9999', { as: 'hr_recruiter' });
    h.ensureDraftPlansForOpenRoles.mockClear(); h.getPlanView.mockClear();
    fakeDb.calls.length = 0;
    const hidden = await api.get('/api/sourcing/plans/R0023', { as: 'hr_recruiter' });
    expect(unknown.status).toBe(404);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(unknown.body);
    expect(hidden.body).toEqual({ error: 'Role not found' });
    expect(h.ensureDraftPlansForOpenRoles).not.toHaveBeenCalled();
    expect(h.getPlanView).not.toHaveBeenCalled();
    expect(fakeDb.statements().filter(s => /FROM roles/.test(s))).toEqual([]);   // not even a role lookup
  });

  it('a named Hiring Manager of the restricted role who is not listed gets the same 404 (not the 403 a persona rule would give)', async () => {
    restrict();
    const res = await api.get('/api/sourcing/plans/R0023', { as: 'hiring_manager' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Role not found' });
  });

  it('a listed user reads it', async () => {
    restrict();
    fakeDb.whenOne(/FROM roles WHERE id = \$1/, { id: 'R0023', status: 'Approved', hiring_manager_name: null });
    const res = await api.get('/api/sourcing/plans/R0023', { as: ALLOWED_USER });
    expect(res.status).toBe(200);
    expect(h.getPlanView).toHaveBeenCalledWith('R0023');
  });

  it('advice for a hidden role answers what an unknown role answers (advice: null), without calling the advisor', async () => {
    restrict();
    const unknown = await api.get('/api/sourcing/plans/R9999/advice', { as: 'hr_recruiter' });
    const hidden = await api.get('/api/sourcing/plans/R0023/advice', { as: 'hr_recruiter' });
    expect(unknown.body).toEqual({ enabled: true, advice: null });
    expect(hidden.body).toEqual(unknown.body);
    expect(h.getAdvice).toHaveBeenCalledTimes(1);                    // only the unknown id reached it
    expect(h.getAdvice).toHaveBeenCalledWith('R9999', expect.anything());
  });

  it('plan detail for a hidden role answers what an unknown role answers ({ detail: null })', async () => {
    restrict();
    const unknown = await api.get('/api/sourcing/plans/R9999/detail', { as: 'hr_recruiter' });
    const hidden = await api.get('/api/sourcing/plans/R0023/detail', { as: 'hr_recruiter' });
    expect(hidden.body).toEqual(unknown.body);
    expect(hidden.body).toEqual({ enabled: true, detail: null });
    expect(h.getPlanDetail).toHaveBeenCalledTimes(1);
    const listed = await api.get('/api/sourcing/plans/R0023/detail', { as: ALLOWED_USER });
    expect(listed.status).toBe(200);
    expect(h.getPlanDetail).toHaveBeenCalledWith('R0023');
  });
});

describe('the workspace, the queue and the cross-role reads leave the restricted role out in SQL', () => {
  it('GET /workspace passes the hidden ids to the service for every persona that is not listed (and [] for a listed one)', async () => {
    restrict();
    // The workspace service itself is exercised in services/sourcingWorkspace.restricted.test.ts; here only what the route hands it.
    const seen: unknown[] = [];
    fakeDb.when(/FROM sourcing_plans p JOIN roles r/, (_p, sql) => { seen.push(sql); return []; });
    for (const actor of [TEST_USERS.hr_recruiter, TEST_USERS.leadership, OTHER_ADMIN, TEST_USERS.hiring_manager]) {
      fakeDb.calls.length = 0;
      const res = await api.get('/api/sourcing/workspace', { as: actor });
      expect(res.status).toBe(200);
      const q = fakeDb.calls.find(c => /FROM sourcing_plans p JOIN roles r/.test(c.sql));
      expect(q, `workspace query for ${actor.persona}`).toBeDefined();
      expect(q!.sql).toContain('COALESCE(r.id::text, \'\') <> ALL($2::text[])');
      expect(q!.params[1]).toEqual(HIDDEN);
    }
    fakeDb.calls.length = 0;
    await api.get('/api/sourcing/workspace', { as: ALLOWED_USER });
    const own = fakeDb.calls.find(c => /FROM sourcing_plans p JOIN roles r/.test(c.sql))!;
    expect(own.sql).not.toContain('<> ALL(');
    expect(own.params).toHaveLength(1);
  });

  const queueStatements = () => fakeDb.calls.filter(c => /FROM sourcing_|FROM applications a/.test(c.sql) && !/FROM sourcing_settings/.test(c.sql));   // the six statements of the queue, not the settings read

  it('GET /queue: all six statements carry the predicate and the hidden ids, including the snoozed / blocked / active-plan counts and the volume rows', async () => {
    restrict();
    const res = await api.get('/api/sourcing/queue', { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    const calls = queueStatements();
    expect(calls).toHaveLength(6);
    for (const c of calls) {
      expect(c.sql).toMatch(/<> ALL\(\$\d::text\[\]\)/);
      expect(c.params.some(p => Array.isArray(p) && p.length === 1 && p[0] === 'R0023')).toBe(true);
    }
    const counts = calls.find(c => /count\(\*\) FILTER \(WHERE e\.status = 'snoozed'/.test(c.sql))!;
    expect(counts.sql).toContain(`FROM sourcing_plans p2 WHERE p2.status = 'active' AND COALESCE(p2.role_id::text, '') <> ALL($1::text[])`);
    expect(counts.sql).toMatch(/FROM sourcing_exceptions e WHERE COALESCE\(\(SELECT p3\.role_id FROM sourcing_plans p3 WHERE p3\.id = e\.plan_id\)::text, ''\) <> ALL\(\$1::text\[\]\)/);
    const volumeApps = calls.find(c => /FROM applications a/.test(c.sql))!;
    expect(volumeApps.sql).toContain(`AND COALESCE(r.id::text, '') <> ALL($2::text[])`);
  });

  it('GET /queue for a listed user, and with nothing restricted: no predicate, no hidden parameter', async () => {
    restrict();
    await api.get('/api/sourcing/queue', { as: ALLOWED_USER });
    clearRestrictedRoles();
    await api.get('/api/sourcing/queue', { as: 'hr_recruiter' });
    const calls = queueStatements();
    expect(calls).toHaveLength(12);
    for (const c of calls) {
      expect(c.sql).not.toContain('<> ALL(');
      expect(c.params.some(p => Array.isArray(p) && p.includes('R0023'))).toBe(false);
    }
  });

  it('GET /overview and /reminders hand the hidden ids to the service; a listed user gets []', async () => {
    restrict();
    await api.get('/api/sourcing/overview', { as: 'leadership' });
    await api.get('/api/sourcing/reminders', { as: 'hr_recruiter' });
    expect(h.getOverview).toHaveBeenLastCalledWith(expect.any(Date), HIDDEN);
    expect(h.getReminders).toHaveBeenLastCalledWith(expect.any(Date), HIDDEN);
    await api.get('/api/sourcing/overview', { as: ALLOWED_USER });
    await api.get('/api/sourcing/reminders', { as: ALLOWED_USER });
    expect(h.getOverview).toHaveBeenLastCalledWith(expect.any(Date), []);
    expect(h.getReminders).toHaveBeenLastCalledWith(expect.any(Date), []);
  });

  it('the outreach upload is given the hidden ids, so a hidden role id is rejected like an unknown one', async () => {
    restrict();
    await api.post('/api/sourcing/outreach/upload', { as: 'hr_recruiter', body: { csv: 'a,b', filename: 'x.csv' } });
    expect(h.uploadOutreach).toHaveBeenLastCalledWith('a,b', 'x.csv', expect.objectContaining({ userId: TEST_USERS.hr_recruiter.userId }), expect.any(Date), HIDDEN);
  });

  it('the company directory (list and one company) is given the hidden ids', async () => {
    restrict();
    await api.get('/api/sourcing/companies?role=R0023', { as: 'hr_recruiter' });
    expect(h.listCompanies).toHaveBeenLastCalledWith(expect.objectContaining({ role: 'R0023' }), expect.any(Date), HIDDEN);
    await api.get('/api/sourcing/companies/5', { as: 'hr_recruiter' });
    expect(h.getCompany).toHaveBeenLastCalledWith('5', expect.any(Date), HIDDEN);
  });
});

describe('the blocker owner of a restricted role must be on its allow-list', () => {
  const blocker = (owner: string | undefined) => ({ path: 'blocker', reason: 'waiting on finance', blocker_due: '2099-01-01', ...(owner ? { blocker_owner_user_id: owner } : {}) });
  const GARIMA = '11111111-1111-4111-8111-111111111111';
  const OUTSIDER = '22222222-2222-4222-8222-222222222222';

  it('naming someone who is not listed is refused (400) and nothing is resolved', async () => {
    setRestrictedRoles([{ id: 'R0023', allowed: [ALLOWED_USER.userId, GARIMA] }]);
    const res = await api.post('/api/sourcing/exceptions/9/resolve', { as: ALLOWED_USER, body: blocker(OUTSIDER) });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/access to this role/);
    expect(h.resolveException).not.toHaveBeenCalled();
  });

  it('naming a listed person, or nobody (the caller, who is listed), goes through; the check is case-insensitive', async () => {
    setRestrictedRoles([{ id: 'R0023', allowed: [ALLOWED_USER.userId, GARIMA] }]);
    h.resolveException.mockResolvedValue(undefined);
    expect((await api.post('/api/sourcing/exceptions/9/resolve', { as: ALLOWED_USER, body: blocker(GARIMA.toUpperCase()) })).status).toBe(200);
    expect((await api.post('/api/sourcing/exceptions/9/resolve', { as: ALLOWED_USER, body: blocker(undefined) })).status).toBe(200);
    expect(h.resolveException).toHaveBeenCalledTimes(2);
  });

  it('on an ordinary role any owner may be named, as before', async () => {
    setRestrictedRoles([{ id: 'R0023', allowed: [ALLOWED_USER.userId] }]);
    h.resolveException.mockResolvedValue(undefined);
    expect((await api.post('/api/sourcing/exceptions/90/resolve', { as: ALLOWED_USER, body: blocker(OUTSIDER) })).status).toBe(200);
  });
});

describe('failing closed', () => {
  it('when the restricted-roles lookup fails every sourcing route answers 503 and does nothing', async () => {
    fakeDb.failRestrictedLookup(true);
    invalidateRoleAccess();                                          // drop the 5 s cache so the failing lookup is really issued
    const res = await api.post('/api/sourcing/commitments/80/complete', { as: ALLOWED_USER, body: {} });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Could not verify role access' });
    expect(h.completeCommitment).not.toHaveBeenCalled();
    expect((await api.get('/api/sourcing/queue', { as: 'hr_recruiter' })).status).toBe(503);
    expect(fakeDb.untouched()).toBe(true);
  });
});
