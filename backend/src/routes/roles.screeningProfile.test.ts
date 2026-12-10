import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// roles.screening_profile switches the role-specific screening on. It is set by SQL only (like portfolio_review_kind / is_restricted): the role routes
// never name it, so no request body can turn the screening on or off for a role. Real router, real authenticate/require*; the database and the
// outside world are replaced.
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
vi.mock('../services/sourcingPlans.js', () => ({ onRoleSaved: vi.fn(async () => undefined) }));
vi.mock('../services/jdContent.js', () => ({ generateJdContent: vi.fn(async () => ({})) }));
vi.mock('../services/pdf/longFormJd.js', () => ({ renderLongFormJd: vi.fn(async () => Buffer.from('x')) }));
vi.mock('../services/pdf/socialJd.js', () => ({ renderSocialJd: vi.fn(async () => Buffer.from('x')) }));
vi.mock('../services/pdf/roleClosureSummary.js', () => ({ renderRoleClosureSummary: vi.fn(async () => Buffer.from('x')) }));
vi.mock('../services/driveService.js', () => ({ uploadJdPdf: vi.fn(async () => ({ fileId: 'f', webViewLink: 'https://drive.example.test/f' })) }));
vi.mock('../services/compBenchmark.js', () => ({ getCompBenchmark: vi.fn(async () => ({})) }));

import rolesRouter from './roles.js';
import { fakeDb } from '../test/fakeDb.js';
import { clearRestrictedRoles } from '../test/restrictedRoles.js';
import { ApiClient, TEST_JWT_SECRET, buildApp, setEnv } from '../test/routeHarness.js';

const api = new ApiClient(buildApp(app => app.use('/api/roles', rolesRouter)));
let restoreEnv: () => void = () => undefined;
const SQL = { role: /^SELECT \* FROM roles WHERE id = \$1$/, update: /^UPDATE roles SET (.+) WHERE id = \$(\d+) RETURNING \*$/, insertRole: /^INSERT INTO roles \(/ };
const ROW = { id: 'R0001', title: 'Quality Assurance Engineer', status: 'Draft', priority: 'P1', department: 'Sales', location: 'Mumbai', hiring_manager_name: 'Test Hiring Manager', num_openings: 1, jd_source: 'generated', recruitment_mode: ['LinkedIn'], screening_profile: null };

beforeAll(async () => { await api.start(); });
afterAll(async () => { await api.stop(); });
beforeEach(() => {
  fakeDb.reset(); clearRestrictedRoles();
  restoreEnv = setEnv({ JWT_SECRET: TEST_JWT_SECRET });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => { restoreEnv(); vi.restoreAllMocks(); });

describe('screening_profile can only be set by SQL', () => {
  it('POST /: a body carrying it creates an ordinary role - the INSERT never names it', async () => {
    fakeDb.when(SQL.insertRole, [{ ...ROW, id: 'R0099' }]);
    const res = await api.post('/api/roles', { as: 'super_admin', body: { title: 'Sneaky', priority: 'P1', screening_profile: 'b2b_sales_leader' } });
    expect(res.status).toBe(201);
    const insert = fakeDb.one(SQL.insertRole);
    expect(insert.sql).not.toMatch(/screening_profile/);
    expect(insert.params.flat(2)).not.toContain('b2b_sales_leader');
  });
  it('PATCH /: a body of only it is "No changes detected" and writes nothing', async () => {
    fakeDb.whenOne(SQL.role, ROW);
    fakeDb.when(/^SELECT hiring_manager_name FROM roles WHERE id=\$1$/, [ROW]);
    const res = await api.patch('/api/roles/R0001', { as: 'super_admin', body: { screening_profile: 'b2b_sales_leader' } });
    expect([res.status, res.body.message]).toEqual([200, 'No changes detected']);
    expect(fakeDb.writes()).toEqual([]);
  });
  it('PATCH /: next to a real edit it is still ignored', async () => {
    fakeDb.whenOne(SQL.role, ROW);
    fakeDb.when(/^SELECT hiring_manager_name FROM roles WHERE id=\$1$/, [ROW]);
    fakeDb.when(SQL.update, [{ ...ROW, title: 'Real edit' }]);
    fakeDb.when(/^SELECT name FROM users WHERE is_active = true$/, [{ name: 'Test Hiring Manager' }]);
    const res = await api.patch('/api/roles/R0001', { as: 'super_admin', body: { title: 'Real edit', screening_profile: 'b2b_sales_leader' } });
    expect(res.status).toBe(200);
    const update = fakeDb.one(SQL.update);
    expect(update.sql).toMatch(/^UPDATE roles SET title = \$1 WHERE id = \$2 RETURNING \*$/);
    expect(fakeDb.statements().some(s => /screening_profile/.test(s))).toBe(false);
  });
});
