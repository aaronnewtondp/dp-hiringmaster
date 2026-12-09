import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Restricted roles on routes/candidates.ts (the shared-candidate rule):
//   A. a candidate whose every application is on a hidden role does not exist for the caller (404 / absent from list, search and counts);
//   B. a candidate with some visible application is shown with the hidden applications, activity and counts stripped;
//   C. a candidate with no application at all is shown as before.
// The real router with the real authenticate / require* middleware and signed JWTs; only the database and scoring are replaced.

const h = vi.hoisted(() => ({ runResumeIQScoring: vi.fn() }));
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
vi.mock('../services/resumeIQTrigger.js', () => ({ runResumeIQScoring: h.runResumeIQScoring }));

import candidatesRouter from './candidates.js';
import { fetchUnmatchedCandidates, countUnmatchedCandidates } from '../utils/unmatchedCandidates.js';
import { fakeDb } from '../test/fakeDb.js';
import { setRestrictedRoles, clearRestrictedRoles } from '../test/restrictedRoles.js';
import { ApiClient, TEST_JWT_SECRET, TEST_USERS, buildApp, setEnv } from '../test/routeHarness.js';

const api = new ApiClient(buildApp(app => app.use('/api/candidates', candidatesRouter)));
let restoreEnv: () => void = () => undefined;

const HIDDEN_ROLE = 'R9023';
const ALLOWED_USER = TEST_USERS.super_admin.userId;
// Candidates by case. The guard statement answers a row (visible) or none (hidden/missing) from this table.
const CAND_A = 'C9100'; // only applications on the hidden role
const CAND_B = 'C9200'; // hidden + visible applications
const CAND_C = 'C9300'; // no applications
const VISIBLE = new Set([CAND_B, CAND_C]);

