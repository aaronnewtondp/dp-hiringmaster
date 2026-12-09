import { describe, it, expect, vi, beforeEach } from 'vitest';

// Restricted roles in the sourcing SERVICES: the workspace, the cross-role reads (overview, reminders, the outreach upload, the company
// directory), the advisor's pool count, the detail-facts loader, and the two e-mails. The database is faked (src/test/fakeDb.ts); what is
// pinned is the SQL each statement carries and the parameters it is bound with, because the filter lives in SQL (so no count can carry a
// hidden role). The e-mail test goes one step further: its fake honours the predicate, so a statement that forgets it LEAKS the role into the
// message and the test fails.
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
vi.mock('./gmailService.js', () => ({ sendAssignmentEmail: vi.fn() }));

import { fakeDb } from '../test/fakeDb.js';
import { getWorkspace } from './sourcingWorkspace.js';
import { getOverview, getReminders, uploadOutreach } from './sourcingDetail.js';
import { loadDetailFacts } from './sourcingDetailFacts.js';
import { getCompany, listCompanies } from './sourcingCompanies.js';
import { loadPipelineFacts } from './sourcingAdvisor.js';
import { sendSourcingDigests } from './sourcingDigest.js';
import { roleIdOfCommitment, roleIdOfException, roleIdOfPlan, SourcingError } from './sourcingPlans.js';

const HIDDEN = ['R0023'];
const NOW = new Date('2026-10-14T03:30:00Z');
const USER = { userId: 'U9001', email: 'recruiter@example.test', name: 'Test Recruiter', persona: 'hr_recruiter' as const };

beforeEach(() => { fakeDb.reset(); });

