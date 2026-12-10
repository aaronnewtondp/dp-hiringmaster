import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Restricted roles, across the WHOLE app (server.ts): every route of the real Express app and how it treats a restricted role.
//
// A role with roles.is_restricted is visible only to the users on its role_access allow-list; a persona (HR, Leadership, Super Admin,
// the named Hiring Manager) never grants access. VISIBILITY below is the explicit classification of EVERY route, the way
// routes.authMatrix.test.ts's GATES says who may call it:
//
//   guarded-param    an :id route guarded by a router.param (or by the role id itself being on the hidden list)
//   handler-checked  a route that resolves its id (or a body / query id) to a role inside the handler, before any write
//   list-filtered    a list / count / aggregate: the hidden set must reach the SQL as a bound parameter
//   not-role-data    nothing role-scoped to hide (with the reason written down)
//   no-user          secret-header / cron / public routes: no user, so no allow-list to apply (ids and counts only, documented)
//
// The table must equal the app's route table, so a NEW route fails "every route is classified" until someone decides which of these it is.
// What is proved per class (real routers, real authenticate / require* middleware, real JWTs; only the database and the outside world are replaced):
//   * a hidden id answers EXACTLY what a nonexistent id answers (same status, same body), for every persona that is not on the list
//     (HR, Leadership, Hiring Manager, and a Super Admin who is not listed), with no write and no transaction;
//   * a listed user gets past the guard (their answer differs from "not found", or the handler went on to read more);
//   * a list route hands the hidden role set to the database as a bound parameter, for the outsiders, and never for a listed user or
//     when nothing is restricted;
//   * a failed restricted-roles lookup is a 503 on every authenticated route (fail closed), an anonymous request is still a 401 (never a 404);
//   * no request can set the flag or the allow-list.
// The SQL itself (that the predicate really removes the rows) is proved against a real Postgres by hms-tests-final/tests/db/18-restricted-role.spec.ts.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

vi.hoisted(() => { process.env.VERCEL = '1'; process.env.NODE_ENV = 'test'; });
vi.mock('dotenv/config', () => ({}));
vi.mock('./db/index.js', async () => (await import('./test/fakeDb.js')).dbModule());
vi.mock('@anthropic-ai/sdk', async () => (await import('./test/externalMocks.js')).anthropicSdk());
vi.mock('googleapis', async () => (await import('./test/externalMocks.js')).googleapis());
vi.mock('@vercel/queue', async () => (await import('./test/externalMocks.js')).vercelQueue());
vi.mock('./jobs/slaChecker.js', async (orig) => ({ ...(await orig<typeof import('./jobs/slaChecker.js')>()), runSlaCheck: vi.fn(async () => undefined), sendDailyDigest: vi.fn(async () => undefined) }));
vi.mock('./jobs/sourcingChecker.js', async (orig) => ({ ...(await orig<typeof import('./jobs/sourcingChecker.js')>()), maybeRunSourcingCheck: vi.fn(async () => undefined), runSourcingCheck: vi.fn(async () => ({})) }));

// routeHarness FIRST (it stamps the mount paths before server.ts builds the app).
import {
  ApiClient, TEST_JWT_SECRET, TEST_USERS, concretePath, listRoutes, setEnv, type Actor,
} from './test/routeHarness.js';
import app from './server.js';
import { fakeDb } from './test/fakeDb.js';
import { setRestrictedRoles, clearRestrictedRoles } from './test/restrictedRoles.js';
import type { JwtPayload } from './types/index.js';

// ─── the cast ────────────────────────────────────────────────────────────────────────────────────────────────────
const HIDDEN_ROLE = 'R0023';
/** The one person on the allow-list: the seeded Super Admin of the harness. Everyone else, whatever the persona, is an outsider. */
const ALLOWED: JwtPayload = TEST_USERS.super_admin;
const UNLISTED_SUPER_ADMIN: JwtPayload = { userId: 'U9010', email: 'other.admin@example.test', name: 'Other Admin', persona: 'super_admin' };
const OUTSIDERS: Array<[string, Actor]> = [
  ['hr_recruiter', 'hr_recruiter'],
  ['leadership', 'leadership'],
  ['hiring_manager', 'hiring_manager'],
  ['super_admin who is not on the list', UNLISTED_SUPER_ADMIN],
];
const HR_TIER_OUTSIDERS = OUTSIDERS.filter(([n]) => n !== 'hiring_manager');

type Kind = 'role' | 'app' | 'cand' | 'round' | 'refcheck' | 'num';
/** [an id that exists on the hidden role, an id that exists nowhere] */
const IDS: Record<Kind, [string, string]> = {
  role: [HIDDEN_ROLE, 'R7777'],
  app: ['A9023', 'A9000'],
  cand: ['C9023', 'C9000'],
  round: ['IR9023', 'IR9000'],
  refcheck: ['RC9023', 'RC9000'],
  num: ['9023', '9000'],
};

