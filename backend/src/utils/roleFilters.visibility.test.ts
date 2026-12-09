import { describe, it, expect, vi, beforeEach } from 'vitest';

// Restricted roles in the shared role filters: a non-empty hidden set is an ACTIVE filter (otherwise the "no filter, skip the
// subquery" fast path would return the hidden role's rows), buildRoleFilterSql appends it, and the Hiring Manager lock ANDs with it.
const query = vi.fn();
vi.mock('../db/index.js', () => ({ query: (...a: unknown[]) => query(...a), queryOne: vi.fn() }));

import {
  hasActiveFilters, buildRoleFilterSql, roleIdsSubquery, applyRoleVisibility, applyHiringManagerRoleLock, parseRoleFilters, type RoleFilterParams,
} from './roleFilters.js';
import type { JwtPayload } from '../types/index.js';

const empty = (): RoleFilterParams => ({ departments: [], locations: [], recruitmentModes: [], priorities: [], statuses: [], roleIds: [] });
const user = (persona: JwtPayload['persona'], name = 'Test Manager'): JwtPayload => ({ userId: 'U9001', email: 'p@example.test', persona, name });

beforeEach(() => { query.mockReset(); });

describe('hiddenRoleIds in the filter builders', () => {
  it('parseRoleFilters never reads it from the query string', () => {
    expect(parseRoleFilters({ hiddenRoleIds: 'R0023', hidden_role_ids: 'R0023', hidden: 'R0023' }).hiddenRoleIds).toBeUndefined();
  });
  it('a non-empty hidden set alone makes hasActiveFilters true; an empty or absent one does not', () => {
    expect(hasActiveFilters({ ...empty(), hiddenRoleIds: ['R0023'] })).toBe(true);
    expect(hasActiveFilters({ ...empty(), hiddenRoleIds: [] })).toBe(false);
    expect(hasActiveFilters(empty())).toBe(false);
  });
  it('buildRoleFilterSql appends `r.id <> ALL(...)` with the ids as one text[] parameter', () => {
    const { sql, params } = buildRoleFilterSql({ ...empty(), hiddenRoleIds: ['R0023', 'R0031'] }, 4);
    expect(sql).toBe(' AND r.id <> ALL($4::text[])');
    expect(params).toEqual([['R0023', 'R0031']]);
  });
  it('is numbered after the other filters and keeps their parameter order', () => {
    const { sql, params } = buildRoleFilterSql({ ...empty(), roleIds: ['R1'], departments: ['Eng'], hiddenRoleIds: ['R0023'] }, 2);
    expect(sql).toBe(' AND r.id = ANY($2) AND r.id <> ALL($3::text[]) AND r.department = ANY($4)');
    expect(params).toEqual([['R1'], ['R0023'], ['Eng']]);
  });
  it('with nothing hidden the SQL and parameters are exactly what they were before restricted roles existed', () => {
    const f = { ...empty(), departments: ['Eng'], statuses: ['Approved'] };
    expect(buildRoleFilterSql({ ...f, hiddenRoleIds: [] }, 1)).toEqual(buildRoleFilterSql(f, 1));
    expect(buildRoleFilterSql(empty(), 1)).toEqual({ sql: '', params: [] });
  });
  it('roleIdsSubquery is NOT null for a hidden set alone, and embeds the exclusion', () => {
    expect(roleIdsSubquery(empty(), 1)).toBeNull();
    const sub = roleIdsSubquery({ ...empty(), hiddenRoleIds: ['R0023'] }, 3)!;
    expect(sub.sql).toBe('(SELECT id FROM roles r WHERE 1=1 AND r.id <> ALL($3::text[]))');
    expect(sub.params).toEqual([['R0023']]);
  });
});

