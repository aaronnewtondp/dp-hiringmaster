import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Restricted roles (roles.is_restricted) on the dashboard: every aggregate, list and queue on /api/dashboard must leave out the
// restricted roles the CALLER is not on the allow-list of — whatever the persona — and must be byte-for-byte what it was for a
// caller who may see everything. The real router and the real authenticate() run; only the database (and the two compute-on-read
// engines, which are not what is tested) are replaced, so the assertions are on the SQL and the parameters the handler issued.
// (What Postgres does with that SQL is checked against a real database by hms-tests-final/tests/db/18-restricted-role.spec.ts.)

vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
vi.mock('../jobs/slaChecker.js', async importOriginal => ({ ...(await importOriginal<typeof import('../jobs/slaChecker.js')>()), runSlaCheck: vi.fn(async () => undefined) }));
vi.mock('../jobs/sourcingChecker.js', () => ({ maybeRunSourcingCheck: vi.fn(async () => undefined) }));

import dashboardRouter from './dashboard.js';
import { fakeDb } from '../test/fakeDb.js';
import { setRestrictedRoles, clearRestrictedRoles } from '../test/restrictedRoles.js';
import { ApiClient, TEST_JWT_SECRET, TEST_USERS, buildApp, setEnv, type Actor } from '../test/routeHarness.js';
import { invalidateUserAccess } from '../middleware/auth.js';

const api = new ApiClient(buildApp(app => app.use('/api/dashboard', dashboardRouter)));
let restoreEnv: () => void = () => undefined;

const HIDDEN = ['R0023'];
const ALLOWED_ACTOR = TEST_USERS.super_admin;     // on the allow-list in the "restricted" scenarios
const OTHERS = ['hr_recruiter', 'leadership', 'hiring_manager', 'super_admin'] as const;
const restrict = () => setRestrictedRoles([{ id: 'R0023', allowed: [ALLOWED_ACTOR.userId] }]);
const unlisted = (persona: typeof OTHERS[number]): Actor => persona === 'super_admin' ? { ...TEST_USERS.super_admin, userId: 'U9777' } : persona;

const hasHiddenParam = (params: unknown[]) => params.some(p => Array.isArray(p) && p.length === 1 && p[0] === 'R0023');