const GUARD = /^SELECT c\.id FROM candidates c WHERE c\.id = \$1 AND \(NOT EXISTS/;
const LIST = /^SELECT c\.\*, json_agg/;
const COUNT = /^SELECT COUNT\(DISTINCT c\.id\) FROM candidates c/;
const NOT_FOUND = { error: 'Candidate not found' };

function program() {
  fakeDb.when(GUARD, params => (VISIBLE.has(String(params[0])) ? [{ id: params[0] }] : []));
  fakeDb.when(/^SELECT c\.\*, sa\.name AS sourced_by_agency_name/, params => [{ id: params[0], full_name: 'Candidate', expected_ctc: 1 }]);
  fakeDb.when(/^SELECT a\.\*, r\.title AS role_title, r\.ctc_band/, []);
  fakeDb.when(LIST, []);
  fakeDb.when(COUNT, [{ count: '0' }]);
  fakeDb.when(/^SELECT \* FROM candidates WHERE id = \$1$/, params => [{ id: params[0], full_name: 'Candidate', source: null }]);
  fakeDb.when(/^SELECT id FROM candidates WHERE id = \$1$/, params => [{ id: params[0] }]);
  fakeDb.when(/^SELECT id, full_name, email FROM candidates WHERE id = \$1$/, params => [{ id: params[0], full_name: 'Candidate', email: null }]);
  fakeDb.when(/^SELECT id FROM roles WHERE id = \$1$/, params => (params[0] === 'R9001' || params[0] === HIDDEN_ROLE ? [{ id: params[0] }] : []));
}

beforeAll(async () => { await api.start(); });
afterAll(async () => { await api.stop(); });
beforeEach(() => {
  fakeDb.reset();
  clearRestrictedRoles();
  setRestrictedRoles([{ id: HIDDEN_ROLE, allowed: [ALLOWED_USER] }]);
  h.runResumeIQScoring.mockReset().mockResolvedValue({ scored: true });
  restoreEnv = setEnv({ JWT_SECRET: TEST_JWT_SECRET });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  program();
});
afterEach(() => { restoreEnv(); clearRestrictedRoles(); vi.restoreAllMocks(); });

const nothingWritten = () => { expect(fakeDb.writes()).toEqual([]); expect(fakeDb.tx.started).toBe(0); };

describe('case A: a candidate with only hidden applications', () => {
  it('every by-id route answers the 404 of a nonexistent candidate, before any body check, write or conflict answer', async () => {
    const calls = [
      () => api.get(`/api/candidates/${CAND_A}`, { as: 'hr_recruiter' }),
      () => api.get(`/api/candidates/${CAND_A}/activity`, { as: 'hr_recruiter' }),
      () => api.get(`/api/candidates/${CAND_A}/edit-log`, { as: 'hr_recruiter' }),
      () => api.patch(`/api/candidates/${CAND_A}`, { as: 'hr_recruiter', body: { current_company: 'x' } }),
      () => api.delete(`/api/candidates/${CAND_A}`, { as: 'hr_recruiter' }),                      // not a 409 "has an application"
      () => api.post(`/api/candidates/${CAND_A}/applications`, { as: 'hr_recruiter', body: { role_id: 'R9001' } }),
      () => api.post(`/api/candidates/${CAND_A}/applications`, { as: 'hr_recruiter', body: {} }),  // not a 400
      () => api.get('/api/candidates/C0000-missing', { as: 'hr_recruiter' }),
      () => api.delete('/api/candidates/C0000-missing', { as: 'hr_recruiter' }),
    ];
    for (const persona of ['hr_recruiter', 'leadership', 'super_admin'] as const) {
      // super_admin is the ONE allowed user in this file's setup, so run it against a list that does not include it
      if (persona === 'super_admin') setRestrictedRoles([{ id: HIDDEN_ROLE, allowed: ['someone-else'] }]);
      for (const call of calls) {
        const res = await (async () => {
          const r = await call();
          return r;
        })();
        expect(res.status).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
    }
    nothingWritten();
  });

  it('an allowed user is not guarded at all', async () => {
    const res = await api.get(`/api/candidates/${CAND_A}`, { as: 'super_admin' });
    expect(res.status).toBe(200);
    expect(fakeDb.find(GUARD)).toHaveLength(0);
  });
});

describe('case B and C: still visible', () => {
  it('case B detail: the applications query leaves out the hidden role and comp is judged on what is left', async () => {
    const res = await api.get(`/api/candidates/${CAND_B}`, { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    const call = fakeDb.one(/^SELECT a\.\*, r\.title AS role_title/);
    expect(call.sql).toContain("a.candidate_id = $1 AND COALESCE(a.role_id::text, '') <> ALL($2::text[])");
    expect(call.params).toEqual([CAND_B, [HIDDEN_ROLE]]);
  });

  it('case C (no application at all) detail is unchanged', async () => {
    const res = await api.get(`/api/candidates/${CAND_C}`, { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
  });

  it('case B activity: rows about a hidden role/application and the unmatched-role row naming it are left out', async () => {
    fakeDb.when(/^SELECT al\.\*, COALESCE\(u\.name/, []);
    const res = await api.get(`/api/candidates/${CAND_B}/activity`, { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    const call = fakeDb.one(/^SELECT al\.\*, COALESCE\(u\.name/);
    expect(call.params).toEqual([CAND_B, [HIDDEN_ROLE]]);
    expect(call.sql).toContain('(al.role_id IS NULL OR al.role_id <> ALL($2::text[]))');
    expect(call.sql).toContain('al.application_id NOT IN (SELECT hx.id FROM applications hx WHERE hx.role_id = ANY($2::text[]))');
    expect(call.sql).toContain("al.event_type = 'Unmatched Role — Manual Reconciliation' AND EXISTS (SELECT 1 FROM roles hr WHERE hr.id = ANY($2::text[])");
  });

  it('activity is the plain query for a person who may see everything', async () => {
    fakeDb.when(/^SELECT al\.\*, COALESCE\(u\.name/, []);
    await api.get(`/api/candidates/${CAND_B}/activity`, { as: 'super_admin' });
    const call = fakeDb.one(/^SELECT al\.\*, COALESCE\(u\.name/);
    expect(call.params).toEqual([CAND_B]);
    expect(call.sql).not.toContain('<> ALL');
  });

  it('edit-log: a Hiring Manager gets comp rows only through a VISIBLE role they are named on', async () => {
    fakeDb.when(/^SELECT r\.hiring_manager_name FROM applications a JOIN roles r/, [{ hiring_manager_name: 'Somebody' }]);
    fakeDb.when(/^SELECT el\.\*, u\.name AS changed_by_name/, [
      { field_name: 'expected_ctc', old_value: '1', new_value: '2' }, { field_name: 'current_company', old_value: 'a', new_value: 'b' },
    ]);
    const res = await api.get(`/api/candidates/${CAND_B}/edit-log`, { as: 'hiring_manager' });
    expect(res.status).toBe(200);
    expect(res.body.logs.map((l: { field_name: string }) => l.field_name)).toEqual(['current_company']);
    const call = fakeDb.one(/^SELECT r\.hiring_manager_name FROM applications a JOIN roles r/);
    expect(call.sql).toContain("a.candidate_id = $1 AND COALESCE(a.role_id::text, '') <> ALL($2::text[])");
    expect(call.params).toEqual([CAND_B, [HIDDEN_ROLE]]);
  });
});

describe('GET /api/candidates (list, search, counts)', () => {
  const run = async (qs = '') => {
    const res = await api.get(`/api/candidates${qs}`, { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    return { list: fakeDb.one(LIST), count: fakeDb.one(COUNT) };
  };
  const maxParam = (sql: string) => Math.max(0, ...[...sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1])));

  it('drops hidden applications from the per-candidate array (join condition) and hidden-only candidates (case A) from the rows', async () => {
    const { list } = await run();
    expect(list.sql).toContain("LEFT JOIN applications a ON a.candidate_id = c.id AND COALESCE(a.role_id::text, '') <> ALL($1::text[])");
    expect(list.sql).toContain('AND (NOT EXISTS (SELECT 1 FROM applications ax WHERE ax.candidate_id = c.id) OR EXISTS (');
    expect(list.params[0]).toEqual([HIDDEN_ROLE]);
  });

  it('the total counts the same candidates: same predicate, hidden set bound, no LIMIT, parameters line up', async () => {
    const { list, count } = await run('?q=ab&gender=M&gender=UNKNOWN&limit=10&offset=20');
    expect(count.sql).not.toMatch(/LIMIT|OFFSET/);
    expect(count.sql).toContain("a.candidate_id = c.id AND COALESCE(a.role_id::text, '') <> ALL($1::text[])");
    expect(count.sql).toContain('AND (NOT EXISTS (SELECT 1 FROM applications ax');
    expect(count.params).toEqual(list.params.slice(0, -2));
    expect(count.params[0]).toEqual([HIDDEN_ROLE]);
    expect(maxParam(count.sql)).toBe(count.params.length);
    expect(maxParam(list.sql)).toBe(list.params.length);
  });

  it('the Talent Pool filters and the Hold-for-Future / archived sort only look at visible applications', async () => {
    const hold = (await run('?hold_for_future=true')).list.sql;
    expect(hold).toContain("a2.status = 'Hold for Future' AND COALESCE(a2.role_id::text, '') <> ALL($1::text[]))");   // EXISTS and the MAX() sort
    expect(hold.match(/COALESCE\(a2\.role_id::text, ''\) <> ALL\(\$1::text\[\]\)/g)).toHaveLength(2);
    fakeDb.calls.length = 0;
    const archived = (await run('?archived=true')).list.sql;
    expect(archived.match(/COALESCE\(a2\.role_id::text, ''\) <> ALL\(\$1::text\[\]\)/g)).toHaveLength(2);
  });

  it('"unlinked" stays "no application of any kind" (case C only): a hidden-only candidate is not an unlinked one', async () => {
    const { list } = await run('?unlinked=true');
    expect(list.sql).toContain('AND NOT EXISTS (SELECT 1 FROM applications a2 WHERE a2.candidate_id = c.id)');
    expect(list.sql).not.toMatch(/a2\.role_id/);
  });

  it('a role filter on the hidden role cannot match through it, but with no role filter the list is not turned into "has an application"', async () => {
    const withFilter = (await run(`?role_id=${HIDDEN_ROLE}`)).list;
    expect(withFilter.sql).toMatch(/EXISTS \(SELECT 1 FROM applications a2 JOIN roles r ON r\.id = a2\.role_id WHERE a2\.candidate_id = c\.id AND r\.id = ANY\(\$2\) AND r\.id <> ALL\(\$3::text\[\]\)\)/);
    expect(withFilter.params.slice(0, 3)).toEqual([[HIDDEN_ROLE], [HIDDEN_ROLE], [HIDDEN_ROLE]]);
    fakeDb.calls.length = 0;
    const without = (await run()).list;
    expect(without.sql).not.toContain('JOIN roles r ON r.id = a2.role_id');
  });

  it('adds nothing for the person on the allow-list', async () => {
    await api.get('/api/candidates?q=x', { as: 'super_admin' });
    expect(fakeDb.one(LIST).sql).not.toContain('<> ALL');
    expect(fakeDb.one(LIST).params).toEqual(['%x%', 50, 0]);
  });
});

describe('creating and linking', () => {
  const insertCand = /^INSERT INTO candidates \(/;
  beforeEach(() => { fakeDb.when(insertCand, params => [{ id: 'C9999', full_name: params[0] }]); });

  it('POST /: a hidden role_id answers the same 400 "Role not found" as an unknown one, and nothing is written', async () => {
    for (const role_id of [HIDDEN_ROLE, 'R0000-unknown']) {
      const res = await api.post('/api/candidates', { as: 'hr_recruiter', body: { full_name: 'New Person', role_id } });
      expect([role_id, res.status, res.body]).toEqual([role_id, 400, { error: 'Role not found' }]);
    }
    nothingWritten();
    expect(h.runResumeIQScoring).not.toHaveBeenCalled();
  });

  it('POST /: the allowed user can create a candidate on it', async () => {
    fakeDb.when(/^INSERT INTO applications/, [{ id: 'A9999' }]);
    const res = await api.post('/api/candidates', { as: 'super_admin', body: { full_name: 'New Person', role_id: HIDDEN_ROLE } });
    expect(res.status).toBe(201);
  });

  it('POST /: a duplicate e-mail of a candidate the caller cannot see answers a generic 409 with no id or name', async () => {
    fakeDb.when(/^SELECT id, full_name FROM candidates WHERE email = \$1$/, [{ id: CAND_A, full_name: 'Secret Applicant' }]);
    const res = await api.post('/api/candidates', { as: 'hr_recruiter', body: { full_name: 'New Person', email: 'secret@example.test' } });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).not.toContain(CAND_A);
    expect(JSON.stringify(res.body)).not.toContain('Secret Applicant');
    expect(res.body.existing_id).toBeUndefined();
    expect(res.body.existing_name).toBeUndefined();
    nothingWritten();
  });

  it('POST /: a duplicate of a candidate the caller CAN see keeps its existing_id link', async () => {
    fakeDb.when(/^SELECT id, full_name FROM candidates WHERE email = \$1$/, [{ id: CAND_B, full_name: 'Visible Person' }]);
    const res = await api.post('/api/candidates', { as: 'hr_recruiter', body: { full_name: 'New Person', email: 'visible@example.test' } });
    expect(res.status).toBe(409);
    expect(res.body.existing_id).toBe(CAND_B);
  });

  it('POST /:id/applications: a hidden role_id is "Role not found" (400) BEFORE the "Already linked" 409, nothing written', async () => {
    fakeDb.when(/^SELECT id FROM applications WHERE candidate_id = \$1 AND role_id = \$2$/, [{ id: 'A9023' }]);
    for (const role_id of [HIDDEN_ROLE, 'R0000-unknown']) {
      const res = await api.post(`/api/candidates/${CAND_B}/applications`, { as: 'hr_recruiter', body: { role_id } });
      expect([role_id, res.status, res.body]).toEqual([role_id, 400, { error: 'Role not found' }]);
    }
    nothingWritten();
  });

  it('DELETE: a case C candidate is still deletable; a case B one is the usual 409 (it has visible applications)', async () => {
    fakeDb.when(/^SELECT id FROM applications WHERE candidate_id = \$1$/, params => (params[0] === CAND_B ? [{ id: 'A1' }] : []));
    expect((await api.delete(`/api/candidates/${CAND_B}`, { as: 'hr_recruiter' })).status).toBe(409);
    expect((await api.delete(`/api/candidates/${CAND_C}`, { as: 'hr_recruiter' })).status).toBe(200);
  });
});

describe('unmatched candidates', () => {
  const ROWS = /^WITH latest AS/;

  it('GET /unmatched passes the hidden set: suggested role never resolves to a hidden role, hidden-titled submissions are dropped', async () => {
    fakeDb.when(ROWS, []);
    const res = await api.get('/api/candidates/unmatched?limit=5&offset=10', { as: 'hr_recruiter' });
    expect(res.status).toBe(200);
    const rows = fakeDb.find(/SELECT \* FROM unmatched ORDER BY/)[0];
    expect(rows.params).toEqual([5, 10, [HIDDEN_ROLE]]);
    expect(rows.sql).toContain("AND COALESCE(r.id::text, '') <> ALL($3::text[])");
    expect(rows.sql).toContain('AND NOT EXISTS (SELECT 1 FROM roles hr WHERE hr.id = ANY($3::text[])');
    const count = fakeDb.find(/SELECT COUNT\(\*\) as count FROM unmatched/)[0];
    expect(count.params).toEqual([[HIDDEN_ROLE]]);
    expect(count.sql).toContain("COALESCE(r.id::text, '') <> ALL($1::text[])");
    expect(count.sql).not.toContain('$3');
  });

  it('no hidden set: exactly the statements as before (no parameter, no predicate)', async () => {
    fakeDb.when(ROWS, []);
    await fetchUnmatchedCandidates(5, 10);
    await countUnmatchedCandidates();
    for (const c of fakeDb.calls) expect(c.sql).not.toContain('ALL($');
    expect(fakeDb.find(/SELECT \* FROM unmatched ORDER BY/)[0].params).toEqual([5, 10]);
    expect(fakeDb.find(/SELECT COUNT\(\*\) as count FROM unmatched/)[0].params).toEqual([]);
  });

  it('countUnmatchedCandidates(hidden) binds the set as $1', async () => {
    fakeDb.when(ROWS, [{ count: '3' }]);
    expect(await countUnmatchedCandidates(['R1', 'R2'])).toBe(3);
    expect(fakeDb.calls[0].params).toEqual([['R1', 'R2']]);
  });
});
