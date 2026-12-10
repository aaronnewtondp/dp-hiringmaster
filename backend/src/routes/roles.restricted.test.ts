import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Restricted roles on /api/roles (roles.is_restricted + the role_access allow-list). A role the caller is not on the allow-list of is
// invisible: every :id route answers EXACTLY what a nonexistent id answers (same status, same body, nothing written, no Claude call,
// no Drive upload), whatever the persona (HR, Leadership, Hiring Manager, a Super Admin who is not listed); the list, its counts and the
// filter-options dropdowns leave it out; nothing in a request can set the flag or the list; and the JD files of a restricted role are
// shared with the allow-list only. The real router, authenticate() and require* run; the database (src/test/fakeDb.ts), JD content,
// PDF rendering and Drive are replaced.

const h = vi.hoisted(() => ({
  onRoleSaved: vi.fn(),
  generateJdContent: vi.fn(),
  renderLongFormJd: vi.fn(),
  renderSocialJd: vi.fn(),
  renderRoleClosureSummary: vi.fn(),
  uploadJdPdf: vi.fn(),
  getCompBenchmark: vi.fn(),
}));
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
vi.mock('../services/sourcingPlans.js', () => ({ onRoleSaved: h.onRoleSaved }));
vi.mock('../services/jdContent.js', () => ({ generateJdContent: h.generateJdContent }));
vi.mock('../services/pdf/longFormJd.js', () => ({ renderLongFormJd: h.renderLongFormJd }));
vi.mock('../services/pdf/socialJd.js', () => ({ renderSocialJd: h.renderSocialJd }));
vi.mock('../services/pdf/roleClosureSummary.js', () => ({ renderRoleClosureSummary: h.renderRoleClosureSummary }));
vi.mock('../services/driveService.js', () => ({ uploadJdPdf: h.uploadJdPdf }));
vi.mock('../services/compBenchmark.js', () => ({ getCompBenchmark: h.getCompBenchmark }));

import rolesRouter, { HR_ONLY_ID_ROUTES } from './roles.js';
import { requireHR } from '../middleware/auth.js';
import { fakeDb } from '../test/fakeDb.js';
import { setRestrictedRoles, clearRestrictedRoles } from '../test/restrictedRoles.js';
import { ApiClient, ALL_PERSONAS, TEST_JWT_SECRET, TEST_USERS, buildApp, setEnv, type Actor } from '../test/routeHarness.js';
import type { JwtPayload } from '../types/index.js';

const api = new ApiClient(buildApp(app => app.use('/api/roles', rolesRouter)));
let restoreEnv: () => void = () => undefined;

const HIDDEN = 'R0023';
const OPEN = 'R0001';
const MISSING = 'R7777';

/** Allowed on R0023: the seeded Super Admin. A different Super Admin, and every other persona, is not. */
const ALLOWED: JwtPayload = TEST_USERS.super_admin;
const UNLISTED_SUPER_ADMIN: JwtPayload = { userId: 'U9010', email: 'other.admin@example.test', name: 'Other Admin', persona: 'super_admin' };
const OUTSIDERS: Array<[string, Actor]> = [
  ['hr_recruiter', 'hr_recruiter'],
  ['leadership', 'leadership'],
  ['hiring_manager (named on the role)', 'hiring_manager'],
  ['super_admin who is not on the list', UNLISTED_SUPER_ADMIN],
];

const roleRow = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, title: id === HIDDEN ? 'VP - B2B Sales' : 'Quality Assurance Engineer', status: 'Draft', priority: 'P1', department: 'Sales', location: 'Mumbai',
  hiring_manager_name: 'Test Hiring Manager', ctc_band: '90-120 LPA', num_openings: 1, jd_drive_link: null, jd_source: 'generated',
  start_date: null, target_closure_date: null, recruitment_mode: ['LinkedIn'], is_restricted: id === HIDDEN, ...extra,
});