beforeAll(async () => { await api.start(); });
afterAll(async () => { await api.stop(); });
beforeEach(() => {
  fakeDb.reset();
  invalidateUserAccess();
  clearRestrictedRoles();
  restoreEnv = setEnv({ JWT_SECRET: TEST_JWT_SECRET, SOURCING_ENABLED: 'true' });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { restoreEnv(); clearRestrictedRoles(); vi.restoreAllMocks(); });

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('GET /api/dashboard — the master aggregates', () => {
  // Every statement of the handler other than the unmatched-candidates count (utils/unmatchedCandidates.ts, covered by its own tests)
  // and the Hiring Manager's own-roles lookup is built from the role filters, so each must carry the hidden set.
  const scoped = () => fakeDb.calls.filter(c => !/FROM users/.test(c.sql) && !/WITH latest AS/.test(c.sql) && !/SELECT id FROM roles WHERE .*hiring_manager_name/.test(c.sql));

  it.each(OTHERS)('an unlisted %s: every aggregate statement excludes the restricted role, in SQL, as a bound parameter', async persona => {
    restrict();
    fakeDb.when(/SELECT id FROM roles WHERE .*hiring_manager_name/, [{ id: 'R0023' }, { id: 'R0005' }]);
    const res = await api.get('/api/dashboard', { as: unlisted(persona) });
    expect(res.status).toBe(200);
    const stmts = scoped();
    expect(stmts.length).toBeGreaterThanOrEqual(13);                                     // the 14 parallel aggregates (the unmatched count is filtered out above)
    for (const c of stmts) {
      expect(hasHiddenParam(c.params), c.sql).toBe(true);
      expect(c.sql, c.sql).toMatch(/<> ALL\(\$\d+::text\[\]\)/);
    }
  });

  it('the Unmatched candidates count is handed the hidden set (a submission naming the restricted role must not count)', async () => {
    restrict();
    await api.get('/api/dashboard', { as: 'hr_recruiter' });
    expect(hasHiddenParam(fakeDb.one(/WITH latest AS/).params)).toBe(true);
    fakeDb.reset();
    await api.get('/api/dashboard', { as: ALLOWED_ACTOR });
    expect(fakeDb.one(/WITH latest AS/).params).toEqual([]);
  });

  it('a role-joined aggregate (role counts) filters r.id directly; an applications-only one filters through the roles subquery', async () => {
    restrict();
    await api.get('/api/dashboard', { as: 'hr_recruiter' });
    const roleCounts = fakeDb.one(/SELECT r\.priority, r\.status, COUNT\(\*\) as count FROM roles r/);
    expect(roleCounts.sql).toContain('AND r.id <> ALL($1::text[])');
    expect(roleCounts.params).toEqual([HIDDEN]);
    const candidates = fakeDb.one(/COUNT\(\*\) FILTER \(WHERE ai_fit_score >= 75\)/);
    expect(candidates.sql).toContain('role_id IN (SELECT id FROM roles r WHERE 1=1 AND r.id <> ALL($1::text[]))');
    expect(candidates.params).toEqual([HIDDEN]);
  });

  it('the SLA-breach rows (the KPI card AND the funnel snapshot) are filtered on the application\'s effective role', async () => {
    restrict();
    await api.get('/api/dashboard', { as: 'leadership' });
    const breach = fakeDb.one(/FROM pending_actions pa LEFT JOIN applications a ON a\.id = pa\.application_id WHERE pa\.resolved=false AND pa\.action_type = ANY\(\$1::text\[\]\)/);
    expect(breach.sql).toContain('COALESCE(a.role_id, pa.role_id) IN (SELECT id FROM roles r WHERE 1=1 AND r.id <> ALL($2::text[]))');
    expect(breach.params[1]).toEqual(HIDDEN);
  });

  it('the Founder Review count, the aging/low-pipeline roles and joining risk are filtered too', async () => {
    restrict();
    await api.get('/api/dashboard', { as: 'hr_recruiter' });
    expect(hasHiddenParam(fakeDb.one(/pa\.action_type='Founder Review'/).params)).toBe(true);
    expect(hasHiddenParam(fakeDb.one(/last_candidate_activity/).params)).toBe(true);
    expect(hasHiddenParam(fakeDb.one(/a\.stage = 'Offer Accepted'/).params)).toBe(true);
  });

  it('a listed user (the allow-list, not the persona) gets exactly the SQL of a world with no restricted role: no hidden parameter anywhere', async () => {
    restrict();
    const res = await api.get('/api/dashboard', { as: ALLOWED_ACTOR });
    expect(res.status).toBe(200);
    for (const c of fakeDb.calls) {
      expect(JSON.stringify(c.params), c.sql).not.toContain('R0023');
      expect(c.sql).not.toMatch(/<> ALL\(\$\d+::text\[\]\)/);
    }
  });

  it('with no restricted role at all, nothing is filtered for anyone', async () => {
    await api.get('/api/dashboard', { as: 'hr_recruiter' });
    for (const c of fakeDb.calls) expect(c.sql).not.toMatch(/<> ALL\(\$\d+::text\[\]\)/);
  });

  it('a Hiring Manager named on the restricted role but not on its allow-list: it drops out of their own-role lock too', async () => {
    restrict();
    fakeDb.when(/SELECT id FROM roles WHERE .*hiring_manager_name/, [{ id: 'R0023' }, { id: 'R0005' }]);
    await api.get('/api/dashboard', { as: 'hiring_manager' });
    const roleCounts = fakeDb.one(/SELECT r\.priority, r\.status, COUNT\(\*\) as count FROM roles r/);
    expect(roleCounts.params[0]).toEqual(['R0005']);          // locked to their remaining role ...
    expect(roleCounts.params[1]).toEqual(HIDDEN);              // ... and the hidden set is still applied on top
  });

  it('a Hiring Manager whose ONLY role is the restricted one is locked to nothing (sentinel), not to everything', async () => {
    restrict();
    fakeDb.when(/SELECT id FROM roles WHERE .*hiring_manager_name/, [{ id: 'R0023' }]);
    await api.get('/api/dashboard', { as: 'hiring_manager' });
    expect(fakeDb.one(/SELECT r\.priority, r\.status, COUNT\(\*\) as count FROM roles r/).params[0]).toEqual(['__no_roles_owned__']);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('GET /api/dashboard/funnel-snapshot and /sla-by-role', () => {
  it.each(['/api/dashboard/funnel-snapshot', '/api/dashboard/sla-by-role'])('%s filters the breach rows for an unlisted caller', async path => {
    restrict();
    const res = await api.get(path, { as: ALLOWED_ACTOR });           // the listed user: nothing is hidden from it ...
    expect(res.status).toBe(200);
    expect(hasHiddenParam(fakeDb.one(/FROM pending_actions pa/).params)).toBe(false);
    // ... and everyone else is filtered
    fakeDb.reset();
    const other = await api.get(path, { as: 'hr_recruiter' });
    expect(other.status).toBe(200);
    const breach = fakeDb.one(/FROM pending_actions pa/);
    expect(breach.sql).toContain('COALESCE(a.role_id, pa.role_id) IN (SELECT id FROM roles r WHERE 1=1 AND r.id <> ALL($2::text[]))');
    expect(breach.params[1]).toEqual(HIDDEN);
  });

  it('a breach on a hidden role never reaches the role-metadata lookup of /sla-by-role (it is built from the filtered rows)', async () => {
    restrict();
    fakeDb.when(/FROM pending_actions pa/, [
      { id: 1, action_type: 'Idle Candidate', owner_type: 'HR / Recruiter', hours_overdue: 5, application_id: 'A1', candidate_name: 'X', role_title: 'Open Role',
        pa_role_id: 'R0005', current_stage: 'Interview Round 1', candidate_id: 'C1', responsible_person: null, effective_role_id: 'R0005' },
    ]);
    fakeDb.when(/SELECT id, title, status, priority, hiring_manager_name FROM roles WHERE id = ANY/, [{ id: 'R0005', title: 'Open Role', status: 'Live – Sourcing', priority: 'P1', hiring_manager_name: null }]);
    const res = await api.get('/api/dashboard/sla-by-role', { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    expect(fakeDb.one(/SELECT id, title, status, priority, hiring_manager_name FROM roles WHERE id = ANY/).params).toEqual([['R0005']]);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('GET /api/dashboard/sourcing', () => {
  it('every sourcing statement is scoped through the roles subquery with the hidden set, for an unlisted caller', async () => {
    restrict();
    const res = await api.get('/api/dashboard/sourcing', { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    const sourcing = fakeDb.calls.filter(c => (/sourcing_/.test(c.sql) || /FROM roles r WHERE r\.status/.test(c.sql)) && !/sourcing_settings/.test(c.sql));
    expect(sourcing.length).toBeGreaterThanOrEqual(5);
    for (const c of sourcing) {
      expect(c.sql, c.sql).toContain('r.id IN (SELECT id FROM roles r WHERE 1=1 AND r.id <> ALL($1::text[]))');
      expect(c.params[0]).toEqual(HIDDEN);
    }
  });

  it('a listed user\'s sourcing section is unscoped', async () => {
    restrict();
    await api.get('/api/dashboard/sourcing', { as: ALLOWED_ACTOR });
    for (const c of fakeDb.calls.filter(x => /sourcing_/.test(x.sql) && !/sourcing_settings/.test(x.sql))) expect(c.sql).not.toContain('<> ALL(');
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('GET /api/dashboard/pending', () => {
  const VISIBLE = `AND NOT (COALESCE(a.role_id, pa.role_id, '') = ANY($1::text[]))`;
  const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

  it.each(['hr_recruiter', 'super_admin'] as const)('an unlisted %s: one statement, the NULL-safe visibility test on the application\'s role (else the row\'s own) BEFORE the LIMIT', async persona => {
    restrict();
    const res = await api.get('/api/dashboard/pending', { as: unlisted(persona) });
    expect(res.status).toBe(200);
    expect(fakeDb.calls).toHaveLength(1);
    expect(fakeDb.calls[0].sql).toBe(collapse(`SELECT pa.*, a.candidate_id FROM pending_actions pa LEFT JOIN applications a ON a.id = pa.application_id WHERE pa.resolved=false ${VISIBLE} ORDER BY pa.priority_level DESC, pa.created_at ASC LIMIT 100`));
    expect(fakeDb.calls[0].params).toEqual([HIDDEN]);
  });

  it('a Hiring Manager: the hidden set is the parameter AFTER their name', async () => {
    restrict();
    await api.get('/api/dashboard/pending', { as: 'hiring_manager' });
    const q = fakeDb.calls[0];
    expect(q.sql).toContain(`position(lower(trim($1)) IN lower(coalesce(responsible_person,''))) > 0 AND NOT (COALESCE(a.role_id, pa.role_id, '') = ANY($2::text[])) ORDER BY`);
    expect(q.params).toEqual([TEST_USERS.hiring_manager.name, HIDDEN]);
  });

  it('a Leadership user: the Leadership window is filtered, and a restricted role they are named on (not on its list) is NOT in hm_roles', async () => {
    restrict();
    fakeDb.whenOne(/^SELECT name FROM users WHERE id = \$1$/, { name: 'Test Leader' });
    // The database applies `id <> ALL($2)` itself, so a role the caller may not see never comes back: the fake answers as that database would.
    fakeDb.when(/^SELECT id, title FROM roles WHERE/, (params) => (params[1] as string[] | undefined)?.includes('R0023') ? [{ id: 'R0007', title: 'Other role' }] : [{ id: 'R0023', title: 'VP - B2B Sales' }, { id: 'R0007', title: 'Other role' }]);
    const res = await api.get('/api/dashboard/pending', { as: 'leadership' });
    expect(res.status).toBe(200);
    const hmRoles = fakeDb.one(/^SELECT id, title FROM roles WHERE/);
    expect(hmRoles.sql).toMatch(/ AND COALESCE\(id::text, ''\) <> ALL\(\$2::text\[\]\) ORDER BY title$/);
    expect(hmRoles.params).toEqual(['Test Leader', HIDDEN]);
    expect(res.body.hm_roles).toEqual([{ id: 'R0007', title: 'Other role' }]);
    const queues = fakeDb.find(/FROM pending_actions pa/);
    expect(queues).toHaveLength(2);                                                    // Leadership window + the HM window for R0007 only
    const own = queues.find(q => /owner_type='Leadership/.test(q.sql))!;
    expect(own.params).toEqual([HIDDEN]);
    const hm = queues.find(q => /owner_type='Hiring Manager'/.test(q.sql))!;
    expect(hm.params).toEqual(['Test Leader', ['R0007'], HIDDEN]);
    expect(hm.sql).toContain(`AND NOT (COALESCE(a.role_id, pa.role_id, '') = ANY($3::text[]))`);
  });

  it('a Leadership user who is the named HM of ONLY the restricted role (not listed) gets no Hiring Manager window at all', async () => {
    restrict();
    fakeDb.whenOne(/^SELECT name FROM users WHERE id = \$1$/, { name: 'Test Leader' });
    fakeDb.when(/^SELECT id, title FROM roles WHERE/, []);
    const res = await api.get('/api/dashboard/pending', { as: 'leadership' });
    expect(res.body.hm_roles).toEqual([]);
    expect(fakeDb.find(/owner_type='Hiring Manager'/)).toEqual([]);
  });

  it('a listed user\'s queue is exactly the unfiltered one (same SQL, no parameters)', async () => {
    restrict();
    await api.get('/api/dashboard/pending', { as: ALLOWED_ACTOR });
    expect(fakeDb.calls).toHaveLength(1);
    expect(fakeDb.calls[0].sql).toBe(collapse('SELECT pa.*, a.candidate_id FROM pending_actions pa LEFT JOIN applications a ON a.id = pa.application_id WHERE pa.resolved=false ORDER BY pa.priority_level DESC, pa.created_at ASC LIMIT 100'));
    expect(fakeDb.calls[0].params).toEqual([]);
  });

  it('a failing restricted-roles lookup fails closed: 503, and the queue is never read', async () => {
    fakeDb.failRestrictedLookup(true);
    const res = await api.get('/api/dashboard/pending', { as: 'hr_recruiter' });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Could not verify role access' });
    expect(fakeDb.calls).toEqual([]);
  });
});
