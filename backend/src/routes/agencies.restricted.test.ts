import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Restricted roles on the agency totals: total_submitted and total_hired are aggregates over applications, so a restricted role's
// applications must not be counted for a caller who may not see that role. Real router, real authenticate(), database faked.
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());

import agenciesRouter from './agencies.js';
import { fakeDb } from '../test/fakeDb.js';
import { setRestrictedRoles, clearRestrictedRoles } from '../test/restrictedRoles.js';
import { ApiClient, TEST_JWT_SECRET, TEST_USERS, buildApp, setEnv } from '../test/routeHarness.js';
import { invalidateUserAccess } from '../middleware/auth.js';

const api = new ApiClient(buildApp(app => app.use('/api/agencies', agenciesRouter)));
let restoreEnv: () => void = () => undefined;
const HIDDEN = ['R0023'];

beforeAll(async () => { await api.start(); });
afterAll(async () => { await api.stop(); });
beforeEach(() => {
  fakeDb.reset(); invalidateUserAccess(); clearRestrictedRoles();
  restoreEnv = setEnv({ JWT_SECRET: TEST_JWT_SECRET });
});
afterEach(() => { restoreEnv(); clearRestrictedRoles(); });

const restrict = () => setRestrictedRoles([{ id: 'R0023', allowed: [TEST_USERS.super_admin.userId] }]);

describe('GET /api/agencies', () => {
  it('an unlisted caller: both counts leave the restricted role out (submitted in the JOIN, hired inside the EXISTS), one bound parameter', async () => {
    restrict();
    const res = await api.get('/api/agencies', { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    expect(fakeDb.calls).toHaveLength(1);
    const { sql, params } = fakeDb.calls[0];
    expect(sql).toContain(`LEFT JOIN applications app ON app.agency_id = a.id AND COALESCE(app.role_id, '') <> ALL($1::text[])`);
    expect(sql).toContain(`app2.stage IN ('Offer Accepted','Joined') AND COALESCE(app2.role_id, '') <> ALL($1::text[])`);
    expect(params).toEqual([HIDDEN]);
  });

  it('a listed user, and a world with nothing restricted: the original SQL with no parameters', async () => {
    restrict();
    await api.get('/api/agencies', { as: 'super_admin' });
    clearRestrictedRoles();
    await api.get('/api/agencies', { as: 'hr_recruiter' });
    for (const c of fakeDb.calls) {
      expect(c.sql).not.toContain('<> ALL(');
      expect(c.params).toEqual([]);
    }
    expect(fakeDb.calls).toHaveLength(2);
  });

  it('a leadership and a super_admin who are not listed are filtered like HR (persona never lifts it)', async () => {
    restrict();
    await api.get('/api/agencies', { as: 'leadership' });
    await api.get('/api/agencies', { as: { ...TEST_USERS.super_admin, userId: 'U9777' } });
    expect(fakeDb.calls.map(c => c.params)).toEqual([[HIDDEN], [HIDDEN]]);
  });
});

describe('GET /api/agencies/:id', () => {
  it('the hidden set is the parameter after the id, in the same two places', async () => {
    restrict();
    fakeDb.whenOne(/FROM agencies a/, { id: 'AGN001', name: 'Acme', total_submitted: '0', total_hired: '0' });
    const res = await api.get('/api/agencies/AGN001', { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    const { sql, params } = fakeDb.calls[0];
    expect(sql).toContain(`AND COALESCE(app.role_id, '') <> ALL($2::text[])`);
    expect(sql).toContain(`AND COALESCE(app2.role_id, '') <> ALL($2::text[])`);
    expect(params).toEqual(['AGN001', HIDDEN]);
  });

  it('unfiltered for a listed user', async () => {
    restrict();
    await api.get('/api/agencies/AGN001', { as: 'super_admin' });
    expect(fakeDb.calls[0].params).toEqual(['AGN001']);
    expect(fakeDb.calls[0].sql).not.toContain('<> ALL(');
  });
});