const SQL = {
  role: /^SELECT \* FROM roles WHERE id = \$1$/,
  roleHm: /^SELECT hiring_manager_name FROM roles WHERE id=\$1$/,
  update: /^UPDATE roles SET (.+) WHERE id = \$(\d+) RETURNING \*$/,
  list: /FROM roles r LEFT JOIN applications a ON a\.role_id = r\.id/,
  modes: /SELECT DISTINCT unnest\(recruitment_mode\)/,
  filterRoles: /SELECT id, title, COALESCE\(portfolio_analysis_enabled/,
  allowList: /^SELECT u\.email FROM role_access ra JOIN users u ON u\.id = ra\.user_id WHERE ra\.role_id = \$1/,
  insertRole: /^INSERT INTO roles \(/,
  jdLinks: /^UPDATE roles SET jd_drive_link=/,
};

/** Make every lookup of a role answer with this row (and the UPDATE with the row as it would be left). */
function programRole(row: Record<string, unknown>) {
  fakeDb.whenOne(SQL.role, row);
  fakeDb.whenOne(SQL.roleHm, row);
  fakeDb.when(SQL.update, (params, sql) => {
    const set = SQL.update.exec(sql)![1];
    const changed: Record<string, unknown> = {};
    set.split(', ').forEach(pair => { const m = /^(\w+) = \$(\d+)$/.exec(pair)!; changed[m[1]] = params[Number(m[2]) - 1]; });
    return [{ ...row, ...changed }];
  });
  fakeDb.when(/^SELECT name FROM users WHERE is_active = true$/, [{ name: 'Test Hiring Manager' }]);
}

beforeAll(async () => { await api.start(); });
afterAll(async () => { await api.stop(); });
beforeEach(() => {
  fakeDb.reset();
  clearRestrictedRoles();
  setRestrictedRoles([{ id: HIDDEN, allowed: [ALLOWED.userId] }]);
  h.onRoleSaved.mockReset().mockResolvedValue(undefined);
  h.generateJdContent.mockReset().mockResolvedValue({ summary: 'content' });
  h.renderLongFormJd.mockReset().mockResolvedValue(Buffer.from('long'));
  h.renderSocialJd.mockReset().mockResolvedValue(Buffer.from('social'));
  h.renderRoleClosureSummary.mockReset().mockResolvedValue(Buffer.from('pdf'));
  h.getCompBenchmark.mockReset().mockResolvedValue({ source: 'internal' });
  h.uploadJdPdf.mockReset().mockImplementation(async (_buf: Buffer, name: string) => ({ fileId: name, webViewLink: `https://drive.example.test/${name}` }));
  restoreEnv = setEnv({ JWT_SECRET: TEST_JWT_SECRET, DRIVE_JD_FOLDER_ID: 'folder-for-tests', DRIVE_RESTRICTED_JD_FOLDER_ID: undefined });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => { restoreEnv(); clearRestrictedRoles(); vi.restoreAllMocks(); });

// Every route of the router that takes an :id, with a body where it writes.
const ID_ROUTES: Array<{ label: string; method: 'get' | 'post' | 'patch' | 'delete'; suffix: string; body?: Record<string, unknown> }> = [
  { label: 'GET /:id', method: 'get', suffix: '' },
  { label: 'PATCH /:id', method: 'patch', suffix: '', body: { title: 'Renamed', status: 'Approved' } },
  { label: 'DELETE /:id', method: 'delete', suffix: '' },
  { label: 'POST /:id/regenerate-jd', method: 'post', suffix: '/regenerate-jd' },
  { label: 'POST /:id/rerender-jd', method: 'post', suffix: '/rerender-jd' },
  { label: 'GET /:id/edit-log', method: 'get', suffix: '/edit-log' },
  { label: 'GET /:id/activity', method: 'get', suffix: '/activity' },
  { label: 'GET /:id/pipeline', method: 'get', suffix: '/pipeline' },
  { label: 'GET /:id/comp-benchmark', method: 'get', suffix: '/comp-benchmark' },
  { label: 'GET /:id/closure-summary.pdf', method: 'get', suffix: '/closure-summary.pdf' },
];
const call = (r: (typeof ID_ROUTES)[number], as: Actor, id: string) => api[r.method](`/api/roles/${id}${r.suffix}`, { as, body: r.body });

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('the route table', () => {
  type Layer = { route?: { path: string; stack: Array<{ handle: unknown; method?: string }>; methods: Record<string, boolean> } };
  const layers = ((rolesRouter as unknown as { stack: Layer[] }).stack).filter(l => l.route);

  it('every route with an :id has been exercised here, and the only parameter any route takes is "id" (router.param guards that name)', () => {
    const idRoutes = layers.filter(l => l.route!.path.includes(':'));
    const found = idRoutes.flatMap(l => Object.keys(l.route!.methods).map(m => `${m.toUpperCase()} ${l.route!.path}`)).sort();
    expect(found).toEqual(ID_ROUTES.map(r => r.label).sort());
    for (const l of idRoutes) expect([l.route!.path, l.route!.path.match(/:\w+/g)]).toEqual([l.route!.path, [':id']]);
  });

  it('HR_ONLY_ID_ROUTES is exactly the :id routes that run requireHR (a hidden id must answer a non-HR caller what a missing one does: that 403)', () => {
    const gated = layers
      .filter(l => l.route!.path.includes(':id') && l.route!.stack.some(s => s.handle === requireHR))
      .flatMap(l => Object.keys(l.route!.methods).map(m => `${m.toUpperCase()} ${l.route!.path}`))
      .sort();
    expect(gated).toEqual([...HR_ONLY_ID_ROUTES].sort());
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('a role the caller is not on the allow-list of is indistinguishable from a role that does not exist', () => {
  for (const route of ID_ROUTES) {
    for (const [label, actor] of OUTSIDERS) {
      it(`${route.label} as ${label}: same status and body for ${HIDDEN} (it exists) as for ${MISSING} (it does not); nothing written, nothing generated or uploaded`, async () => {
        // the missing id: the database has nothing
        const missing = await call(route, actor, MISSING);
        fakeDb.reset(); setRestrictedRoles([{ id: HIDDEN, allowed: [ALLOWED.userId] }]);
        // the hidden id: the database WOULD answer with the row (so only the guard can be what stops it)
        programRole(roleRow(HIDDEN, { status: 'Closed – Filled' }));
        const hidden = await call(route, actor, HIDDEN);
        expect([route.label, hidden.status, hidden.body]).toEqual([route.label, missing.status, missing.body]);
        expect([200, 400].includes(hidden.status)).toBe(false);
        expect(fakeDb.calls).toEqual([]);                    // the guard answers before ANY statement, so no side effect and no timing difference
        expect(h.generateJdContent).not.toHaveBeenCalled();
        expect(h.uploadJdPdf).not.toHaveBeenCalled();
        expect(h.onRoleSaved).not.toHaveBeenCalled();
        expect(h.getCompBenchmark).not.toHaveBeenCalled();
        expect(h.renderRoleClosureSummary).not.toHaveBeenCalled();
      });
    }
  }

  it('the body is the standard one: 404 {"error":"Role not found"} (never 403, never 401) for an HR-tier caller on every route', async () => {
    programRole(roleRow(HIDDEN));
    for (const route of ID_ROUTES) {
      for (const actor of ['hr_recruiter', 'leadership', UNLISTED_SUPER_ADMIN] as Actor[]) {
        const res = await call(route, actor, HIDDEN);
        expect([route.label, res.status, res.body]).toEqual([route.label, 404, { error: 'Role not found' }]);
      }
    }
  });

  it('a non-HR caller on an HR-only route gets the 403 a missing id gets (so the 404 elsewhere does not become an existence test)', async () => {
    programRole(roleRow(HIDDEN));
    for (const label of HR_ONLY_ID_ROUTES) {
      const route = ID_ROUTES.find(r => r.label === label)!;
      const res = await call(route, 'hiring_manager', HIDDEN);
      expect([label, res.status, res.body]).toEqual([label, 403, { error: 'HR access required' }]);
    }
  });

  it('an anonymous request is still 401 before anything else, on a hidden id too', async () => {
    programRole(roleRow(HIDDEN));
    for (const route of ID_ROUTES) {
      const res = await call(route, null, HIDDEN);
      expect([route.label, res.status]).toEqual([route.label, 401]);
    }
  });

  it('a role id spelled with percent-escapes is the same id to the guard (Express decodes it first)', async () => {
    programRole(roleRow(HIDDEN));
    const res = await api.get('/api/roles/%52%30%30%32%33', { as: 'hr_recruiter' });
    expect([res.status, res.body]).toEqual([404, { error: 'Role not found' }]);
  });

  it('the restricted-roles lookup failing fails closed: 503 on every route, never the role', async () => {
    fakeDb.failRestrictedLookup(true);   // beforeEach already dropped the service's 5 s cache, so the next request really asks
    programRole(roleRow(OPEN, { is_restricted: false }));
    const res = await api.get(`/api/roles/${OPEN}`, { as: 'super_admin' });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Could not verify role access' });
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('an allow-listed user, and an ordinary role, work as before', () => {
  it('the allow-listed Super Admin reads, edits and lists the restricted role', async () => {
    programRole(roleRow(HIDDEN));
    const get = await api.get(`/api/roles/${HIDDEN}`, { as: ALLOWED });
    expect([get.status, get.body.role.id]).toEqual([200, HIDDEN]);
    for (const suffix of ['/edit-log', '/activity', '/pipeline']) {
      const res = await api.get(`/api/roles/${HIDDEN}${suffix}`, { as: ALLOWED });
      expect([suffix, res.status]).toEqual([suffix, 200]);
    }
    const patch = await api.patch(`/api/roles/${HIDDEN}`, { as: ALLOWED, body: { title: 'VP - B2B Sales (India)' } });
    expect([patch.status, patch.body.role.title]).toEqual([200, 'VP - B2B Sales (India)']);
    expect(fakeDb.find(SQL.update)).toHaveLength(1);
  });

  it.each(ALL_PERSONAS)('%s still reads an unrestricted role (R0001) — hiding R0023 changes nothing else', async persona => {
    programRole(roleRow(OPEN));
    const res = await api.get(`/api/roles/${OPEN}`, { as: persona });
    expect([res.status, res.body.role.id]).toEqual([200, OPEN]);
  });

  it('a role that does not exist is 404 on edit-log, activity and pipeline too (they used to answer an empty list, which a hidden role must not stand out from)', async () => {
    for (const suffix of ['/edit-log', '/activity', '/pipeline']) {
      const res = await api.get(`/api/roles/${MISSING}${suffix}`, { as: 'hr_recruiter' });
      expect([suffix, res.status, res.body]).toEqual([suffix, 404, { error: 'Role not found' }]);
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('GET / — the list and its counts', () => {
  it.each(OUTSIDERS)('%s: the statement excludes the hidden roles with ONE bound text[] parameter, so no group (and no count) can include them', async (_label, actor) => {
    fakeDb.when(SQL.list, [roleRow(OPEN)]);
    const res = await api.get('/api/roles', { as: actor });
    expect(res.status).toBe(200);
    const q = fakeDb.one(SQL.list);
    expect(q.sql).toContain('r.id <> ALL($1::text[])');
    expect(q.params).toEqual([[HIDDEN]]);
    // the counts are aggregates of the joined applications of the roles that survive the WHERE: nothing of R0023 is joined in
    expect(q.sql.indexOf('r.id <> ALL($1::text[])')).toBeLessThan(q.sql.indexOf('GROUP BY'));
  });

  it('the hidden predicate stays when the caller also filters (including by the hidden role itself) and the other parameters follow it', async () => {
    fakeDb.when(SQL.list, []);
    await api.get(`/api/roles?role_id=${HIDDEN}&priority=P1`, { as: 'hr_recruiter' });
    const q = fakeDb.one(SQL.list);
    expect(q.sql).toContain('r.id <> ALL(');
    expect(q.params.flat()).toContain(HIDDEN);
    // the hidden set is the server's own and never comes from the query string
    await api.get('/api/roles?hiddenRoleIds=R0001', { as: ALLOWED });
    expect(fakeDb.find(SQL.list).at(-1)!.sql).not.toContain('<> ALL');
  });

  it('a hiring manager is NOT locked to their own roles by this (the Roles page has always listed every role for them): only the hidden predicate is added', async () => {
    fakeDb.when(SQL.list, [roleRow(OPEN)]);
    await api.get('/api/roles', { as: 'hiring_manager' });
    const q = fakeDb.one(SQL.list);
    expect(q.sql).not.toContain('r.id = ANY(');
    expect(q.params).toEqual([[HIDDEN]]);
    expect(fakeDb.find(/FROM roles WHERE/)).toEqual([]);
  });

  it('the allow-listed user gets the SQL it always had: no predicate, no parameter', async () => {
    fakeDb.when(SQL.list, [roleRow(OPEN), roleRow(HIDDEN)]);
    const res = await api.get('/api/roles', { as: ALLOWED });
    expect(res.body.roles.map((r: { id: string }) => r.id)).toEqual([OPEN, HIDDEN]);
    const q = fakeDb.one(SQL.list);
    expect(q.sql).not.toContain('<> ALL');
    expect(q.params).toEqual([]);
  });

  it('nothing restricted at all: no predicate and no parameter for anyone', async () => {
    clearRestrictedRoles();
    fakeDb.when(SQL.list, []);
    await api.get('/api/roles', { as: 'hr_recruiter' });
    const q = fakeDb.one(SQL.list);
    expect(q.sql).not.toContain('<> ALL');
    expect(q.params).toEqual([]);
  });
});

describe('GET /filter-options — both queries', () => {
  it.each(OUTSIDERS)('%s: the Recruitment Mode list AND the Role dropdown leave the hidden role out (a title, or a mode only it uses, would give it away)', async (_label, actor) => {
    fakeDb.when(SQL.modes, [{ mode: 'LinkedIn' }]);
    fakeDb.when(SQL.filterRoles, [{ id: OPEN, title: 'QA', portfolio_analysis_enabled: false, portfolio_review_kind: 'design_portfolio' }]);
    const res = await api.get('/api/roles/filter-options', { as: actor });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ recruitment_modes: ['LinkedIn'], roles: [{ id: OPEN, title: 'QA', portfolio_analysis_enabled: false, portfolio_review_kind: 'design_portfolio' }] });
    for (const pattern of [SQL.modes, SQL.filterRoles]) {
      const q = fakeDb.one(pattern);
      expect([String(pattern), q.sql]).toEqual([String(pattern), expect.stringContaining("AND COALESCE(id::text, '') <> ALL($1::text[])")]);
      expect(q.params).toEqual([[HIDDEN]]);
    }
    expect(fakeDb.one(SQL.modes).sql).toMatch(/WHERE recruitment_mode IS NOT NULL AND COALESCE\(id::text, ''\) <> ALL\(\$1::text\[\]\) ORDER BY mode$/);
    expect(fakeDb.one(SQL.filterRoles).sql).toMatch(/NOT IN \('Closed – Filled','Closed – Cancelled'\) AND COALESCE\(id::text, ''\) <> ALL\(\$1::text\[\]\) ORDER BY title$/);
  });

  it('the allow-listed user (and a request with nothing restricted) gets the unfiltered statements', async () => {
    await api.get('/api/roles/filter-options', { as: ALLOWED });
    for (const pattern of [SQL.modes, SQL.filterRoles]) {
      const q = fakeDb.one(pattern);
      expect(q.sql).not.toContain('<> ALL');
      expect(q.params).toEqual([]);
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('the flag and the list can only be set by SQL', () => {
  it('POST /: a body carrying is_restricted, role_access or an allow-list creates an ordinary role — the INSERT never names them', async () => {
    fakeDb.when(SQL.insertRole, [roleRow('R0099', { is_restricted: false })]);
    const res = await api.post('/api/roles', {
      as: 'super_admin',
      body: { title: 'Sneaky', priority: 'P1', is_restricted: true, role_access: ['U7777'], allowed_user_ids: ['U7777'], allowed_emails: ['x@example.test'] },
    });
    expect(res.status).toBe(201);
    const insert = fakeDb.one(SQL.insertRole);
    expect(insert.sql).not.toMatch(/restricted|role_access/i);
    expect(insert.params).toHaveLength(22);                // the same 22 columns as without the extra keys
    expect(insert.params.flat(2)).not.toContain('U7777');
    expect(fakeDb.statements().some(s => /role_access/i.test(s))).toBe(false);
  });

  it('PATCH /: is_restricted and the list are not editable fields — a body of only those is "No changes detected" and writes nothing', async () => {
    programRole(roleRow(OPEN, { is_restricted: false }));
    const res = await api.patch(`/api/roles/${OPEN}`, { as: 'super_admin', body: { is_restricted: true, role_access: [ALLOWED.userId], allowed_user_ids: [ALLOWED.userId], restricted: true } });
    expect([res.status, res.body.message]).toEqual([200, 'No changes detected']);
    expect(fakeDb.writes()).toEqual([]);
  });

  it('PATCH /: next to a real edit they are still ignored — the UPDATE sets only the real field', async () => {
    programRole(roleRow(OPEN, { is_restricted: false }));
    const res = await api.patch(`/api/roles/${OPEN}`, { as: 'super_admin', body: { title: 'Real edit', is_restricted: true, role_access: [ALLOWED.userId] } });
    expect(res.status).toBe(200);
    const update = fakeDb.one(SQL.update);
    expect(update.sql).toMatch(/^UPDATE roles SET title = \$1 WHERE id = \$2 RETURNING \*$/);
    expect(update.params).toEqual(['Real edit', OPEN]);
    expect(fakeDb.statements().some(s => /role_access|is_restricted/i.test(s))).toBe(false);
    expect(res.body.role.is_restricted).toBe(false);
  });

  it('PATCH on an already restricted role cannot un-restrict it either', async () => {
    programRole(roleRow(HIDDEN));
    const res = await api.patch(`/api/roles/${HIDDEN}`, { as: ALLOWED, body: { is_restricted: false } });
    expect([res.status, res.body.message]).toEqual([200, 'No changes detected']);
    expect(fakeDb.writes()).toEqual([]);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('JD generation for a restricted role', () => {
  const ALLOWED_EMAILS = [{ email: 'aaron@example.test' }, { email: 'mansi@example.test' }];
  const approve = (as: Actor = ALLOWED) => api.patch(`/api/roles/${HIDDEN}`, { as, body: { status: 'Approved' } });

  it('on Approve: both PDFs are uploaded with restrictedEmails = the allow-listed users\' addresses (so no domain-wide reader permission) and a name without the role title', async () => {
    programRole(roleRow(HIDDEN));
    fakeDb.when(SQL.allowList, ALLOWED_EMAILS);
    const res = await approve();
    expect([res.status, res.body.jdGeneration]).toEqual([200, { generated: true }]);
    expect(h.uploadJdPdf).toHaveBeenCalledTimes(2);
    const names = h.uploadJdPdf.mock.calls.map(c => c[1]).sort();
    expect(names).toEqual([`DP_JD_${HIDDEN}.pdf`, `Social_${HIDDEN}.pdf`]);
    for (const n of names) expect(n).not.toMatch(/B2B|Sales|VP/i);
    for (const call of h.uploadJdPdf.mock.calls) {
      expect(call[2]).toBe('folder-for-tests');
      expect(call[3]).toEqual({ restrictedEmails: ['aaron@example.test', 'mansi@example.test'] });
    }
    const lookup = fakeDb.one(SQL.allowList);
    expect(lookup.params).toEqual([HIDDEN]);
    expect(lookup.sql).toContain('u.is_active = true');
    expect(fakeDb.find(SQL.jdLinks)).toHaveLength(1);
  });

  it('DRIVE_RESTRICTED_JD_FOLDER_ID, when set, is the folder (a folder of its own keeps the file out of the shared JD folder)', async () => {
    restoreEnv(); restoreEnv = setEnv({ JWT_SECRET: TEST_JWT_SECRET, DRIVE_JD_FOLDER_ID: 'folder-for-tests', DRIVE_RESTRICTED_JD_FOLDER_ID: 'restricted-folder' });
    programRole(roleRow(HIDDEN));
    fakeDb.when(SQL.allowList, ALLOWED_EMAILS);
    await approve();
    for (const call of h.uploadJdPdf.mock.calls) expect(call[2]).toBe('restricted-folder');
  });

  it('with nobody to share it with nothing is generated, rendered or uploaded: the save succeeds and says why', async () => {
    programRole(roleRow(HIDDEN));
    fakeDb.when(SQL.allowList, []);
    const res = await approve();
    expect(res.status).toBe(200);
    expect(res.body.jdGeneration).toEqual({ generated: false, error: 'JD not generated: this restricted role has no one to share it with' });
    expect(h.generateJdContent).not.toHaveBeenCalled();
    expect(h.renderLongFormJd).not.toHaveBeenCalled();
    expect(h.uploadJdPdf).not.toHaveBeenCalled();
    expect(fakeDb.find(SQL.jdLinks)).toEqual([]);
  });

  it('a failing allow-list lookup fails closed the same way (no model call, no upload, no links written)', async () => {
    programRole(roleRow(HIDDEN));
    fakeDb.failing(SQL.allowList);
    const res = await approve();
    expect(res.status).toBe(200);
    expect(res.body.jdGeneration.generated).toBe(false);
    expect(h.generateJdContent).not.toHaveBeenCalled();
    expect(h.uploadJdPdf).not.toHaveBeenCalled();
    expect(fakeDb.find(SQL.jdLinks)).toEqual([]);
  });

  it('a failed upload leaves the links unwritten (same as any role) — the failure is reported, not hidden', async () => {
    programRole(roleRow(HIDDEN));
    fakeDb.when(SQL.allowList, ALLOWED_EMAILS);
    h.uploadJdPdf.mockRejectedValueOnce(new Error('drive down'));
    const res = await approve();
    expect(res.body.jdGeneration.generated).toBe(false);
    expect(fakeDb.find(SQL.jdLinks)).toEqual([]);
  });

  it('POST /:id/regenerate-jd as an allow-listed user shares with the allow-list too', async () => {
    programRole(roleRow(HIDDEN, { status: 'Approved' }));
    fakeDb.when(SQL.allowList, ALLOWED_EMAILS);
    const res = await api.post(`/api/roles/${HIDDEN}/regenerate-jd`, { as: ALLOWED });
    expect([res.status, res.body.jdGeneration]).toEqual([200, { generated: true }]);
    for (const call of h.uploadJdPdf.mock.calls) expect(call[3]).toEqual({ restrictedEmails: ['aaron@example.test', 'mansi@example.test'] });
  });

  it('an ordinary role is untouched: no allow-list lookup, the title in the file name, and uploadJdPdf called with exactly its old three arguments (the domain-wide reader permission)', async () => {
    programRole(roleRow(OPEN, { is_restricted: false }));
    const res = await api.patch(`/api/roles/${OPEN}`, { as: 'super_admin', body: { status: 'Approved' } });
    expect([res.status, res.body.jdGeneration]).toEqual([200, { generated: true }]);
    expect(fakeDb.find(SQL.allowList)).toEqual([]);
    expect(h.uploadJdPdf.mock.calls.map(c => [...c])).toEqual([
      [expect.any(Buffer), 'DP_JD_R0001_Quality_Assurance_Engineer.pdf', 'folder-for-tests'],
      [expect.any(Buffer), 'Social_R0001_Quality_Assurance_Engineer.pdf', 'folder-for-tests'],
    ]);
  });
});

// POST /:id/rerender-jd: both PDFs again from the STORED content, no model call (the curated content of R0023 must survive).
describe('POST /:id/rerender-jd', () => {
  const ALLOWED_EMAILS = [{ email: 'aaron@example.test' }, { email: 'mansi@example.test' }];
  const STORED = { mustHaves: ['curated'], goodToHaves: [], keyResponsibilities: [], tags: [], whyJoinUs: [], socialAboutRole: [], socialAboutYou: [] };
  const approvedRow = (id: string, extra: Record<string, unknown> = {}) => roleRow(id, { status: 'Approved', generated_jd_content: STORED, ...extra });

  it('renders from the stored content with no model call, shares a restricted role with its allow-list only, neutral names, and writes only the two links', async () => {
    programRole(approvedRow(HIDDEN));
    fakeDb.when(SQL.allowList, ALLOWED_EMAILS);
    const res = await api.post(`/api/roles/${HIDDEN}/rerender-jd`, { as: ALLOWED });
    expect([res.status, res.body.jdGeneration]).toEqual([200, { generated: true }]);
    expect(h.generateJdContent).not.toHaveBeenCalled();
    expect(h.renderLongFormJd.mock.calls[0][1]).toEqual(STORED);
    expect(h.renderSocialJd.mock.calls[0][1]).toEqual(STORED);
    expect(h.uploadJdPdf.mock.calls.map(c => [c[1], c[3]])).toEqual([
      ['DP_JD_R0023.pdf', { restrictedEmails: ['aaron@example.test', 'mansi@example.test'] }],
      ['Social_R0023.pdf', { restrictedEmails: ['aaron@example.test', 'mansi@example.test'] }],
    ]);
    const writes = fakeDb.find(SQL.jdLinks);
    expect(writes).toHaveLength(1);
    expect(writes[0].sql).not.toMatch(/generated_jd_content/);
  });

  it('an ordinary role uses the old three-argument upload and its title in the file name', async () => {
    programRole(approvedRow(OPEN, { is_restricted: false }));
    const res = await api.post(`/api/roles/${OPEN}/rerender-jd`, { as: 'hr_recruiter' });
    expect([res.status, res.body.jdGeneration]).toEqual([200, { generated: true }]);
    expect(fakeDb.find(SQL.allowList)).toEqual([]);
    expect(h.uploadJdPdf.mock.calls.map(c => [...c])).toEqual([
      [expect.any(Buffer), 'DP_JD_R0001_Quality_Assurance_Engineer.pdf', 'folder-for-tests'],
      [expect.any(Buffer), 'Social_R0001_Quality_Assurance_Engineer.pdf', 'folder-for-tests'],
    ]);
  });

  it('refuses a role with no stored content, a manual JD, and a role that is not Approved (nothing rendered or uploaded)', async () => {
    for (const [extra, status] of [[{ generated_jd_content: null }, 400], [{ generated_jd_content: {} }, 400], [{ jd_source: 'manual' }, 400], [{ status: 'Draft' }, 400]] as Array<[Record<string, unknown>, number]>) {
      programRole(approvedRow(OPEN, { is_restricted: false, ...extra }));
      const res = await api.post(`/api/roles/${OPEN}/rerender-jd`, { as: 'hr_recruiter' });
      expect(res.status).toBe(status);
    }
    expect(h.renderLongFormJd).not.toHaveBeenCalled();
    expect(h.uploadJdPdf).not.toHaveBeenCalled();
  });

  it('a restricted role with nobody to share with renders and uploads nothing', async () => {
    programRole(approvedRow(HIDDEN));
    fakeDb.when(SQL.allowList, []);
    const res = await api.post(`/api/roles/${HIDDEN}/rerender-jd`, { as: ALLOWED });
    expect(res.body.jdGeneration.generated).toBe(false);
    expect(h.renderLongFormJd).not.toHaveBeenCalled();
    expect(h.uploadJdPdf).not.toHaveBeenCalled();
  });

  it('a failed upload leaves the links unwritten and reports the failure', async () => {
    programRole(approvedRow(OPEN, { is_restricted: false }));
    h.uploadJdPdf.mockRejectedValueOnce(new Error('drive down'));
    const res = await api.post(`/api/roles/${OPEN}/rerender-jd`, { as: 'hr_recruiter' });
    expect(res.body.jdGeneration.generated).toBe(false);
    expect(fakeDb.find(SQL.jdLinks)).toEqual([]);
  });

  it('a non-HR persona gets 403 and an outsider on a hidden role gets the nonexistent-id 404', async () => {
    programRole(approvedRow(HIDDEN));
    expect((await api.post(`/api/roles/${HIDDEN}/rerender-jd`, { as: 'hiring_manager' })).status).toBe(403);
    const hidden = await api.post(`/api/roles/${HIDDEN}/rerender-jd`, { as: 'hr_recruiter' });
    expect([hidden.status, hidden.body]).toEqual([404, { error: 'Role not found' }]);
    expect(h.renderLongFormJd).not.toHaveBeenCalled();
  });
});