describe('applyRoleVisibility', () => {
  it('for HR, Leadership and Super Admin it only records the hidden set (no query) and leaves roleIds alone', async () => {
    for (const persona of ['hr_recruiter', 'leadership', 'super_admin'] as const) {
      const f: RoleFilterParams = { ...empty(), roleIds: ['R_PICKED'] };
      await applyRoleVisibility(f, user(persona), ['R0023']);
      expect(f.hiddenRoleIds).toEqual(['R0023']);
      expect(f.roleIds).toEqual(['R_PICKED']);
    }
    expect(query).not.toHaveBeenCalled();
  });
  it('copies the array (a later change to req.hiddenRoleIds does not move the filters)', async () => {
    const hidden = ['R0023'];
    const f = empty();
    await applyRoleVisibility(f, user('hr_recruiter'), hidden);
    hidden.push('R9999');
    expect(f.hiddenRoleIds).toEqual(['R0023']);
  });
  it('an empty hidden set leaves the filters exactly as they were (toStrictEqual: no stray key)', async () => {
    const f = empty();
    await applyRoleVisibility(f, user('super_admin'), []);
    expect(f).toEqual(empty());
    expect(hasActiveFilters(f)).toBe(false);
  });
  it('a Hiring Manager is locked to their own roles MINUS the hidden ones: named on R0023 but not allowed, they lose it', async () => {
    query.mockResolvedValue([{ id: 'R0010' }, { id: 'R0023' }]);
    const f = empty();
    await applyRoleVisibility(f, user('hiring_manager'), ['R0023']);
    expect(f.roleIds).toEqual(['R0010']);
    expect(f.hiddenRoleIds).toEqual(['R0023']);
  });
  it('a Hiring Manager whose only role is hidden gets the unmatchable sentinel, never "no filter"', async () => {
    query.mockResolvedValue([{ id: 'R0023' }]);
    const f = empty();
    await applyRoleVisibility(f, user('hiring_manager'), ['R0023']);
    expect(f.roleIds).toEqual(['__no_roles_owned__']);
    expect(hasActiveFilters(f)).toBe(true);
    expect(roleIdsSubquery(f, 1)).not.toBeNull();
  });
  it('an allow-listed Hiring Manager keeps the role (it is not in their hidden set)', async () => {
    query.mockResolvedValue([{ id: 'R0010' }, { id: 'R0023' }]);
    const f = empty();
    await applyRoleVisibility(f, user('hiring_manager'), []);
    expect(f.roleIds).toEqual(['R0010', 'R0023']);
  });
  it('the combined SQL ANDs the lock and the exclusion', async () => {
    query.mockResolvedValue([{ id: 'R0010' }, { id: 'R0023' }]);
    const f = empty();
    await applyRoleVisibility(f, user('hiring_manager'), ['R0023']);
    const { sql, params } = buildRoleFilterSql(f, 1);
    expect(sql).toBe(' AND r.id = ANY($1) AND r.id <> ALL($2::text[])');
    expect(params).toEqual([['R0010'], ['R0023']]);
  });
  it('a database failure still propagates (the caller answers 500, never an unlocked view)', async () => {
    query.mockRejectedValue(new Error('db down'));
    await expect(applyRoleVisibility(empty(), user('hiring_manager'), ['R0023'])).rejects.toThrow('db down');
  });
});

describe('applyHiringManagerRoleLock (the old name keeps working)', () => {
  it('behaves as before when the filters carry no hidden set', async () => {
    query.mockResolvedValue([{ id: 'R1' }]);
    const f = empty();
    await applyHiringManagerRoleLock(f, user('hiring_manager'));
    expect(f.roleIds).toEqual(['R1']);
  });
  it('keeps and honours a hidden set the filters already carry', async () => {
    query.mockResolvedValue([{ id: 'R1' }, { id: 'R0023' }]);
    const f: RoleFilterParams = { ...empty(), hiddenRoleIds: ['R0023'] };
    await applyHiringManagerRoleLock(f, user('hiring_manager'));
    expect(f.roleIds).toEqual(['R1']);
    expect(f.hiddenRoleIds).toEqual(['R0023']);
  });
  it('does not drop a hidden set for a non-HM persona', async () => {
    const f: RoleFilterParams = { ...empty(), hiddenRoleIds: ['R0023'] };
    await applyHiringManagerRoleLock(f, user('leadership'));
    expect(f.hiddenRoleIds).toEqual(['R0023']);
  });
});