interface Call { path: string; body?: unknown }
type Entry =
  | { cls: 'not-role-data' | 'no-user'; why: string }
  | { cls: 'list-filtered'; call?: Call }
  | {
      cls: 'guarded-param' | 'handler-checked';
      kind: Kind;
      call: (id: string) => Call;
      /** The route has never 404'd for an unknown id; a hidden id answers what an unknown one does (200 with an empty / null payload). */
      softMissing?: true;
    };

const g = (kind: Kind, call: (id: string) => Call, cls: 'guarded-param' | 'handler-checked' = 'guarded-param', softMissing?: true): Entry =>
  ({ cls, kind, call, ...(softMissing ? { softMissing } : {}) });
const NOT_DATA = (why: string): Entry => ({ cls: 'not-role-data', why });
const NO_USER = (why: string): Entry => ({ cls: 'no-user', why });
const LIST = (call?: Call): Entry => ({ cls: 'list-filtered', ...(call ? { call } : {}) });

const SECRET_ROUTE = 'a shared-secret / cron route: it carries no user, so there is no allow-list to apply; it returns ids and counts only (an operator who holds the secret is documented as able to see them)';

const VISIBILITY: Record<string, Entry> = {
  'GET /health': NO_USER('public'),
  'POST /api/auth/login': NO_USER('public'),
  'POST /api/auth/google': NO_USER('public'),
  'POST /api/auth/logout': NO_USER('public'),
  'GET /api/auth/me': NOT_DATA('the caller\'s own account'),

  'POST /api/roles/ingest': NO_USER(SECRET_ROUTE),
  'POST /api/candidates/ingest': NO_USER(SECRET_ROUTE),
  'POST /api/applications/portfolio-backfill': NO_USER(SECRET_ROUTE),
  'POST /api/applications/scoring-backfill': NO_USER(SECRET_ROUTE),
  'POST /api/cron/sla-check': NO_USER(SECRET_ROUTE),
  'POST /api/cron/email-digest': NO_USER('cron: the digest query itself excludes restricted roles (jobs/slaChecker.restricted.test.ts)'),
  'GET /api/cron/sourcing-check': NO_USER('cron: the sourcing digests exclude restricted roles (services/sourcing.restricted.test.ts)'),
  'POST /api/cron/sourcing-check': NO_USER('cron: the sourcing digests exclude restricted roles (services/sourcing.restricted.test.ts)'),

  // ── roles ──
  'GET /api/roles': LIST(),
  'GET /api/roles/filter-options': LIST(),
  'GET /api/roles/:id': g('role', id => ({ path: `/api/roles/${id}` })),
  'POST /api/roles': NOT_DATA('creates a Draft role; is_restricted and the allow-list are never read from the body (pinned below and in roles.restricted.test.ts)'),
  'DELETE /api/roles/:id': g('role', id => ({ path: `/api/roles/${id}` })),
  'POST /api/roles/:id/regenerate-jd': g('role', id => ({ path: `/api/roles/${id}/regenerate-jd`, body: {} })),
  'POST /api/roles/:id/rerender-jd': g('role', id => ({ path: `/api/roles/${id}/rerender-jd`, body: {} })),
  'PATCH /api/roles/:id': g('role', id => ({ path: `/api/roles/${id}`, body: { title: 'x' } })),
  'GET /api/roles/:id/edit-log': g('role', id => ({ path: `/api/roles/${id}/edit-log` })),
  'GET /api/roles/:id/activity': g('role', id => ({ path: `/api/roles/${id}/activity` })),
  'GET /api/roles/:id/pipeline': g('role', id => ({ path: `/api/roles/${id}/pipeline` })),
  'GET /api/roles/:id/comp-benchmark': g('role', id => ({ path: `/api/roles/${id}/comp-benchmark` })),
  'GET /api/roles/:id/closure-summary.pdf': g('role', id => ({ path: `/api/roles/${id}/closure-summary.pdf` })),

  // ── candidates (shared across roles: a candidate whose only applications are hidden is hidden; see candidates.restricted.test.ts) ──
  'GET /api/candidates': LIST(),
  'GET /api/candidates/unmatched': LIST(),
  'GET /api/candidates/:id': g('cand', id => ({ path: `/api/candidates/${id}` })),
  'POST /api/candidates': NOT_DATA('creates a candidate; a hidden body role_id answers like an unknown role (pinned below)'),
  'POST /api/candidates/:id/applications': g('cand', id => ({ path: `/api/candidates/${id}/applications`, body: { role_id: 'R0001' } })),
  'PATCH /api/candidates/:id': g('cand', id => ({ path: `/api/candidates/${id}`, body: { current_company: 'x' } })),
  'DELETE /api/candidates/:id': g('cand', id => ({ path: `/api/candidates/${id}` })),
  'GET /api/candidates/:id/edit-log': g('cand', id => ({ path: `/api/candidates/${id}/edit-log` })),
  'GET /api/candidates/:id/activity': g('cand', id => ({ path: `/api/candidates/${id}/activity` })),

  // ── applications ──
  'GET /api/applications': LIST(),
  'GET /api/applications/:id': g('app', id => ({ path: `/api/applications/${id}` })),
  'GET /api/applications/:id/portfolio-analysis': g('app', id => ({ path: `/api/applications/${id}/portfolio-analysis` }), 'handler-checked'),
  'POST /api/applications/:id/portfolio-analysis': g('app', id => ({ path: `/api/applications/${id}/portfolio-analysis`, body: {} }), 'handler-checked'),
  'POST /api/applications/:id/role-screening': g('app', id => ({ path: `/api/applications/${id}/role-screening`, body: {} }), 'handler-checked'),
  'POST /api/applications/:id/stage': g('app', id => ({ path: `/api/applications/${id}/stage`, body: { new_stage: 'Interview Round 1' } })),
  'POST /api/applications/:id/status': g('app', id => ({ path: `/api/applications/${id}/status`, body: { new_status: 'Hold for Future' } })),
  'POST /api/applications/:id/screening': g('app', id => ({ path: `/api/applications/${id}/screening`, body: { new_screening_status: 'HM Shortlisted' } })),
  'PATCH /api/applications/:id/notes': g('app', id => ({ path: `/api/applications/${id}/notes`, body: { hr_recruiter_summary: 'x' } })),
  'POST /api/applications/:id/founder-flag': g('app', id => ({ path: `/api/applications/${id}/founder-flag`, body: { set: true } })),
  'POST /api/applications/:id/retry-scoring': g('app', id => ({ path: `/api/applications/${id}/retry-scoring`, body: {} })),

  // ── interviews and reference checks (resolved to the application's role inside the handler / the statement) ──
  'GET /api/interviews': g('app', id => ({ path: `/api/interviews?application_id=${id}` }), 'handler-checked', true),
  'POST /api/interviews': g('app', id => ({ path: '/api/interviews', body: { application_id: id, round_name: 'Round 1', round_type: 'Standard' } }), 'handler-checked'),
  'PATCH /api/interviews/:id/feedback': g('round', id => ({ path: `/api/interviews/${id}/feedback`, body: { feedback_text: 'x', feedback_recommendation: 'Yes' } }), 'handler-checked'),
  'POST /api/interviews/:id/assignment-send': g('round', id => ({ path: `/api/interviews/${id}/assignment-send`, body: { mail_body_content: 'x', assignment_link: 'https://example.test/a' } }), 'handler-checked'),
  'POST /api/interviews/:id/assignment-submit': g('round', id => ({ path: `/api/interviews/${id}/assignment-submit`, body: { submission_link: 'https://example.test/s' } }), 'handler-checked'),
  'GET /api/ref-checks': g('app', id => ({ path: `/api/ref-checks?application_id=${id}` }), 'handler-checked', true),
  'POST /api/ref-checks': g('app', id => ({ path: '/api/ref-checks', body: { application_id: id, reference_name: 'n', reference_number: '1', relationship: 'r', feedback: 'f' } }), 'handler-checked'),
  'PATCH /api/ref-checks/:id': g('refcheck', id => ({ path: `/api/ref-checks/${id}`, body: { feedback: 'x' } }), 'handler-checked'),

  // ── dashboard ──
  'GET /api/dashboard': LIST(),
  'GET /api/dashboard/funnel-snapshot': LIST(),
  'GET /api/dashboard/sla-by-role': LIST(),
  'GET /api/dashboard/sourcing': LIST(),
  'GET /api/dashboard/pending': LIST(),

  // ── agencies: the role-derived totals are filtered; the agency itself is not role data ──
  'GET /api/agencies': LIST(),
  'GET /api/agencies/:id': LIST(),
  'POST /api/agencies': NOT_DATA('an agency is not role data'),
  'PATCH /api/agencies/:id': NOT_DATA('an agency is not role data'),
  'GET /api/agencies/:id/edit-log': NOT_DATA('an agency\'s own edit log: no role ids'),

  'GET /api/assignment-repo': NOT_DATA('the shared assignment repository: no role ids'),
  'GET /api/assignment-repo/:id': NOT_DATA('the shared assignment repository: no role ids'),
  'POST /api/assignment-repo': NOT_DATA('the shared assignment repository: no role ids'),
  'PATCH /api/assignment-repo/:id': NOT_DATA('the shared assignment repository: no role ids'),

  'GET /api/eval-questions': NOT_DATA('the shared question bank: no role ids'),
  'POST /api/eval-questions': NOT_DATA('the shared question bank: no role ids'),
  'GET /api/comp-benchmarks': NOT_DATA('market benchmarks keyed by role family, not by role id'),
  'PATCH /api/comp-benchmarks/:id': NOT_DATA('market benchmarks keyed by role family, not by role id'),

  'GET /api/users': NOT_DATA('user management (super_admin)'),
  'POST /api/users': NOT_DATA('user management (super_admin)'),
  'PATCH /api/users/:id': NOT_DATA('user management (super_admin)'),

  // ── sourcing ──
  'GET /api/sourcing/status': NOT_DATA('module flag and settings'),
  'GET /api/sourcing/settings': NOT_DATA('module settings'),
  'PUT /api/sourcing/settings': NOT_DATA('module settings'),
  'GET /api/sourcing/people': NOT_DATA('the people picker; the blocker owner chosen for a restricted role is validated against its allow-list (sourcing.restricted.test.ts)'),
  'GET /api/sourcing/workspace': LIST(),
  'GET /api/sourcing/plans/:roleId': g('role', id => ({ path: `/api/sourcing/plans/${id}` })),
  'GET /api/sourcing/plans/:roleId/advice': g('role', id => ({ path: `/api/sourcing/plans/${id}/advice` }), 'guarded-param', true),
  'POST /api/sourcing/plans/:planId/activate': g('num', id => ({ path: `/api/sourcing/plans/${id}/activate`, body: { channels: [{ channel: 'LinkedIn' }] } }), 'handler-checked'),
  'PATCH /api/sourcing/plans/:planId': g('num', id => ({ path: `/api/sourcing/plans/${id}`, body: { strategy_note: 'x' } }), 'handler-checked'),
  'PUT /api/sourcing/plans/:planId/channel': g('num', id => ({ path: `/api/sourcing/plans/${id}/channel`, body: { channel: 'LinkedIn', state: 'planned' } }), 'handler-checked'),
  'POST /api/sourcing/plans/:planId/channel/close': g('num', id => ({ path: `/api/sourcing/plans/${id}/channel/close`, body: { channel: 'LinkedIn', reason: 'The channel is not needed for this role any more' } }), 'handler-checked'),
  'POST /api/sourcing/plans/:planId/channel/reopen': g('num', id => ({ path: `/api/sourcing/plans/${id}/channel/reopen`, body: { channel: 'LinkedIn' } }), 'handler-checked'),
  'PATCH /api/sourcing/plans/:planId/channel-settings': g('num', id => ({ path: `/api/sourcing/plans/${id}/channel-settings`, body: { channel: 'LinkedIn', posting_url: 'https://example.test', weekly_target: 5 } }), 'handler-checked'),
  'POST /api/sourcing/commitments/:id/complete': g('num', id => ({ path: `/api/sourcing/commitments/${id}/complete`, body: {} }), 'handler-checked'),
  'POST /api/sourcing/commitments/:id/skip': g('num', id => ({ path: `/api/sourcing/commitments/${id}/skip`, body: { reason: 'Not needed for this role any more' } }), 'handler-checked'),
  'POST /api/sourcing/commitments/:id/reopen': g('num', id => ({ path: `/api/sourcing/commitments/${id}/reopen`, body: {} }), 'handler-checked'),
  'POST /api/sourcing/exceptions/:id/resolve': g('num', id => ({ path: `/api/sourcing/exceptions/${id}/resolve`, body: { path: 'catch_up', reason: 'Catching up this week' } }), 'handler-checked'),
  'GET /api/sourcing/queue': LIST(),
  'GET /api/sourcing/templates': NOT_DATA('plan templates: no role ids'),
  'PUT /api/sourcing/templates/:key': NOT_DATA('plan templates: no role ids'),
  'GET /api/sourcing/plans/:roleId/detail': g('role', id => ({ path: `/api/sourcing/plans/${id}/detail` }), 'guarded-param', true),
  'PATCH /api/sourcing/plans/:planId/detail': g('num', id => ({ path: `/api/sourcing/plans/${id}/detail`, body: {} }), 'handler-checked'),
  'POST /api/sourcing/plans/:planId/template': g('num', id => ({ path: `/api/sourcing/plans/${id}/template`, body: { template_key: 'x' } }), 'handler-checked'),
  'POST /api/sourcing/plans/:planId/prefill': g('num', id => ({ path: `/api/sourcing/plans/${id}/prefill`, body: {} }), 'handler-checked'),
  'POST /api/sourcing/plans/:planId/checkin': g('num', id => ({ path: `/api/sourcing/plans/${id}/checkin`, body: { answers: {} } }), 'handler-checked'),
  'POST /api/sourcing/outreach/upload': LIST({ path: '/api/sourcing/outreach/upload', body: { csv: 'role_id,profile,date\nR0023,x,2026-01-01', filename: 'o.csv' } }),
  'GET /api/sourcing/reminders': LIST(),
  'GET /api/sourcing/overview': LIST(),
  'GET /api/sourcing/detail-settings': NOT_DATA('module settings'),
  'PUT /api/sourcing/detail-settings': NOT_DATA('module settings'),
  'GET /api/sourcing/company-lists': NOT_DATA('the shared company-list names'),
  'GET /api/sourcing/companies': LIST(),
  'POST /api/sourcing/companies/import': NOT_DATA('the shared company directory: writes only'),
  'GET /api/sourcing/companies/:id': LIST(),
  'POST /api/sourcing/companies': NOT_DATA('the shared company directory: writes only'),
  'PATCH /api/sourcing/companies/:id': NOT_DATA('the shared company directory: writes only'),
  'POST /api/sourcing/companies/:id/exclude': NOT_DATA('the shared company directory: writes only'),
  'POST /api/sourcing/companies/:id/checked': NOT_DATA('the shared company directory: writes only'),
  'DELETE /api/sourcing/companies/:id': NOT_DATA('the shared company directory: writes only'),
};

