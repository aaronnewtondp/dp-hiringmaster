// ─────────────────────────────────────────────────────────────────────────────
// Restricted roles (roles.is_restricted + the role_access allow-list), proved end to end against a REAL backend and a REAL Postgres.
//
// What the feature promises: a restricted role, and everything tied to it (its applications, the candidates who applied ONLY there,
// their interview rounds, reference checks, activity, pending actions, SLA breaches, sourcing plans / commitments / exceptions, agency
// totals, dashboard numbers), is visible ONLY to the users on its allow-list. A persona never grants access: here the allow-list is
// Garima (hr_recruiter) and Nalin (leadership); Aaron (hr_recruiter), the Super Admin, and BOTH Hiring Managers — one of them named as
// the role's Hiring Manager — are outsiders. For an outsider the role does not exist: every by-id route answers EXACTLY what a
// nonexistent id answers (same status, same body, never 403 / 401), nothing is written, and every list, count and aggregate is the
// number it was BEFORE the restricted data existed. For a listed user everything works as usual.
//
// The vitest side (routes.roleVisibility.test.ts and the per-area *.restricted.test.ts) proves the routing and the SQL parameters with a
// fake database; this spec proves the SQL itself. INTENTIONALLY LOCAL-ONLY (helpers/db.ts refuses a remote database): it inserts a
// restricted role by SQL, and renames `role_access` for a few seconds to prove the fail-closed 503.
// The API keeps the restricted-role list for 5 s per instance, so every step that changes it waits that out (CACHE_WAIT_MS).
// ─────────────────────────────────────────────────────────────────────────────
import { test, expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test';
import { Client } from 'pg';
import { getToken, authed, USERS, CRON_SECRET, uid } from '../helpers/api';
import { TEST_DB_URL } from '../helpers/db';
import { purgeRolesFast } from '../helpers/sourcing-db';

type Who = keyof typeof USERS;
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
type Reply = { status: number; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Listed on the restricted role. Persona is irrelevant: one is an hr_recruiter, one is leadership. */
const ALLOWED: Who[] = ['hr2', 'leadership'];
/** Everyone else: an hr_recruiter, the Super Admin, the role's own named Hiring Manager, and another Hiring Manager. */
const OUTSIDERS: Who[] = ['hr', 'super_admin', 'hm_alex', 'hm_satyadev'];
const HR_TIER_OUTSIDERS: Who[] = ['hr', 'super_admin'];
const CACHE_WAIT_MS = 5_800;                      // services/roleAccess.ts caches the restricted-role list for 5 s
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

test.describe('Restricted role: visible only to its allow-list', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(180_000);

  let client: Client;
  let request: APIRequestContext;
  const tag = `RESTRICT${uid().toUpperCase()}`;                          // unique text: the restricted data must never show it to an outsider
  const roleIds: string[] = [];
  const emails: string[] = [];                                           // candidate e-mails to purge
  const userRow: Record<string, { id: string; name: string; email: string }> = {};
  let ordinaryRole = '', restrictedRole = '', restrictedTitle = '';
  let ordinaryApp = '', ordinaryCand = '';
  let candA = '', candB = '', candC = '';                                // A: only on the restricted role · B: restricted + ordinary · C: no application
  let appA = '', appB = '', appBOrdinary = '';
  let candAEmail = '', candBEmail = '', candCEmail = '';
  let roundA = '', refA = '';
  let planId = '', commitmentId = '', exceptionId = '';
  const GONE = { role: 'R98765', app: 'A987654', cand: 'C987654', round: 'IR987654', ref: 'RC987654', plan: '987654', commitment: '987655', exception: '987656' };
  const baseline: Partial<Record<Who, Fingerprint>> = {};

  // ─── plumbing ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const http = async (who: Who, method: Method, path: string, data: object = {}): Promise<Reply> => {
    const a = authed(request, await getToken(request, who));
    const res = method === 'GET' ? await a.get(path) : method === 'DELETE' ? await a.delete(path)
      : method === 'POST' ? await a.post(path, data) : method === 'PATCH' ? await a.patch(path, data) : await a.put(path, data);
    const text = await res.text();
    let body: any = text; try { body = text ? JSON.parse(text) : null; } catch { /* a PDF or text body */ } // eslint-disable-line @typescript-eslint/no-explicit-any
    return { status: res.status(), body };
  };
  const cron = async (path: string) => authed(request, CRON_SECRET).post(path, {});
  const text = (r: Reply) => JSON.stringify(r.body);
  /** Every string that would give the restricted data away. */
  const secrets = () => [restrictedRole, appA, appB, candA, roundA, refA].filter(Boolean).map(id => `"${id}"`)
    .concat([restrictedTitle, candAEmail, `CandA ${tag}`, `Strategy ${tag}`, `Ref ${tag}`, `Notes ${tag}`].filter(Boolean));
  const leaks = (r: Reply) => secrets().filter(s => text(r).includes(s));
  const q = async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows;
  const exists = async (sql: string, params: unknown[]) => (await q(sql, params)).length > 0;

  // The numbers that must not move for an outsider. Only values that do not depend on the clock (the SLA sweep rewrites hours).
  interface Fingerprint {
    metrics: Record<string, unknown>; funnel: Record<string, number>; slaByRole: { roles: string[]; total: number; notOpen: unknown };
    sourcingTile: { summary: Record<string, unknown>; exceptions: string[] };
    agencies: Record<string, [string, string]> | number; pending: string[]; workspace: { roles: string[]; drafts: string[]; draftsTotal: unknown };
    queue: { roleIds: string[]; planIds: string[] }; roleList: string[]; appCount: number | null; candTotal: number | null;
  }
  const METRIC_KEYS = ['open_roles_count', 'open_roles_by_priority', 'roles_filled_last_30d', 'active_candidates', 'candidates_score_ge_75', 'candidates_score_le_45',
    'candidates_at_interview1_plus', 'candidates_unmatched', 'sla_breach_total', 'sla_breach_by_owner', 'founder_review_pending', 'joining_risk_count'];
  const SUMMARY_KEYS = ['open_roles', 'plans_active', 'plans_draft', 'plans_paused', 'overdue_commitments', 'exceptions_open', 'exceptions_blocked', 'provisional_signals'];
  const collect = (node: unknown, key: string, out: Set<string> = new Set()): string[] => {
    if (Array.isArray(node)) node.forEach(n => collect(n, key, out));
    else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) { if (k === key && typeof v === 'string') out.add(v); else collect(v, key, out); }
    return [...out].sort();
  };

  async function fingerprint(who: Who): Promise<Fingerprint> {
    const [dash, funnel, sla, srcTile, ag, pend, ws, queue, roles, apps, cands] = await Promise.all([
      http(who, 'GET', '/api/dashboard'), http(who, 'GET', '/api/dashboard/funnel-snapshot'), http(who, 'GET', '/api/dashboard/sla-by-role'),
      http(who, 'GET', '/api/dashboard/sourcing'), http(who, 'GET', '/api/agencies'), http(who, 'GET', '/api/dashboard/pending'),
      http(who, 'GET', '/api/sourcing/workspace'), http(who, 'GET', '/api/sourcing/queue'), http(who, 'GET', '/api/roles'),
      http(who, 'GET', '/api/applications?limit=500'), http(who, 'GET', '/api/candidates?limit=500'),
    ]);
    const pick = (o: Record<string, unknown> | undefined, keys: string[]) => Object.fromEntries(keys.map(k => [k, o?.[k]]));
    return {
      metrics: pick(dash.body?.metrics, METRIC_KEYS),
      funnel: Object.fromEntries((funnel.body?.hiring_funnel_snapshot ?? []).map((s: { stage: string; total: number }) => [s.stage, s.total])),
      slaByRole: { roles: (sla.body?.roles ?? []).map((r: { role_id?: string; id?: string }) => r.role_id ?? r.id), total: sla.body?.total_breaches, notOpen: sla.body?.not_open_roles },
      sourcingTile: { summary: pick(srcTile.body?.summary, SUMMARY_KEYS), exceptions: (srcTile.body?.exceptions ?? []).map((e: { id: string }) => e.id).sort() },
      agencies: ag.status === 200 ? Object.fromEntries((ag.body.agencies as Array<{ id: string; total_submitted: string; total_hired: string }>).map(a => [a.id, [String(a.total_submitted), String(a.total_hired)]])) : ag.status,
      pending: [...(pend.body?.actions ?? []), ...(pend.body?.alerts ?? [])].map((a: { action_type: string; application_id: string | null; role_id: string | null; candidate_name: string | null }) =>
        `${a.action_type}|${a.application_id}|${a.role_id}|${a.candidate_name}`).sort(),
      workspace: { roles: collect(ws.body?.roles, 'role_id'), drafts: collect(ws.body?.drafts, 'role_id'), draftsTotal: ws.body?.drafts_total },
      queue: { roleIds: collect(queue.body, 'role_id'), planIds: collect(queue.body, 'plan_id') },
      roleList: (roles.body?.roles ?? []).map((r: { id: string }) => r.id).sort(),
      appCount: apps.body?.count ?? null,
      candTotal: cands.body?.total ?? null,
    };
  }

  // ─── setup ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  test.beforeAll(async () => {
    request = await playwrightRequest.newContext();   // the per-test `request` fixture cannot be reused across tests
    client = new Client({ connectionString: TEST_DB_URL });
    await client.connect();

    // a killed earlier run of the fail-closed test below may have left the table renamed
    const left = await q(`SELECT to_regclass('role_access') AS a, to_regclass('role_access_pw18') AS b`);
    if (!left[0].a && left[0].b) { await client.query('ALTER TABLE role_access_pw18 RENAME TO role_access'); await sleep(CACHE_WAIT_MS); }

    for (const who of Object.keys(USERS) as Who[]) {
      const r = await q(`SELECT id, name, email FROM users WHERE email = $1`, [USERS[who].email]);
      expect(r.length, `seeded user ${who}`).toBe(1);
      userRow[who] = r[0];
    }

    // an ordinary role with one application on an agency (the numbers an outsider must keep seeing)
    const newRole = async (title: string, hm: string, restricted: boolean) => {
      await client.query('BEGIN');
      try {
        const { rows } = await client.query(
          `INSERT INTO roles (title, department, hiring_manager_name, priority, status, location, employment_type, start_date, is_restricted)
           VALUES ($1, 'Sales', $2, 'P1', 'Live – Sourcing', 'Gurgaon', 'Full-Time / Permanent', CURRENT_DATE - 3, $3) RETURNING id`, [title, hm, restricted]);
        const id = rows[0].id as string;
        if (restricted) for (const who of ALLOWED) await client.query(`INSERT INTO role_access (role_id, user_id) VALUES ($1, $2)`, [id, userRow[who].id]);
        await client.query('COMMIT');
        roleIds.push(id);
        return id;
      } catch (e) { await client.query('ROLLBACK'); throw e; }
    };
    ordinaryRole = await newRole(`Ordinary Role ${tag}`, 'Someone Else', false);
    const ordCandEmail = `ordinary+${tag.toLowerCase()}@example.com`; emails.push(ordCandEmail);
    const c = await q(`INSERT INTO candidates (full_name, email) VALUES ($1, $2) RETURNING id`, [`Ordinary Candidate ${tag}`, ordCandEmail]);
    ordinaryCand = c[0].id;
    const a = await q(
      `INSERT INTO applications (candidate_id, role_id, stage, status, ai_fit_score, score_avg, stage_entry_time, agency_id)
       VALUES ($1, $2, 'Applied and Screened', 'Active', 60, 6, NOW(), 'AGN012') RETURNING id`, [ordinaryCand, ordinaryRole]);
    ordinaryApp = a[0].id;

    // the numbers BEFORE the restricted data exists, for all six people (the sweeps are settled first so they cannot move them)
    await cron('/api/cron/sla-check');
    await cron('/api/cron/sourcing-check');
    for (const who of Object.keys(USERS) as Who[]) baseline[who] = await fingerprint(who);

    // the restricted role: its Hiring Manager is named — and is NOT on the list; one transaction, flag and list together
    restrictedTitle = `Restricted VP Sales ${tag}`;
    restrictedRole = await newRole(restrictedTitle, userRow.hm_alex.name, true);
    await sleep(CACHE_WAIT_MS);                                              // every instance now knows the role is restricted

    // the data, made through the real API by a LISTED user wherever an API exists
    const mk = async (label: string, extra: Record<string, unknown>) => {
      const email = `${label}+${tag.toLowerCase()}@example.com`; emails.push(email);
      const r = await http('hr2', 'POST', '/api/candidates', { full_name: `${label} ${tag}`, email, ...extra });
      expect([r.status, r.body?.error], `create ${label}`).toEqual([201, undefined]);
      return { id: r.body.candidate.id as string, email, appId: (r.body.application?.id ?? '') as string };
    };
    const A = await mk('CandA', { role_id: restrictedRole });
    const B = await mk('CandB', { role_id: restrictedRole });
    const C = await mk('CandC', {});
    candA = A.id; candAEmail = A.email; appA = A.appId;
    candB = B.id; candBEmail = B.email; appB = B.appId;
    candC = C.id; candCEmail = C.email;
    const linked = await http('hr2', 'POST', `/api/candidates/${candB}/applications`, { role_id: ordinaryRole });
    expect(linked.status, 'candidate B also applies to the ordinary role').toBe(201);
    appBOrdinary = linked.body.application.id;
    expect(appA && appB && appBOrdinary).toBeTruthy();

    // shapes the engines act on: A is scored high, sits at Interview Round 1 for far too long (an SLA breach), is on an agency; B was hired through the agency
    await client.query(`UPDATE applications SET stage='Interview Round 1', ai_fit_score=90, score_avg=9, stage_entry_time=NOW() - INTERVAL '120 hours', agency_id='AGN012', founder_review_flag=true WHERE id=$1`, [appA]);
    await client.query(`UPDATE applications SET stage='Joined', status='Joined', ai_fit_score=70, score_avg=7, agency_id='AGN012' WHERE id=$1`, [appB]);
    await client.query(`UPDATE candidates SET sourced_by_agency_id='AGN012' WHERE id=$1`, [candB]);   // "hired through the agency" is read off the candidate
    await client.query(`UPDATE roles SET num_openings = 1 WHERE id = $1`, [restrictedRole]);
    // pending actions: one with the role id, one with ONLY the application (the 'Schedule interview' / 'Founder Review' writers leave role_id empty), one addressed to the named Hiring Manager
    await client.query(
      `INSERT INTO pending_actions (owner_type, priority_level, action_type, description, application_id, candidate_name, role_title, hours_overdue, role_id, responsible_person)
       VALUES ('HR / Recruiter', 'High', 'Resume Shortlist Pending', $1, $2, $3, $4, 30, $5, 'HR'),
              ('HR / Recruiter', 'High', 'Schedule interview', $1, $2, $3, $4, 0, NULL, 'HR'),
              ('Hiring Manager', 'High', 'HM shortlist review', $1, $2, $3, $4, 0, $5, $6),
              ('Leadership / Founders', 'High', 'Founder Review', $1, $2, $3, $4, 0, NULL, 'Leadership')`,
      [`${tag} needs attention`, appA, `CandA ${tag}`, restrictedTitle, restrictedRole, userRow.hm_alex.name]);
    // a candidate with no application whose only trace is an unmatched-role note naming the restricted role
    await client.query(`INSERT INTO activity_log (candidate_id, event_type, event_detail, performed_by_name) VALUES ($1, 'Unmatched Role — Manual Reconciliation', $2, 'Form')`, [candC, restrictedTitle]);

    // a round, a reference check and a sourcing plan with real commitments, all through the API as a listed user
    const round = await http('hr2', 'POST', '/api/interviews', {
      application_id: appA, round_name: 'Round 1', round_type: 'Standard', interviewer_emails: [USERS.hr2.email, USERS.leadership.email],
    });
    expect([round.status, round.body?.error], 'a round for the restricted role (interviewers on the list)').toEqual([201, undefined]);
    roundA = round.body.round.id;
    const ref = await http('hr2', 'POST', '/api/ref-checks', { application_id: appA, reference_name: `Ref ${tag}`, reference_number: '9999999999', relationship: 'Colleague', reference_call_notes: `Notes ${tag}`, feedback: 'Good' });
    expect([ref.status, ref.body?.error]).toEqual([201, undefined]);
    refA = ref.body.ref_check.id;
    const view = await http('hr2', 'GET', `/api/sourcing/plans/${restrictedRole}`);
    expect(view.status).toBe(200);
    planId = String((await q(`SELECT id FROM sourcing_plans WHERE role_id=$1`, [restrictedRole]))[0].id);
    const act = await http('hr2', 'POST', `/api/sourcing/plans/${planId}/activate`, { channels: [{ channel: 'LinkedIn' }] });
    expect([act.status, act.body?.error], 'the plan is activated by a listed user').toEqual([200, undefined]);
    // an overdue first task: the engine (not the test) raises the exception
    await client.query(`UPDATE sourcing_commitments SET due_at = NOW() - INTERVAL '5 days' WHERE plan_channel_id IN (SELECT id FROM sourcing_plan_channels WHERE plan_id = $1::bigint)`, [planId]);
    commitmentId = String((await q(`SELECT c.id FROM sourcing_commitments c JOIN sourcing_plan_channels ch ON ch.id=c.plan_channel_id WHERE ch.plan_id=$1::bigint ORDER BY c.id LIMIT 1`, [planId]))[0].id);

    await cron('/api/cron/sla-check');
    await cron('/api/cron/sourcing-check');
    const ex = await q(`SELECT id FROM sourcing_exceptions WHERE plan_id=$1::bigint AND status IN ('open','snoozed','blocked') AND NOT is_shadow ORDER BY id LIMIT 1`, [planId]);
    exceptionId = ex.length ? String(ex[0].id) : '';
  });

  test.afterAll(async () => {
    test.setTimeout(180_000);
    const left = await q(`SELECT to_regclass('role_access') AS a, to_regclass('role_access_pw18') AS b`).catch(() => [{ a: 'x', b: null }]);
    if (!left[0].a && left[0].b) await client.query('ALTER TABLE role_access_pw18 RENAME TO role_access').catch(() => undefined);
    if (roleIds.length) await client.query(`DELETE FROM role_access WHERE role_id = ANY($1::text[])`, [roleIds]).catch(() => undefined);
    await purgeRolesFast(client, roleIds, emails.map(e => e.replace(/@.*$/, '%')));
    await client.end();
    await request.dispose();
  });

  // ─── the data really is what the rest of the spec says it is (so no assertion below is vacuous) ─────────────────────────────────────
  test('setup: the restricted role is flagged with exactly the two listed users, and the data hangs off it', async () => {
    const r = await q(`SELECT is_restricted FROM roles WHERE id = $1`, [restrictedRole]);
    expect(r[0].is_restricted).toBe(true);
    const list = (await q(`SELECT user_id FROM role_access WHERE role_id = $1`, [restrictedRole])).map(x => x.user_id).sort();
    expect(list).toEqual([userRow.hr2.id, userRow.leadership.id].sort());
    expect((await q(`SELECT is_restricted FROM roles WHERE id = $1`, [ordinaryRole]))[0].is_restricted).toBe(false);
    expect(candA && candB && candC && appA && appB && appBOrdinary && roundA && refA && planId && commitmentId).toBeTruthy();
    expect(await exists(`SELECT 1 FROM pending_actions WHERE application_id = $1`, [appA])).toBe(true);
    expect(exceptionId, 'the engine raised a (non-provisional) sourcing exception on the restricted plan').not.toBe('');
  });

  // ─── lists: the role, its applications, its candidates ──────────────────────────────────────────────────────────────────────────
  test('Roles list, role filter dropdowns and search: an outsider never sees the role; a listed user does', async () => {
    for (const who of OUTSIDERS) {
      const list = await http(who, 'GET', '/api/roles');
      expect(list.status, who).toBe(200);
      expect(leaks(list), `${who} roles list`).toEqual([]);
      expect(list.body.roles.some((r: { id: string }) => r.id === ordinaryRole), `${who} still sees the ordinary role`).toBe(true);
      const opts = await http(who, 'GET', '/api/roles/filter-options');
      expect(leaks(opts), `${who} filter options`).toEqual([]);
      expect(opts.body.roles.some((r: { id: string }) => r.id === ordinaryRole)).toBe(true);
    }
    for (const who of ALLOWED) {
      const list = await http(who, 'GET', '/api/roles');
      const row = list.body.roles.find((r: { id: string }) => r.id === restrictedRole);
      expect(row?.title, `${who} sees it`).toBe(restrictedTitle);
      expect(Number(row.active_candidate_count)).toBe(1);   // A is active, B is Joined
      expect((await http(who, 'GET', '/api/roles/filter-options')).body.roles.some((r: { id: string }) => r.id === restrictedRole)).toBe(true);
    }
  });

  test('Applications list: the restricted applications are absent for an outsider (also by search, role filter and the count), present for a listed user', async () => {
    const all = (who: Who) => http(who, 'GET', '/api/applications?limit=500');
    const outsiderCount = (await all('hr')).body.count;
    for (const who of OUTSIDERS) {
      const r = await all(who);
      expect(leaks(r), who).toEqual([]);
      expect(r.body.count, `${who}: same count as every outsider`).toBe(outsiderCount);
      expect(r.body.applications.some((a: { id: string }) => a.id === ordinaryApp)).toBe(true);
      for (const probe of [`q=${tag}`, `role_id=${restrictedRole}`, `q=CandA`, `founder_flag=true`]) {
        const f = await http(who, 'GET', `/api/applications?limit=500&${probe}`);
        expect(leaks(f), `${who} ${probe}`).toEqual([]);
      }
      expect((await http(who, 'GET', `/api/applications?q=${encodeURIComponent(tag)}`)).body.applications.every((a: { role_id: string }) => a.role_id !== restrictedRole)).toBe(true);
    }
    for (const who of ALLOWED) {
      const r = await all(who);
      expect(r.body.count, `${who} sees exactly the two restricted applications more`).toBe(outsiderCount + 2);
      expect(new Set(r.body.applications.map((a: { id: string }) => a.id))).toContain(appA);
      expect((await http(who, 'GET', `/api/applications?limit=500&role_id=${restrictedRole}`)).body.count).toBe(2);
    }
  });

  test('Candidates: A (only on the restricted role) does not exist for an outsider; B is shown without its restricted application; C is unchanged', async () => {
    const listFor = (who: Who, extra = '') => http(who, 'GET', `/api/candidates?limit=500&q=${encodeURIComponent(tag)}${extra}`);
    const outsiderTotal = (await listFor('hr')).body.total;
    for (const who of OUTSIDERS) {
      const r = await listFor(who);
      const names = r.body.candidates.map((c: { id: string }) => c.id);
      expect(names, `${who}: A is invisible`).not.toContain(candA);
      expect(names, `${who}: B (also on an ordinary role) stays`).toContain(candB);
      expect(names, `${who}: C (no application) stays`).toContain(candC);
      expect(r.body.total, `${who}: the total is what the page shows`).toBe(r.body.candidates.length);
      expect(r.body.total).toBe(outsiderTotal);
      const b = r.body.candidates.find((c: { id: string }) => c.id === candB);
      expect(JSON.stringify(b), `${who}: B's row carries no restricted application`).not.toContain(restrictedRole);
      expect(JSON.stringify(b)).not.toContain(appB);
      expect(JSON.stringify(b)).toContain(appBOrdinary);
      expect(leaks(r), `${who}`).toEqual([]);
      // the Talent Pool filters and a role filter naming the hidden role find nothing of it
      for (const extra of [`&role_id=${restrictedRole}`, '&archived=true', '&hold_for_future=true']) {
        const f = await listFor(who, extra);
        expect(f.body.candidates.map((c: { id: string }) => c.id), `${who} ${extra}`).not.toContain(candA);
      }
      const unlinked = await listFor(who, '&unlinked=true');
      expect(unlinked.body.candidates.map((c: { id: string }) => c.id)).toContain(candC);
      expect(unlinked.body.candidates.map((c: { id: string }) => c.id)).not.toContain(candB);
    }
    for (const who of ALLOWED) {
      const r = await listFor(who);
      expect(r.body.candidates.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining([candA, candB, candC]));
      expect(r.body.total, `${who} counts A as well`).toBe(outsiderTotal + 1);
      const b = r.body.candidates.find((c: { id: string }) => c.id === candB);
      expect(JSON.stringify(b)).toContain(appB);
    }
  });

  test('Unmatched candidates and candidate activity never name the restricted role (a title in an unmatched note is scrubbed)', async () => {
    for (const who of HR_TIER_OUTSIDERS) {
      const u = await http(who, 'GET', '/api/candidates/unmatched?limit=200');
      expect(u.status, who).toBe(200);
      expect(text(u), `${who} unmatched`).not.toContain(restrictedTitle);
      const act = await http(who, 'GET', `/api/candidates/${candC}/activity`);
      expect(act.status).toBe(200);
      expect(text(act), `${who}: C's activity`).not.toContain(restrictedTitle);
    }
    expect(text(await http('hr2', 'GET', `/api/candidates/${candC}/activity`)), 'the listed user still sees the note').toContain(restrictedTitle);
  });

  // ─── by-id routes answer exactly what a nonexistent id answers ──────────────────────────────────────────────────────────────────
  test('Role routes: every :id route is the same answer as a nonexistent role, for every outsider, and nothing is written', async () => {
    const before = (await q(`SELECT title, status, priority FROM roles WHERE id = $1`, [restrictedRole]))[0];
    const routes: Array<[Method, string, object?]> = [
      ['GET', ''], ['PATCH', '', { title: 'Hijacked', status: 'Closed – Cancelled' }], ['DELETE', ''], ['POST', '/regenerate-jd', {}],
      ['GET', '/edit-log'], ['GET', '/activity'], ['GET', '/pipeline'], ['GET', '/comp-benchmark'], ['GET', '/closure-summary.pdf'],
    ];
    for (const who of OUTSIDERS) {
      for (const [method, suffix, body] of routes) {
        const hidden = await http(who, method, `/api/roles/${restrictedRole}${suffix}`, body);
        const gone = await http(who, method, `/api/roles/${GONE.role}${suffix}`, body);
        expect([who, method, suffix, hidden.status, hidden.body], 'same as a nonexistent role').toEqual([who, method, suffix, gone.status, gone.body]);
        expect([401, 200, 201, 202]).not.toContain(hidden.status);
        if (!(who.startsWith('hm_') && ['DELETE', 'POST', 'PATCH'].includes(method) || suffix === '/comp-benchmark' && who.startsWith('hm_'))) expect(hidden.status, `${who} ${method} ${suffix}`).toBe(404);
      }
    }
    const after = (await q(`SELECT title, status, priority FROM roles WHERE id = $1`, [restrictedRole]))[0];
    expect(after, 'the role is exactly as it was').toEqual(before);
    for (const who of ALLOWED) {
      expect((await http(who, 'GET', `/api/roles/${restrictedRole}`)).status).toBe(200);
      expect((await http(who, 'GET', `/api/roles/${restrictedRole}/pipeline`)).status).toBe(200);
      expect((await http(who, 'GET', `/api/roles/${restrictedRole}/activity`)).status).toBe(200);
    }
  });

  test('Application routes: detail, stage, status, screening, notes, founder flag, retry scoring and the portfolio review are all "not found", and change nothing', async () => {
    const snap = async () => (await q(`SELECT stage, status, recruiter_screening_status, founder_review_flag, hr_recruiter_summary FROM applications WHERE id=$1`, [appA]))[0];
    const before = await snap();
    const routes: Array<[Method, string, object?]> = [
      ['GET', ''], ['POST', '/stage', { new_stage: 'Interview Round 2' }], ['POST', '/status', { new_status: 'Rejected', rejection_reason_cats: ['x'] }],
      ['POST', '/screening', { new_screening_status: 'HM Shortlisted' }], ['PATCH', '/notes', { hr_recruiter_summary: 'tampered' }],
      ['POST', '/founder-flag', { set: false }], ['POST', '/retry-scoring', {}], ['GET', '/portfolio-analysis'], ['POST', '/portfolio-analysis', {}],
    ];
    for (const who of OUTSIDERS) {
      for (const [method, suffix, body] of routes) {
        const hidden = await http(who, method, `/api/applications/${appA}${suffix}`, body);
        const gone = await http(who, method, `/api/applications/${GONE.app}${suffix}`, body);
        expect([who, method, suffix, hidden.status, hidden.body]).toEqual([who, method, suffix, gone.status, gone.body]);
        expect([401, 200, 201, 202]).not.toContain(hidden.status);
      }
    }
    expect(await snap(), 'nothing was written').toEqual(before);
    expect((await http('hr2', 'GET', `/api/applications/${appA}`)).status).toBe(200);
    expect((await http('leadership', 'GET', `/api/applications/${appA}/portfolio-analysis`)).status).toBe(200);
  });

  test('Candidate routes: A is "not found" everywhere (also the 409 oracles); B shows no restricted application, activity or edit-log row', async () => {
    const before = (await q(`SELECT current_company, full_name FROM candidates WHERE id=$1`, [candA]))[0];
    const routes: Array<[Method, string, object?]> = [
      ['GET', ''], ['GET', '/activity'], ['GET', '/edit-log'], ['PATCH', '', { current_company: 'Tampered' }], ['DELETE', ''],
      ['POST', '/applications', { role_id: ordinaryRole }],
    ];
    for (const who of HR_TIER_OUTSIDERS) {
      for (const [method, suffix, body] of routes) {
        const hidden = await http(who, method, `/api/candidates/${candA}${suffix}`, body);
        const gone = await http(who, method, `/api/candidates/${GONE.cand}${suffix}`, body);
        expect([who, method, suffix, hidden.status, hidden.body]).toEqual([who, method, suffix, gone.status, gone.body]);
        expect(hidden.status, `${who} ${method} ${suffix}`).toBe(404);
      }
    }
    for (const who of ['hm_alex', 'hm_satyadev'] as Who[]) expect((await http(who, 'GET', `/api/candidates/${candA}`)).status).toBe(404);
    expect((await q(`SELECT current_company, full_name FROM candidates WHERE id=$1`, [candA]))[0], 'candidate A untouched').toEqual(before);
    expect(await exists(`SELECT 1 FROM candidates WHERE id=$1`, [candA])).toBe(true);

    for (const who of OUTSIDERS) {
      const b = await http(who, 'GET', `/api/candidates/${candB}`);
      expect(b.status, who).toBe(200);
      expect(b.body.applications.map((a: { id: string }) => a.id), `${who}: only the ordinary application`).toEqual([appBOrdinary]);
      expect(text(b), who).not.toContain(restrictedRole);
      expect(text(b), who).not.toContain(restrictedTitle);
      const act = await http(who, 'GET', `/api/candidates/${candB}/activity`);
      expect(act.status).toBe(200);
      expect(text(act), `${who}: B's activity`).not.toContain(appB);
      expect(text(act)).not.toContain(restrictedTitle);
      expect(text(await http(who, 'GET', `/api/candidates/${candB}/edit-log`)).includes(restrictedRole)).toBe(false);
    }
    expect((await http('hr2', 'GET', `/api/candidates/${candA}`)).status).toBe(200);
    expect((await http('hr2', 'GET', `/api/candidates/${candB}`)).body.applications.map((a: { id: string }) => a.id)).toEqual(expect.arrayContaining([appB, appBOrdinary]));
  });

  test('Creating or linking a candidate against the restricted role is "Role not found", exactly like an unknown role; a duplicate e-mail does not reveal the hidden candidate', async () => {
    for (const who of HR_TIER_OUTSIDERS) {
      const email = `nobody+${uid()}@example.com`;
      const hidden = await http(who, 'POST', '/api/candidates', { full_name: `Probe ${tag}`, email, role_id: restrictedRole });
      const gone = await http(who, 'POST', '/api/candidates', { full_name: `Probe ${tag}`, email, role_id: 'R98765' });
      expect([who, hidden.status, hidden.body]).toEqual([who, gone.status, gone.body]);
      expect(hidden.status).toBe(400);
      expect(await exists(`SELECT 1 FROM candidates WHERE email = $1`, [email]), 'nothing was created').toBe(false);
      const link = await http(who, 'POST', `/api/candidates/${candC}/applications`, { role_id: restrictedRole });
      expect([link.status, link.body]).toEqual([400, { error: 'Role not found' }]);
      // A's e-mail is on file but A is invisible to this caller: the answer must not carry A's id or name
      const dup = await http(who, 'POST', '/api/candidates', { full_name: 'Someone Else', email: candAEmail });
      expect(dup.status).toBe(409);
      expect(text(dup)).not.toContain(candA);
      expect(text(dup)).not.toContain(`CandA ${tag}`);
    }
    expect(await exists(`SELECT 1 FROM applications WHERE candidate_id=$1 AND role_id=$2`, [candC, restrictedRole])).toBe(false);
  });

  // ─── rounds, reference checks, activity ─────────────────────────────────────────────────────────────────────────────────────────
  test('Interviews and reference checks: an outsider sees no rounds, cannot give feedback (not even the Hiring Manager), cannot add or edit; a listed user can', async () => {
    const roundBefore = (await q(`SELECT overall_assessment, notes, feedback_status FROM interview_rounds WHERE id=$1`, [roundA]))[0];
    const refBefore = (await q(`SELECT reference_call_notes, feedback FROM ref_checks WHERE id=$1`, [refA]))[0];
    for (const who of OUTSIDERS) {
      const list = await http(who, 'GET', `/api/interviews?application_id=${appA}`);
      const gone = await http(who, 'GET', `/api/interviews?application_id=${GONE.app}`);
      expect([who, list.status, list.body]).toEqual([who, gone.status, gone.body]);
      expect(list.body.rounds).toEqual([]);
      const refs = await http(who, 'GET', `/api/ref-checks?application_id=${appA}`);
      expect(refs.body.ref_checks, who).toEqual([]);
      for (const [method, path, body] of [
        ['PATCH', `/api/interviews/${roundA}/feedback`, { overall_assessment: 'tampered', round_recommendation: 'Yes' }],
        ['POST', `/api/interviews/${roundA}/assignment-send`, { mail_body_content: 'x', assignment_link: 'https://example.com/a' }],
        ['POST', `/api/interviews/${roundA}/assignment-submit`, { submission_link: 'https://example.com/s' }],
        ['POST', '/api/interviews', { application_id: appA, round_name: 'Intruder', round_type: 'Standard' }],
        ['POST', '/api/ref-checks', { application_id: appA, reference_name: 'x', reference_number: '1', relationship: 'Colleague', feedback: 'Good' }],
        ['PATCH', `/api/ref-checks/${refA}`, { reference_call_notes: 'tampered' }],
      ] as Array<[Method, string, object]>) {
        const hidden = await http(who, method, path, body);
        const probe = path.replace(roundA, GONE.round).replace(refA, GONE.ref).replace(/application_id.*/, '');
        const goneBody = JSON.parse(JSON.stringify(body).replace(appA, GONE.app));
        const missing = await http(who, method, probe, goneBody);
        expect([who, method, path, hidden.status, hidden.body]).toEqual([who, method, path, missing.status, missing.body]);
        expect([401, 200, 201, 202]).not.toContain(hidden.status);
      }
    }
    expect((await q(`SELECT overall_assessment, notes, feedback_status FROM interview_rounds WHERE id=$1`, [roundA]))[0]).toEqual(roundBefore);
    expect((await q(`SELECT reference_call_notes, feedback FROM ref_checks WHERE id=$1`, [refA]))[0]).toEqual(refBefore);
    expect(await q(`SELECT 1 FROM interview_rounds WHERE application_id=$1`, [appA])).toHaveLength(1);
    expect(await q(`SELECT 1 FROM ref_checks WHERE application_id=$1`, [appA])).toHaveLength(1);
    for (const who of ALLOWED) {
      expect((await http(who, 'GET', `/api/interviews?application_id=${appA}`)).body.rounds).toHaveLength(1);
      expect((await http(who, 'GET', `/api/ref-checks?application_id=${appA}`)).body.ref_checks).toHaveLength(1);
    }
    // a Calendar invite or assignment e-mail names the role: for a restricted role the interviewers must be on its list
    const outsider = await http('hr2', 'POST', '/api/interviews', { application_id: appA, round_name: 'Round 2', round_type: 'Standard', interviewer_emails: [USERS.hr.email] });
    expect(outsider.status).toBe(400);
    expect(outsider.body.error).toMatch(/access list/);
    expect(await q(`SELECT 1 FROM interview_rounds WHERE application_id=$1`, [appA])).toHaveLength(1);
  });

  // ─── dashboards, tasks, agencies: the numbers do not move ───────────────────────────────────────────────────────────────────────
  test('Dashboard, funnel, SLA breaches, sourcing tile, My Tasks, agencies, workspace and queue: for every outsider the numbers are exactly what they were BEFORE the restricted data existed', async () => {
    await cron('/api/cron/sla-check');                       // settle the sweep: the restricted application is now a real SLA breach
    await cron('/api/cron/sourcing-check');
    for (const who of OUTSIDERS) {
      const now = await fingerprint(who);
      // The ONLY legitimate changes are the visible ones made since the baseline: candidate B's application on the ORDINARY role (+1 application,
      // +1 active candidate) and the two candidates B and C themselves (+2 candidates). Every restricted-role contribution must be absent.
      const expected = JSON.parse(JSON.stringify(baseline[who])) as Fingerprint;
      expected.appCount = (expected.appCount ?? 0) + 1;
      expected.candTotal = (expected.candTotal ?? 0) + 2;
      if (!who.startsWith('hm_')) expected.metrics.active_candidates = Number(expected.metrics.active_candidates) + 1;   // a Hiring Manager's dashboard is locked to their own roles
      expect(JSON.stringify(now, null, 1), `${who}: nothing moved but the visible additions`).toEqual(JSON.stringify(expected, null, 1));
    }
  });

  test('...and for a listed user the same surfaces DO include it (so the check above is not vacuous)', async () => {
    for (const who of ALLOWED) {
      const now = await fingerprint(who);
      const was = baseline[who]!;
      expect(now.metrics.open_roles_count, `${who}: one more open role`).toBe((was.metrics.open_roles_count as number) + 1);
      expect(now.metrics.active_candidates, `${who}: A is active (and B's ordinary application, visible to all)`).toBe((was.metrics.active_candidates as number) + 2);
      expect(Number(now.metrics.candidates_score_ge_75), `${who}: A scores 90`).toBeGreaterThan(Number(was.metrics.candidates_score_ge_75));
      expect(Number(now.metrics.sla_breach_total), `${who}: A sits 120 h at Interview Round 1`).toBeGreaterThan(Number(was.metrics.sla_breach_total));
      expect(Number(now.metrics.founder_review_pending), `${who}: A is flagged for Founder review`).toBeGreaterThan(Number(was.metrics.founder_review_pending));
      expect(now.slaByRole.roles).toContain(restrictedRole);
      expect(now.roleList).toContain(restrictedRole);
      expect(now.pending.some(p => p.includes(`|${appA}|`)), `${who}: its pending actions`).toBe(true);
      expect(now.workspace.roles, `${who}: the active plan is in the workspace`).toContain(restrictedRole);
      expect(now.queue.planIds).toContain(planId);
      const ag = (now.agencies as Record<string, [string, string]>).AGN012;
      const ag0 = (was.agencies as Record<string, [string, string]>).AGN012;
      expect(Number(ag[0]), `${who}: the agency submitted A (and B)`).toBe(Number(ag0[0]) + 2);        // A and B (both on the agency; only B was hired)
      expect(Number(ag[1]), `${who}: and B was hired`).toBe(Number(ag0[1]) + 1);
    }
    // the agency totals really are what the SQL says, for both audiences
    const [{ submitted_all }] = await q(`SELECT COUNT(*)::int AS submitted_all FROM applications WHERE agency_id='AGN012' AND status NOT IN ('Rejected','Withdrawn')`);
    expect(Number((await http('hr2', 'GET', '/api/agencies/AGN012')).body.agency.total_submitted)).toBe(submitted_all);
    expect(Number((await http('hr', 'GET', '/api/agencies/AGN012')).body.agency.total_submitted)).toBe(submitted_all - 2);
  });

  test('My Tasks / pending: no outsider is shown a pending action, alert or breach of the restricted role — not even the one addressed to its named Hiring Manager', async () => {
    for (const who of OUTSIDERS) {
      const p = await http(who, 'GET', '/api/dashboard/pending');
      expect(p.status, who).toBe(200);
      expect(leaks(p), who).toEqual([]);
      expect(text(p)).not.toContain(restrictedTitle);
      expect(text(p)).not.toContain(`"${restrictedRole}"`);
      expect(text(p)).not.toContain(`"${appA}"`);
    }
    // a listed user sees the rows (the one with no role_id too, through its application)
    const mine = (await http('hr2', 'GET', '/api/dashboard/pending')).body;
    const types = [...mine.actions, ...mine.alerts].filter((a: { application_id: string }) => a.application_id === appA).map((a: { action_type: string }) => a.action_type);
    expect(types).toEqual(expect.arrayContaining(['Schedule interview', 'HM shortlist review', 'Founder Review']));
    // the named Hiring Manager is not on the list: no task, no role in their lock, an empty dashboard for it
    const alex = await http('hm_alex', 'GET', '/api/dashboard');
    expect(alex.status).toBe(200);
    expect(text(alex)).not.toContain(restrictedRole);
    expect(await exists(`SELECT 1 FROM roles WHERE id=$1 AND hiring_manager_name=$2`, [restrictedRole, userRow.hm_alex.name]), 'the setup really names them').toBe(true);
  });

  // ─── sourcing ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  test('Sourcing: plan view, plan actions, commitments and exceptions are "not found" for an outsider; the queue, workspace, overview, reminders, tile and companies leave the role out', async () => {
    const snap = async () => ({
      plan: (await q(`SELECT status, strategy_note FROM sourcing_plans WHERE id=$1::bigint`, [planId]))[0],
      commitment: (await q(`SELECT status, last_done_at FROM sourcing_commitments WHERE id=$1::bigint`, [commitmentId]))[0],
      exception: exceptionId ? (await q(`SELECT status FROM sourcing_exceptions WHERE id=$1::bigint`, [exceptionId]))[0] : null,
      changes: (await q(`SELECT COUNT(*)::int AS n FROM sourcing_plan_changes WHERE plan_id=$1::bigint`, [planId]))[0].n,
    });
    const before = await snap();
    const routes: Array<[Method, (id: typeof ids) => string, object?]> = [
      ['GET', i => `/api/sourcing/plans/${i.role}`], ['GET', i => `/api/sourcing/plans/${i.role}/advice`], ['GET', i => `/api/sourcing/plans/${i.role}/detail`],
      ['PATCH', i => `/api/sourcing/plans/${i.plan}`, { strategy_note: 'tampered' }], ['POST', i => `/api/sourcing/plans/${i.plan}/activate`, { channels: [{ channel: 'Agency' }] }],
      ['PUT', i => `/api/sourcing/plans/${i.plan}/channel`, { channel: 'Agency', state: 'planned' }],
      ['POST', i => `/api/sourcing/plans/${i.plan}/channel/close`, { channel: 'LinkedIn', reason: 'No longer needed for this role' }],
      ['POST', i => `/api/sourcing/plans/${i.plan}/channel/reopen`, { channel: 'LinkedIn' }],
      ['PATCH', i => `/api/sourcing/plans/${i.plan}/channel-settings`, { channel: 'LinkedIn', weekly_target: 9 }],
      ['PATCH', i => `/api/sourcing/plans/${i.plan}/detail`, {}], ['POST', i => `/api/sourcing/plans/${i.plan}/prefill`, {}],
      ['POST', i => `/api/sourcing/plans/${i.plan}/checkin`, { answers: {} }],
      ['POST', i => `/api/sourcing/commitments/${i.commitment}/complete`, {}], ['POST', i => `/api/sourcing/commitments/${i.commitment}/skip`, { reason: 'Not needed for this role' }],
      ['POST', i => `/api/sourcing/commitments/${i.commitment}/reopen`, {}],
      ['POST', i => `/api/sourcing/exceptions/${i.exception}/resolve`, { path: 'catch_up', reason: 'Will catch up this week' }],
    ];
    const ids = { role: restrictedRole, plan: planId, commitment: commitmentId, exception: exceptionId || '1' };
    const gone = { role: GONE.role, plan: GONE.plan, commitment: GONE.commitment, exception: GONE.exception };
    for (const who of HR_TIER_OUTSIDERS) {
      for (const [method, path, body] of routes) {
        const hidden = await http(who, method, path(ids), body);
        const missing = await http(who, method, path(gone), body);
        expect([who, method, path(ids), hidden.status, hidden.body]).toEqual([who, method, path(ids), missing.status, missing.body]);
        expect([401, 403]).not.toContain(hidden.status);
      }
    }
    for (const who of ['hm_alex', 'hm_satyadev'] as Who[]) {
      const r = await http(who, 'GET', `/api/sourcing/plans/${restrictedRole}`);
      const g = await http(who, 'GET', `/api/sourcing/plans/${GONE.role}`);
      expect([who, r.status, r.body]).toEqual([who, g.status, g.body]);     // even the role's named Hiring Manager gets no read-only view
    }
    expect(await snap(), 'nothing about the plan was written').toEqual(before);

    for (const who of HR_TIER_OUTSIDERS) {
      for (const path of ['/api/sourcing/workspace', '/api/sourcing/queue', '/api/sourcing/overview', '/api/sourcing/reminders', '/api/dashboard/sourcing', '/api/sourcing/companies']) {
        const r = await http(who, 'GET', path);
        expect(r.status, `${who} ${path}`).toBe(200);
        expect(leaks(r), `${who} ${path}`).toEqual([]);
        expect(text(r), `${who} ${path}`).not.toContain(restrictedTitle);
      }
    }
    // a listed user works the plan as usual
    for (const who of ALLOWED) {
      const view = await http(who, 'GET', `/api/sourcing/plans/${restrictedRole}`);
      expect(view.status).toBe(200);
      expect(view.body.plan?.status ?? view.body.plan_status).toBeTruthy();
      expect(text(await http(who, 'GET', '/api/sourcing/workspace'))).toContain(restrictedRole);
      expect(text(await http(who, 'GET', '/api/sourcing/queue'))).toContain(restrictedRole);
    }
    const edit = await http('hr2', 'PATCH', `/api/sourcing/plans/${planId}`, { strategy_note: `Strategy ${tag}` });
    expect([edit.status, edit.body?.error]).toEqual([200, undefined]);
    expect((await q(`SELECT strategy_note FROM sourcing_plans WHERE id=$1::bigint`, [planId]))[0].strategy_note).toBe(`Strategy ${tag}`);
  });

  test('Sourcing: a blocker owner for a restricted role must be on its allow-list', async () => {
    if (!exceptionId) test.skip(true, 'no exception to resolve');
    const bad = await http('hr2', 'POST', `/api/sourcing/exceptions/${exceptionId}/resolve`, {
      path: 'blocker', reason: 'Waiting on someone', blocker_owner_user_id: userRow.hr.id, blocker_due: '2099-01-01',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/access to this role/);
    expect((await q(`SELECT status FROM sourcing_exceptions WHERE id=$1::bigint`, [exceptionId]))[0].status).toBe('open');
  });

  // ─── nothing in a request restricts or un-restricts a role ──────────────────────────────────────────────────────────────────────
  test('The flag and the list are SQL-only: POST /roles and PATCH /roles/:id ignore is_restricted and role_access; the ingest route does too', async () => {
    const poison = { is_restricted: true, role_access: [userRow.hr.id], allowed_user_ids: [userRow.hr.id] };
    const created = await http('hr2', 'POST', '/api/roles', { title: `Created ${tag}`, department: 'Sales', priority: 'P2', hiring_manager_name: 'Someone', ...poison });
    expect([created.status, created.body?.error]).toEqual([201, undefined]);
    roleIds.push(created.body.role.id);
    expect((await q(`SELECT is_restricted FROM roles WHERE id=$1`, [created.body.role.id]))[0].is_restricted).toBe(false);
    expect(await q(`SELECT 1 FROM role_access WHERE role_id=$1`, [created.body.role.id])).toHaveLength(0);

    const patched = await http('hr2', 'PATCH', `/api/roles/${ordinaryRole}`, { remarks: undefined, additional_remarks: 'edited', ...poison });
    expect(patched.status).toBe(200);
    expect((await q(`SELECT is_restricted FROM roles WHERE id=$1`, [ordinaryRole]))[0].is_restricted).toBe(false);
    expect(await q(`SELECT 1 FROM role_access WHERE role_id=$1`, [ordinaryRole])).toHaveLength(0);

    // a listed user cannot un-restrict the role through the API either
    const unrestrict = await http('hr2', 'PATCH', `/api/roles/${restrictedRole}`, { additional_remarks: 'x', is_restricted: false });
    expect(unrestrict.status).toBe(200);
    expect((await q(`SELECT is_restricted FROM roles WHERE id=$1`, [restrictedRole]))[0].is_restricted).toBe(true);
    expect(await q(`SELECT 1 FROM role_access WHERE role_id=$1`, [restrictedRole])).toHaveLength(2);
  });

  // ─── persona never grants access ───────────────────────────────────────────────────────────────────────────────────────────────
  test('Changing who is listed changes who sees the role, whatever their persona (after the 5-second cache)', async () => {
    // Aaron (hr_recruiter) is added and the Super Admin is added: now they see it; Garima is removed: now she does not
    await client.query(`INSERT INTO role_access (role_id, user_id) VALUES ($1,$2),($1,$3)`, [restrictedRole, userRow.hr.id, userRow.super_admin.id]);
    await client.query(`DELETE FROM role_access WHERE role_id=$1 AND user_id=$2`, [restrictedRole, userRow.hr2.id]);
    await sleep(CACHE_WAIT_MS);
    try {
      for (const who of ['hr', 'super_admin', 'leadership'] as Who[]) expect((await http(who, 'GET', `/api/roles/${restrictedRole}`)).status, `${who} is listed now`).toBe(200);
      for (const who of ['hr2', 'hm_alex', 'hm_satyadev'] as Who[]) {
        const r = await http(who, 'GET', `/api/roles/${restrictedRole}`);
        const g = await http(who, 'GET', `/api/roles/${GONE.role}`);
        expect([who, r.status, r.body]).toEqual([who, g.status, g.body]);
        expect(r.status).toBe(404);
      }
    } finally {
      await client.query(`DELETE FROM role_access WHERE role_id=$1 AND user_id = ANY($2::uuid[])`, [restrictedRole, [userRow.hr.id, userRow.super_admin.id]]);
      await client.query(`INSERT INTO role_access (role_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [restrictedRole, userRow.hr2.id]);
      await sleep(CACHE_WAIT_MS);
    }
    expect((await http('hr2', 'GET', `/api/roles/${restrictedRole}`)).status).toBe(200);
    expect((await http('hr', 'GET', `/api/roles/${restrictedRole}`)).status).toBe(404);
  });

  test('An unrestricted role is untouched: every persona still sees the ordinary role, its application and its candidates', async () => {
    for (const who of Object.keys(USERS) as Who[]) {
      expect((await http(who, 'GET', `/api/roles/${ordinaryRole}`)).status, who).toBe(200);
      expect((await http(who, 'GET', `/api/applications/${ordinaryApp}`)).status, who).toBe(200);
    }
    for (const who of HR_TIER_OUTSIDERS) expect((await http(who, 'GET', `/api/candidates/${ordinaryCand}`)).status).toBe(200);
  });

  // ─── fail closed ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
  test('When the restricted-roles lookup fails the API answers 503 "Could not verify role access" for everybody — it never falls back to "nothing is restricted"', async () => {
    await client.query('ALTER TABLE role_access RENAME TO role_access_pw18');
    try {
      await sleep(CACHE_WAIT_MS);
      for (const who of ['hr', 'hr2', 'super_admin', 'hm_alex'] as Who[]) {
        for (const path of ['/api/roles', `/api/roles/${restrictedRole}`, `/api/applications/${appA}`, '/api/dashboard/pending']) {
          const r = await http(who, 'GET', path);
          expect([who, path, r.status, r.body]).toEqual([who, path, 503, { error: 'Could not verify role access' }]);
        }
      }
    } finally {
      await client.query('ALTER TABLE IF EXISTS role_access_pw18 RENAME TO role_access');
      await sleep(CACHE_WAIT_MS);
    }
    expect((await http('hr2', 'GET', `/api/roles/${restrictedRole}`)).status).toBe(200);
    expect((await http('hr', 'GET', `/api/roles/${restrictedRole}`)).status).toBe(404);
  });

  // ─── what the restriction does not touch: the secret-protected routes carry no user ─────────────────────────────────────────────
  test('Anonymous requests are still 401 (never a 404 that would say the id exists)', async () => {
    for (const path of [`/api/roles/${restrictedRole}`, `/api/applications/${appA}`, `/api/candidates/${candA}`, `/api/applications/${appA}/portfolio-analysis`, `/api/sourcing/plans/${restrictedRole}`]) {
      const r = await request.get(`${process.env.TEST_API_URL || 'http://localhost:4000'}${path}`);
      expect([path, r.status()]).toEqual([path, 401]);
    }
  });
});
