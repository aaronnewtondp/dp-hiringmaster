import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Restricted roles and the unattended SLA jobs. The sweep keeps running over a restricted role (the people allowed to see it still
// get its alerts; every READ path filters), so what is pinned here is the two places a job could leak or collide:
//  - sendDailyDigest, a single e-mail to the shared HR inbox, must leave a restricted role's pending actions out;
//  - checkRoleAging matches an existing 'Role aging alert' by ROLE ID (two roles can share a title), with the old title match only
//    for a legacy row whose role_id was never filled in.
const h = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), sendMail: vi.fn(), createTransport: vi.fn() }));
vi.mock('../db/index.js', () => ({
  query: (...a: unknown[]) => h.query(...a),
  queryOne: (...a: unknown[]) => h.queryOne(...a),
  transaction: async (fn: (c: unknown) => Promise<unknown>) => fn({ query: vi.fn().mockResolvedValue({ rows: [] }) }),
  pool: {},
}));
vi.mock('nodemailer', () => ({ default: { createTransport: (...a: unknown[]) => h.createTransport(...a) } }));

import { runSlaCheck, sendDailyDigest } from './slaChecker.js';

const norm = (s: unknown) => String(s).replace(/\s+/g, ' ').trim();
const NOW = new Date('2026-10-14T06:00:00Z');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  h.query.mockReset().mockResolvedValue([]);
  h.queryOne.mockReset().mockResolvedValue(null);
  h.sendMail.mockReset().mockResolvedValue(undefined);
  h.createTransport.mockReset().mockReturnValue({ sendMail: h.sendMail });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('sendDailyDigest', () => {
  it('reads only pending actions whose role (the application\'s current role, else the row\'s own) is not restricted', async () => {
    await sendDailyDigest();
    const sql = norm(h.query.mock.calls[0][0]);
    expect(sql).toBe(norm(`SELECT pa.* FROM pending_actions pa
      LEFT JOIN applications a ON a.id = pa.application_id
      LEFT JOIN roles r ON r.id = COALESCE(a.role_id, pa.role_id)
      WHERE pa.resolved=false AND NOT COALESCE(r.is_restricted, false)
      ORDER BY pa.owner_type, pa.priority_level DESC`));
  });
});

describe('checkRoleAging keys alerts on role_id', () => {
  // A role is red once it is far past its Close Target: start long ago, close target in the past.
  const redRole = (id: string, title: string) => ({ id, title, priority: 'P0', start_date: '2026-01-01', target_closure_date: '2026-02-01', status: 'Live – Sourcing' });
  const greenRole = (id: string, title: string) => ({ id, title, priority: 'P0', start_date: '2026-10-10', target_closure_date: '2027-12-31', status: 'Live – Sourcing' });
  const agingRoles = (rows: unknown[]) => h.query.mockImplementation(async (sql: string) => norm(sql).startsWith(`SELECT id, title, priority, start_date, target_closure_date, status FROM roles`) ? rows : []);
  const stmts = () => h.query.mock.calls.map(c => ({ sql: norm(c[0]), params: c[1] as unknown[] }));

  it('resolves a no-longer-red role\'s alert by role_id (a legacy row with no role_id still by title)', async () => {
    agingRoles([greenRole('R0023', 'VP - B2B Sales'), greenRole('R0005', 'Same Title')]);
    await runSlaCheck();
    const upd = stmts().find(s => s.sql.startsWith('UPDATE pending_actions SET resolved=true, resolved_at=NOW() WHERE (role_id = ANY($1::text[])'))!;
    expect(upd.sql).toContain(`OR (role_id IS NULL AND role_title = ANY($2::text[]))) AND action_type='Role aging alert' AND resolved=false`);
    expect(upd.params).toEqual([['R0023', 'R0005'], ['VP - B2B Sales', 'Same Title']]);
  });

  it('two red roles with the SAME title: an open alert for one does not stop the other getting its own', async () => {
    agingRoles([redRole('R0023', 'Head of Sales'), redRole('R0005', 'Head of Sales')]);
    h.query.mockImplementation(async (sql: string) => {
      const s = norm(sql);
      if (s.startsWith('SELECT id, title, priority, start_date, target_closure_date, status FROM roles')) return [redRole('R0023', 'Head of Sales'), redRole('R0005', 'Head of Sales')];
      if (s.startsWith('SELECT DISTINCT role_id, role_title FROM pending_actions')) return [{ role_id: 'R0005', role_title: 'Head of Sales' }];
      return [];
    });
    await runSlaCheck();
    const ins = stmts().find(s => s.sql.includes(`'Role aging alert'`) && s.sql.startsWith('INSERT INTO pending_actions'))!;
    expect(ins.params[3]).toEqual(['R0023']);           // only the role with no open alert of its own
    expect(ins.params[0]).toEqual(['Head of Sales']);
  });

  it('a legacy open alert (role_id NULL) still counts as the existing alert for a role of that title: no duplicate', async () => {
    h.query.mockImplementation(async (sql: string) => {
      const s = norm(sql);
      if (s.startsWith('SELECT id, title, priority, start_date, target_closure_date, status FROM roles')) return [redRole('R0005', 'Head of Sales')];
      if (s.startsWith('SELECT DISTINCT role_id, role_title FROM pending_actions')) return [{ role_id: null, role_title: 'Head of Sales' }];
      return [];
    });
    await runSlaCheck();
    expect(stmts().some(s => s.sql.startsWith('INSERT INTO pending_actions') && s.sql.includes(`'Role aging alert'`))).toBe(false);
  });

  it('the sweep still covers every role, restricted or not: the role query has no is_restricted condition', async () => {
    agingRoles([]);
    await runSlaCheck();
    const q = stmts().find(s => s.sql.startsWith('SELECT id, title, priority, start_date, target_closure_date, status FROM roles'))!;
    expect(q.sql).not.toContain('is_restricted');
  });
});