// ─── harness ─────────────────────────────────────────────────────────────────────────────────────────────────────
const api = new ApiClient(app);
let restoreEnv: () => void = () => undefined;
const SECRETS = { ROLE_INGEST_SECRET: 'role-ingest-test-secret', CANDIDATE_INGEST_SECRET: 'candidate-ingest-test-secret', CRON_SECRET: 'cron-test-secret' };

beforeAll(async () => { await api.start(); });
afterAll(async () => { await api.stop(); });
beforeEach(() => {
  fakeDb.reset();
  clearRestrictedRoles();
  restoreEnv = setEnv({ JWT_SECRET: TEST_JWT_SECRET, SOURCING_ENABLED: 'true', ...SECRETS });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { restoreEnv(); clearRestrictedRoles(); vi.restoreAllMocks(); });

const rows = Object.entries(VISIBILITY).map(([key, entry]) => {
  const [method, ...rest] = key.split(' ');
  return { key, method, pattern: rest.join(' '), entry };
});
const guardedRows = rows.flatMap(r => (r.entry.cls === 'guarded-param' || r.entry.cls === 'handler-checked' ? [{ ...r, entry: r.entry }] : []));
const listRows = rows.flatMap(r => (r.entry.cls === 'list-filtered' ? [{ ...r, entry: r.entry }] : []));
const authenticatedRows = rows.filter(r => !['no-user'].includes(r.entry.cls));

/** Everything the fake database "holds" lives on the hidden role: a statement that is handed the hidden set matches no row (what the SQL predicate does), any other read finds it. */
const UNIVERSAL_ROW = {
  id: 'X9023', role_id: HIDDEN_ROLE, application_id: 'A9023', candidate_id: 'C9023', plan_id: '9023', round_type: 'Standard',
  interviewer_emails: null, status: 'Active', stage: 'Applied and Screened', title: 'VP - B2B Sales', hiring_manager_name: null, is_restricted: true,
};
const isHiddenSet = (p: unknown) => Array.isArray(p) && p.length > 0 && p.every(x => x === HIDDEN_ROLE);
const carriesHiddenSet = (params: unknown[]) => params.some(isHiddenSet);

function hiddenWorld() {
  fakeDb.when(/./, (params, sql) => {
    if (carriesHiddenSet(params)) return [];
    if (/^(INSERT|UPDATE|DELETE)\b/i.test(sql) && !/RETURNING/i.test(sql)) return [];
    return [UNIVERSAL_ROW];
  });
}

/** Start from a clean fake, restrict R0023 to the one allowed user (or to nobody restricted at all), and optionally put the data on the hidden role. */
function arrange(opts: { world: 'hidden' | 'missing'; restricted?: boolean }) {
  fakeDb.reset();
  clearRestrictedRoles();
  if (opts.restricted !== false) setRestrictedRoles([{ id: HIDDEN_ROLE, allowed: [ALLOWED.userId] }]);
  if (opts.world === 'hidden') hiddenWorld();
}

const urlOf = (call: Call) => call.path;
async function send(method: string, call: Call, as: Actor | undefined) {
  return api.request(method, urlOf(call), { as: as ?? null, body: method === 'GET' ? undefined : (call.body ?? {}) });
}
const answer = (res: { status: number; body: unknown }) => ({ status: res.status, body: res.body });

// ─── 1. the table is the app ─────────────────────────────────────────────────────────────────────────────────────
describe('every route of the app is classified for restricted roles', () => {
  it('VISIBILITY lists exactly the routes the app answers: a NEW route fails here until it is classified', () => {
    const actual = listRoutes(app).map(r => `${r.method} ${r.path}`).sort();
    const documented = Object.keys(VISIBILITY).sort();
    const undocumented = actual.filter(k => !documented.includes(k));
    const stale = documented.filter(k => !actual.includes(k));
    // A new route lands in `undocumented`: decide whether it is guarded (by id), list-filtered, not role data or secret-only, and add it above.
    expect({ undocumented, stale }).toEqual({ undocumented: [], stale: [] });
    expect(actual).toHaveLength(114);
  });

  it('every classification carries what it needs (a reason for "not role data" / "no user", a request for a guarded route)', () => {
    for (const r of rows) {
      const e = r.entry;
      if (e.cls === 'not-role-data' || e.cls === 'no-user') expect(e.why.length, r.key).toBeGreaterThan(5);
      if (e.cls === 'guarded-param' || e.cls === 'handler-checked') {
        const [hiddenId, missingId] = IDS[e.kind];
        expect(JSON.stringify(e.call(hiddenId)), r.key).toContain(hiddenId);
        expect(JSON.stringify(e.call(missingId)), r.key).toContain(missingId);
      }
    }
  });

  it('a route that takes an id in its path is never left "not role data" unless the table says why (the dozen shared-directory / account routes)', () => {
    const withParam = rows.filter(r => /:\w+/.test(r.pattern) && r.entry.cls === 'not-role-data').map(r => r.key).sort();
    // These carry an :id that is NOT a role, application, candidate, round, plan, commitment or exception: a user, an agency, a
    // benchmark, an assignment, a template or a company. Adding to this list is the conscious step; the reasons are in VISIBILITY.
    expect(withParam).toEqual([
      'DELETE /api/sourcing/companies/:id',
      'GET /api/agencies/:id/edit-log',
      'GET /api/assignment-repo/:id',
      'PATCH /api/agencies/:id',
      'PATCH /api/assignment-repo/:id',
      'PATCH /api/comp-benchmarks/:id',
      'PATCH /api/sourcing/companies/:id',
      'PATCH /api/users/:id',
      'POST /api/sourcing/companies/:id/checked',
      'POST /api/sourcing/companies/:id/exclude',
      'PUT /api/sourcing/templates/:key',
    ]);
  });
});

// ─── 2. a hidden id answers exactly what a missing id answers ────────────────────────────────────────────────────
describe('guarded routes: a hidden id answers what a nonexistent id answers, for every persona that is not on the allow-list', () => {
  it.each(guardedRows.map(r => [r.key, r] as const))('%s', async (_key, r) => {
    const e = r.entry;
    const [hiddenId, missingId] = IDS[e.kind];
    let hrHiddenStatements = '';

    for (const [name, actor] of OUTSIDERS) {
      arrange({ world: 'hidden' });
      const hidden = answer(await send(r.method, e.call(hiddenId), actor));
      const hiddenWrites = fakeDb.writes();
      const hiddenTx = fakeDb.tx.started;
      if (name === 'hr_recruiter') hrHiddenStatements = JSON.stringify(fakeDb.statements());

      arrange({ world: 'missing' });
      const missing = answer(await send(r.method, e.call(missingId), actor));

      // identical to a nonexistent id: same status, same body (never a 403 that confirms the id exists, never a 401 that signs the user out)
      expect([name, hidden]).toEqual([name, missing]);
      expect(hidden.status, name).not.toBe(401);
      // nothing was written, started or sent for a hidden role
      // (a statement that carries the hidden set in its own WHERE, like PATCH /ref-checks/:id's UPDATE, matches no row: it changes nothing)
      expect(hiddenWrites.filter(w => !carriesHiddenSet(w.params)), `${name} wrote`).toEqual([]);
      expect(hiddenTx, `${name} opened a transaction`).toBe(0);
      if (!e.softMissing && ![403].includes(hidden.status)) expect([name, hidden.status]).toEqual([name, 404]);
      if (!e.softMissing && hidden.status === 404) expect(typeof (hidden.body as { error?: unknown }).error, name).toBe('string');
      // the HR-tier personas reach the 404 itself; a hiring_manager is turned away earlier (403) on an HR-only route, exactly as for a missing id
      if (!e.softMissing && name !== 'hiring_manager') expect([name, hidden.status]).toEqual([name, 404]);
      if (e.softMissing && name !== 'hiring_manager') expect([name, hidden.status]).toEqual([name, 200]);
    }

    // the person on the allow-list gets past the guard: their answer is not the "not found" one, or the handler read on
    arrange({ world: 'hidden' });
    const allowed = answer(await send(r.method, e.call(hiddenId), ALLOWED));
    const allowedStatements = JSON.stringify(fakeDb.statements());
    arrange({ world: 'missing' });
    const missingForAllowed = answer(await send(r.method, e.call(missingId), ALLOWED));
    const passedTheGuard = JSON.stringify(allowed) !== JSON.stringify(missingForAllowed) || allowedStatements !== hrHiddenStatements;
    expect({ route: r.key, passedTheGuard, allowed, allowedStatements, hrHiddenStatements }).toMatchObject({ passedTheGuard: true });
  });

  it('persona never grants access: with only the HR user on the list, Leadership, a Super Admin and the Hiring Manager are all turned away, and the HR user is not', async () => {
    const sample = guardedRows.filter(r => ['GET /api/roles/:id', 'GET /api/applications/:id', 'GET /api/candidates/:id', 'PATCH /api/ref-checks/:id'].includes(r.key));
    expect(sample).toHaveLength(4);
    for (const r of sample) {
      const [hiddenId, missingId] = IDS[r.entry.kind];
      for (const listed of ['hr_recruiter', 'leadership', 'hiring_manager'] as const) {
        arrange({ world: 'hidden', restricted: false });
        setRestrictedRoles([{ id: HIDDEN_ROLE, allowed: [TEST_USERS[listed].userId] }]);
        const results: Record<string, number> = {};
        for (const persona of ['hr_recruiter', 'leadership', 'hiring_manager', 'super_admin'] as const) {
          const res = await send(r.method, r.entry.call(hiddenId), persona);
          results[persona] = res.status;
        }
        for (const persona of ['hr_recruiter', 'leadership', 'hiring_manager', 'super_admin'] as const) {
          if (persona === listed) expect([r.key, `${persona} is listed`, results[persona] === 404], 'the listed person is not turned away with a 404').toEqual([r.key, `${persona} is listed`, false]);
          else expect([r.key, `${listed} is listed`, persona, [403, 404].includes(results[persona])], 'turned away (404, or the HR gate\'s own 403 for a Hiring Manager)').toEqual([r.key, `${listed} is listed`, persona, true]);
        }
      }
    }
  });
});

// ─── 3. lists, counts and aggregates carry the hidden set into the SQL ───────────────────────────────────────────
describe('list-filtered routes: the hidden role set reaches the database as a bound parameter', () => {
  it.each(listRows.map(r => [r.key, r] as const))('%s', async (_key, r) => {
    const call: Call = r.entry.call ?? { path: concretePath(r.pattern) };
    const sentTheSet = () => fakeDb.calls.some(c => carriesHiddenSet(c.params));
    const outsiderRuns: string[] = [];

    for (const [name, actor] of OUTSIDERS) {
      arrange({ world: 'missing' });
      const res = await send(r.method, call, actor);
      if (res.status === 403) continue;   // an HR-only route turns a hiring_manager away before any query (authMatrix.test.ts)
      outsiderRuns.push(name);
      expect({ persona: name, sentTheHiddenSet: sentTheSet(), status: res.status }).toMatchObject({ persona: name, sentTheHiddenSet: true });
      expect(fakeDb.writes().filter(w => carriesHiddenSet(w.params)), name).toEqual([]);   // a read route never writes with it
    }
    expect(outsiderRuns.length, 'at least the HR-tier outsiders ran').toBeGreaterThanOrEqual(3);

    // the person on the list: no hidden set anywhere (they see the role exactly as before)
    arrange({ world: 'missing' });
    const allowed = await send(r.method, call, ALLOWED);
    expect([r.key, allowed.status < 500]).toEqual([r.key, true]);
    expect(fakeDb.calls.filter(c => carriesHiddenSet(c.params)), 'a listed user').toEqual([]);

    // nothing restricted: the SQL is the unfiltered one (no extra parameter at all)
    arrange({ world: 'missing', restricted: false });
    await send(r.method, call, 'hr_recruiter');
    expect(fakeDb.calls.filter(c => carriesHiddenSet(c.params)), 'nothing restricted').toEqual([]);
  });
});

// ─── 4. fail closed, and 401 before 404 ──────────────────────────────────────────────────────────────────────────
describe('failure and anonymous behaviour', () => {
  it('a failed restricted-roles lookup is a 503 "Could not verify role access" on every authenticated route, before the route runs (fails closed, never "nothing is restricted")', async () => {
    const wrong: string[] = [];
    for (const r of authenticatedRows) {
      fakeDb.reset();
      clearRestrictedRoles();
      fakeDb.failRestrictedLookup(true);
      const call: Call = r.entry.cls === 'guarded-param' || r.entry.cls === 'handler-checked'
        ? r.entry.call(IDS[r.entry.kind][0])
        : (r.entry.cls === 'list-filtered' && r.entry.call) ? r.entry.call : { path: concretePath(r.pattern) };
      const res = await send(r.method, call, 'super_admin');
      if (res.status !== 503 || (res.body as { error?: string })?.error !== 'Could not verify role access' || !fakeDb.untouched()) {
        wrong.push(`${r.key} → ${res.status} ${JSON.stringify(res.body)}${fakeDb.untouched() ? '' : ' (touched the database)'}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('an anonymous request to a guarded route is a 401 even for a hidden id (never a 404 that would say it exists, and portfolio.ts authenticates per route)', async () => {
    for (const r of guardedRows) {
      arrange({ world: 'hidden' });
      const res = await send(r.method, r.entry.call(IDS[r.entry.kind][0]), undefined);
      expect([r.key, res.status, res.body]).toEqual([r.key, 401, { error: 'No token provided' }]);
      expect(fakeDb.untouched(), r.key).toBe(true);
    }
  });

  it('with nothing restricted, a "hidden" id is just an id: no guard query is issued and the guard never answers 404 for it (the unfiltered path is unchanged)', async () => {
    for (const r of guardedRows.filter(x => x.entry.kind === 'app' || x.entry.kind === 'cand' || x.entry.kind === 'num')) {
      arrange({ world: 'hidden', restricted: false });
      await send(r.method, r.entry.call(IDS[r.entry.kind][0]), 'hr_recruiter');
      expect(fakeDb.calls.filter(c => carriesHiddenSet(c.params)), r.key).toEqual([]);
    }
  });
});

// ─── 5. nothing in a request can restrict or un-restrict a role ───────────────────────────────────────────────────
describe('the flag and the allow-list are SQL-only', () => {
  it('POST /api/roles and PATCH /api/roles/:id never read is_restricted, role_access or any allow-list key from the body', async () => {
    const poison = { is_restricted: true, role_access: ['U-SENTINEL-77'], allowed_user_ids: ['U-SENTINEL-77'], allow_list: ['U-SENTINEL-77'], access: ['U-SENTINEL-77'], restricted: true };
    arrange({ world: 'missing', restricted: false });
    fakeDb.whenOne(/^SELECT \* FROM roles WHERE id = \$1$/, { id: 'R0001', title: 'QA', status: 'Draft', priority: 'P1', hiring_manager_name: null, is_restricted: false });
    fakeDb.when(/^INSERT INTO roles/, [{ id: 'R0099', title: 'QA', status: 'Draft', priority: 'P1' }]);
    fakeDb.when(/^UPDATE roles SET/, [{ id: 'R0001', title: 'QA', status: 'Draft', priority: 'P1', hiring_manager_name: null, is_restricted: false }]);
    await api.post('/api/roles', { as: 'super_admin', body: { title: 'QA', priority: 'P1', department: 'x', ...poison } });
    await api.patch('/api/roles/R0001', { as: 'super_admin', body: { title: 'QA2', ...poison } });
    // no statement of either request mentions the column, the table, or carries a poisoned value as a parameter
    for (const c of fakeDb.calls) {
      expect(c.sql, c.sql).not.toMatch(/is_restricted|role_access/);
      expect(JSON.stringify(c.params), c.sql).not.toContain('SENTINEL-77');
    }
    expect(fakeDb.writes().length).toBeGreaterThan(0);   // the requests really did write the ordinary fields
  });

  it('the ingest route ignores them too', async () => {
    arrange({ world: 'missing', restricted: false });
    fakeDb.when(/^INSERT INTO roles/, [{ id: 'R0099' }]);
    await api.post('/api/roles/ingest', { headers: { 'x-ingest-secret': SECRETS.ROLE_INGEST_SECRET }, body: { job_title: 'x', is_restricted: true, role_access: ['U-SENTINEL-77'] } });
    for (const c of fakeDb.calls) expect(c.sql + JSON.stringify(c.params), c.sql).not.toMatch(/is_restricted|role_access|SENTINEL-77/);
  });
});

// ─── 6. a hidden role id sent in a body answers like an unknown role ──────────────────────────────────────────────
describe('a hidden role id in a request body is "Role not found", exactly like an unknown one', () => {
  function roleWorld() {
    // roles R0023 (hidden) and R0001 (open) exist; R7777 does not; candidate C1 exists, visible, with no application on either
    fakeDb.when(/^SELECT id FROM roles WHERE id = \$1$/, params => (['R0023', 'R0001'].includes(String(params[0])) ? [{ id: params[0] }] : []));
    fakeDb.when(/^SELECT id FROM candidates WHERE id = \$1$/, [{ id: 'C1' }]);
    fakeDb.when(/^SELECT c\.id FROM candidates c WHERE c\.id = \$1/, [{ id: 'C1' }]);
  }
  const calls: Array<[string, (role: string) => Call]> = [
    ['POST /api/candidates (role_id)', role => ({ path: '/api/candidates', body: { full_name: 'Test Person', role_id: role } })],
    ['POST /api/candidates/:id/applications (role_id)', role => ({ path: '/api/candidates/C1/applications', body: { role_id: role } })],
  ];
  it.each(calls)('%s', async (_name, make) => {
    for (const [name, actor] of HR_TIER_OUTSIDERS) {
      arrange({ world: 'missing' });
      roleWorld();
      const hidden = answer(await send('POST', make('R0023'), actor));
      const hiddenWrites = fakeDb.writes();
      arrange({ world: 'missing' });
      roleWorld();
      const missing = answer(await send('POST', make('R7777'), actor));
      expect([name, hidden.status, hidden.body]).toEqual([name, 400, { error: 'Role not found' }]);
      expect([name, hidden]).toEqual([name, missing]);
      expect(hiddenWrites, name).toEqual([]);
    }
    // the allowed user gets past it
    arrange({ world: 'missing' });
    roleWorld();
    const allowed = answer(await send('POST', make('R0023'), ALLOWED));
    expect(allowed.body).not.toEqual({ error: 'Role not found' });
  });
});