describe('getWorkspace', () => {
  it('leaves the hidden roles out in the one statement that reads the plans, so every count (drafts_total included) follows', async () => {
    await getWorkspace({ userId: 'U1', hr: true }, NOW, HIDDEN);
    const q = fakeDb.one(/FROM sourcing_plans p JOIN roles r/);
    expect(q.sql).toContain(`AND COALESCE(r.id::text, '') <> ALL($2::text[])`);
    expect(q.params[1]).toEqual(HIDDEN);
    // The predicate sits inside the parenthesised status filter's AND, not in its OR: `(a OR b) AND hidden`.
    expect(q.sql).toMatch(/\(p\.status IN \('active','paused'\) OR \(p\.status = 'draft' AND r\.status = ANY\(\$1::text\[\]\)\)\) AND COALESCE\(r\.id::text/);
  });

  it('with nothing hidden it is the old statement with one parameter', async () => {
    await getWorkspace({ userId: 'U1', hr: true }, NOW);
    const q = fakeDb.one(/FROM sourcing_plans p JOIN roles r/);
    expect(q.sql).not.toContain('<> ALL(');
    expect(q.params).toHaveLength(1);
  });
});

describe('uploadOutreach: a hidden role id is rejected like an unknown one', () => {
  const CSV = (role: string) => `role id,company,profile link\n${role},Acme,https://www.linkedin.com/in/someone`;
  // A database that honours the predicate: the plans a caller can name exclude whatever is bound as hidden.
  const plans = (params: unknown[]) => ['R0010', 'R0023'].filter(r => !((params[0] as string[] | undefined) ?? []).includes(r)).map(role_id => ({ role_id }));

  it('the valid-plans query takes the hidden ids; the rejection reads exactly as for a role that does not exist', async () => {
    fakeDb.when(/^SELECT role_id FROM sourcing_plans WHERE status IN/, plans);
    const err = (role: string) => uploadOutreach(CSV(role), 'x.csv', USER, NOW, HIDDEN).then(() => null, (e: SourcingError) => e);
    const hidden = await err('R0023');
    const unknown = await err('R9999');
    expect(hidden).toBeInstanceOf(SourcingError);
    expect(hidden!.status).toBe(400);
    expect(hidden!.message.replace('R0023', 'RXXXX')).toBe(unknown!.message.replace('R9999', 'RXXXX'));
    expect(fakeDb.writes()).toEqual([]);                                                       // nothing was imported
    const q = fakeDb.find(/^SELECT role_id FROM sourcing_plans WHERE status IN/)[0];
    expect(q.sql).toContain(`AND COALESCE(role_id::text, '') <> ALL($1::text[])`);
    expect(q.params).toEqual([HIDDEN]);
  });

  it('a caller who may see the role passes no hidden ids (the statement is unchanged) and the role is accepted by the validator', async () => {
    fakeDb.when(/^SELECT role_id FROM sourcing_plans WHERE status IN/, plans);
    await uploadOutreach(CSV('R0023'), 'x.csv', USER, NOW, []).catch(() => undefined);
    const q = fakeDb.find(/^SELECT role_id FROM sourcing_plans WHERE status IN/)[0];
    expect(q.sql).not.toContain('<> ALL(');
    expect(q.params).toEqual([]);
    expect(fakeDb.find(/INSERT INTO sourcing_outreach_uploads/).length).toBe(1);               // it went on to import
  });
});

describe('getOverview and getReminders', () => {
  it('overview: the plans it lists leave the hidden roles out (and an empty list never reaches the facts loader)', async () => {
    await getOverview(NOW, HIDDEN);
    const q = fakeDb.one(/FROM sourcing_plans p JOIN roles r ON r\.id = p\.role_id WHERE \(p\.status IN/);
    expect(q.sql).toContain(`COALESCE(r.id::text, '') <> ALL($2::text[])`);
    expect(q.params[1]).toEqual(HIDDEN);
    expect(fakeDb.find(/FROM sourcing_plan_rows/)).toEqual([]);                                // no plans left, so no facts were loaded
  });

  it('overview with nothing hidden: unchanged apart from the grouping parentheses', async () => {
    await getOverview(NOW);
    const q = fakeDb.one(/FROM sourcing_plans p JOIN roles r ON r\.id = p\.role_id WHERE \(p\.status IN/);
    expect(q.sql).not.toContain('<> ALL(');
    expect(q.params).toHaveLength(1);
  });

  it('reminders: the facts loader excludes the hidden roles, and the capped drafts list is filtered BEFORE its LIMIT', async () => {
    await getReminders(NOW, HIDDEN);
    const facts = fakeDb.one(/FROM sourcing_plans p JOIN roles r ON r\.id = p\.role_id\s+WHERE p\.status = ANY/);
    expect(facts.sql).toContain(`AND COALESCE(p.role_id::text, '') <> ALL($3::text[])`);
    expect(facts.params[2]).toEqual(HIDDEN);
    const drafts = fakeDb.one(/WHERE p\.status = 'draft' AND r\.status = ANY\(\$1::text\[\]\)/);
    expect(drafts.sql).toMatch(/<> ALL\(\$2::text\[\]\) ORDER BY p\.role_id LIMIT 20/);
    expect(drafts.params[1]).toEqual(HIDDEN);
  });
});

describe('loadDetailFacts', () => {
  it('the READ paths may exclude roles; the engine passes nothing and is unfiltered', async () => {
    await loadDetailFacts({ now: NOW, excludeRoleIds: HIDDEN });
    await loadDetailFacts({ now: NOW, statuses: ['active'] });
    const [read, engine] = fakeDb.find(/FROM sourcing_plans p JOIN roles r/);
    expect(read.sql).toContain(`COALESCE(p.role_id::text, '') <> ALL($3::text[])`);
    expect(read.params[2]).toEqual(HIDDEN);
    expect(engine.sql).not.toContain('<> ALL(');
    expect(engine.params).toHaveLength(2);
  });
});

describe('the advisor pool count', () => {
  it('never counts a Hold-for-Future application on a restricted role, whoever asks (the advice is cached once per plan)', async () => {
    await loadPipelineFacts('R0010');
    const q = fakeDb.one(/status = 'Hold for Future'/);
    expect(q.sql).toContain('EXISTS (SELECT 1 FROM roles rx WHERE rx.id = a.role_id AND NOT COALESCE(rx.is_restricted, false))');
    expect(q.params).toEqual(['R0010']);
  });
});

describe('the company directory', () => {
  it('list: the hidden ids are $1 everywhere — the outreach numbers, roles_targeting, the contacted filter, the Role filter and the count query', async () => {
    await listCompanies({ contacted: 'yes', role: 'R0023' }, NOW, HIDDEN);
    const main = fakeDb.one(/ORDER BY c\.name LIMIT/);
    expect(main.params[0]).toEqual(HIDDEN);
    expect(main.sql).toContain(`o.company_id = c.id AND o.first_contacted IS NOT NULL AND COALESCE(o.role_id::text, '') <> ALL($1::text[])`);
    expect(main.sql).toContain(`o.company_id = c.id AND COALESCE(o.role_id::text, '') <> ALL($1::text[])`);
    expect(main.sql).toContain(`p.status IN ('draft','active','paused') AND COALESCE(p.role_id::text, '') <> ALL($1::text[])`);
    // a hidden role in the Role filter matches nothing, like a role that does not exist
    expect(main.sql).toContain(`p.role_id = $2 AND COALESCE(p.role_id::text, '') <> ALL($1::text[])`);
    expect(main.params[1]).toBe('R0023');
    const count = fakeDb.one(/SELECT count\(\*\)::text AS n FROM sourcing_companies c WHERE/);
    expect(count.params).toEqual(main.params);
    expect(count.sql).toContain('$1::text[] IS NOT NULL');                                      // Postgres refuses a bound parameter nothing refers to
    // candidate and hire counts: a candidate only on a hidden role is not counted, a hire on one is not a hire
    const cand = fakeDb.one(/FROM candidates cand WHERE current_company IS NOT NULL/);
    expect(cand.sql).toContain(`a.stage = 'Joined' AND COALESCE(a.role_id::text, '') <> ALL($1::text[])`);
    expect(cand.sql).toContain('AND (NOT EXISTS (SELECT 1 FROM applications ax WHERE ax.candidate_id = cand.id)');
    expect(cand.params).toEqual([HIDDEN]);
  });

  it('list with nothing hidden is exactly the old statements (no parameter for the hidden roles)', async () => {
    await listCompanies({ contacted: 'yes' }, NOW);
    const main = fakeDb.one(/ORDER BY c\.name LIMIT/);
    expect(main.sql).not.toContain('<> ALL(');
    expect(main.params).toEqual([]);
    const count = fakeDb.one(/SELECT count\(\*\)::text AS n FROM sourcing_companies c WHERE/);
    expect(count.sql).not.toContain('::text[] IS NOT NULL');
    expect(fakeDb.one(/FROM candidates cand/).sql).not.toContain('<> ALL(');
  });

  it('one company: outreach_by_role and recent_people leave the hidden roles out, and so do its aggregates', async () => {
    fakeDb.whenOne(/WHERE c\.id = \$1::bigint/, { id: '5', name: 'Acme', name_key: 'acme', cities: [], lists: [], roles_targeting: [], people_contacted: '0', people_found: '0', last_contacted: null, last_checked_at: NOW, excluded: false });
    await getCompany('5', NOW, HIDDEN);
    const byRole = fakeDb.one(/GROUP BY role_id ORDER BY role_id/);
    expect(byRole.sql).toContain(`AND COALESCE(role_id::text, '') <> ALL($2::text[])`);
    expect(byRole.params).toEqual(['5', HIDDEN]);
    const recent = fakeDb.one(/ORDER BY last_contacted DESC NULLS LAST/);
    expect(recent.sql).toContain(`AND COALESCE(role_id::text, '') <> ALL($2::text[])`);
    expect(recent.params).toEqual(['5', HIDDEN]);
    const head = fakeDb.one(/WHERE c\.id = \$1::bigint/);
    expect(head.params).toEqual(['5', HIDDEN]);
    expect(head.sql).toContain(`<> ALL($2::text[])`);
  });
});

describe('plan / commitment / exception -> role resolvers (the by-id guard)', () => {
  it('each resolves through the plan and answers null for an id that does not exist', async () => {
    fakeDb.when(/^SELECT role_id FROM sourcing_plans WHERE id = \$1::bigint$/, p => (p[0] === '1' ? [{ role_id: 'R0023' }] : []));
    fakeDb.when(/FROM sourcing_commitments c JOIN sourcing_plan_channels ch/, p => (p[0] === '2' ? [{ role_id: 'R0023' }] : []));
    fakeDb.when(/FROM sourcing_exceptions e JOIN sourcing_plans p/, p => (p[0] === '3' ? [{ role_id: 'R0023' }] : []));
    expect(await roleIdOfPlan('1')).toBe('R0023');
    expect(await roleIdOfPlan('99')).toBeNull();
    expect(await roleIdOfCommitment('2')).toBe('R0023');
    expect(await roleIdOfCommitment('99')).toBeNull();
    expect(await roleIdOfException('3')).toBe('R0023');
    expect(await roleIdOfException('99')).toBeNull();
    expect(fakeDb.writes()).toEqual([]);
  });
});

describe('the sourcing e-mails never mention a restricted role', () => {
  const WED = new Date('2026-10-14T03:30:00Z');
  const MON = new Date('2026-10-12T03:30:00Z');
  const exc = (role: string, restricted: boolean) => ({
    restricted, role_id: role, title: `Title of ${role}`, priority: 'P1', channel: 'Agency', type: 'CHANNEL_NOT_ACTIVATED',
    evidence: { count: 1, overdue: [{ title: 'Select agencies', due: '2026-10-12', days_overdue: 2 }] }, detected_at: new Date('2026-10-12T00:00:00Z'),
  });
  // A database that honours `NOT COALESCE(r.is_restricted, false)`: rows of a restricted role come back only when the statement forgot it.
  const honouring = <T extends { restricted?: boolean }>(rows: T[]) => (_p: unknown[], sql: string) => (sql.includes('NOT COALESCE(r.is_restricted, false)') ? rows.filter(r => !r.restricted) : rows);
  const sent: Array<{ to: string; subject: string; text: string }> = [];
  const send = async (m: { to: string; subject: string; text: string }) => { sent.push(m); };
  const claimed = new Set<string>();

  beforeEach(() => {
    sent.length = 0; claimed.clear();
    fakeDb.when(/INSERT INTO sourcing_settings/, p => { const k = `${p[0]}|${p[1]}`; if (claimed.has(k)) return []; claimed.add(k); return [{ key: String(p[0]) }]; });
    fakeDb.when(/SELECT key, value FROM sourcing_settings/, [{ key: 'daily_digest_enabled', value: true }, { key: 'digest_recipients', value: ['lead@digitalpaani.com'] }]);
    fakeDb.when(/FROM users WHERE is_active/, [{ email: 'garima@digitalpaani.com' }]);
    fakeDb.when(/FROM sourcing_exceptions e JOIN sourcing_plans p ON p\.id = e\.plan_id JOIN roles r ON r\.id = p\.role_id\s+WHERE e\.status = 'open' AND NOT e\.is_shadow/,
      honouring([exc('R0010', false), exc('R0023', true)]));
    fakeDb.when(/FROM sourcing_commitments c JOIN sourcing_plan_channels ch ON ch\.id = c\.plan_channel_id\s+JOIN sourcing_plans p ON p\.id = ch\.plan_id JOIN roles r/,
      honouring([
        { restricted: false, role_id: 'R0010', role_title: 'Title of R0010', channel: 'LinkedIn', title: 'Renew R0010', due_at: new Date('2026-10-14T18:29:59Z') },
        { restricted: true, role_id: 'R0023', role_title: 'Title of R0023', channel: 'LinkedIn', title: 'Renew R0023', due_at: new Date('2026-10-14T18:29:59Z') },
      ]));
  });

  it('the daily HR digest: exceptions and due items of the restricted role are left out of the one message everybody gets', async () => {
    const r = await sendSourcingDigests(WED, send);
    expect(r.daily_sent).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('Title of R0010');
    expect(sent[0].text).toContain('Renew R0010');
    expect(sent[0].text).not.toContain('R0023');
    expect(sent[0].subject).toContain('1 item needs attention');
    expect(sent[0].subject).not.toContain('2 items');
  });

  it('a day with only restricted-role work sends NO message at all (nothing to say to the team)', async () => {
    fakeDb.when(/FROM sourcing_exceptions e JOIN sourcing_plans p ON p\.id = e\.plan_id JOIN roles r ON r\.id = p\.role_id\s+WHERE e\.status = 'open' AND NOT e\.is_shadow/, honouring([exc('R0023', true)]));
    fakeDb.when(/FROM sourcing_commitments c JOIN sourcing_plan_channels ch ON ch\.id = c\.plan_channel_id\s+JOIN sourcing_plans p ON p\.id = ch\.plan_id JOIN roles r/, honouring([{ restricted: true, role_id: 'R0023', role_title: 'T', channel: 'LinkedIn', title: 'Renew', due_at: new Date('2026-10-14T18:29:59Z') }]));
    const r = await sendSourcingDigests(WED, send);
    expect(r.daily_sent).toBe(false);
    expect(sent).toEqual([]);
  });

  it('EVERY statement either digest runs joins to its role and leaves restricted roles out, the ones that had no roles join included', async () => {
    await sendSourcingDigests(MON, send);                                                       // a Monday: both kinds go out
    expect(sent.length).toBe(2);
    const sourcingReads = fakeDb.calls.filter(c => /FROM sourcing_(exceptions|commitments|plans|commitment_log)/.test(c.sql) && !/sourcing_settings/.test(c.sql));
    expect(sourcingReads.length).toBeGreaterThanOrEqual(7);                                       // two lists + due + the four weekly totals
    for (const c of sourcingReads) {
      expect(c.sql, c.sql).toContain('NOT COALESCE(r.is_restricted, false)');
      expect(c.sql, c.sql).toMatch(/JOIN roles r/);
    }
    for (const m of sent) expect(m.text + m.subject).not.toContain('R0023');
  });
});
