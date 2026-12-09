import { describe, it, expect, vi } from 'vitest';
import type { Response } from 'express';
import {
  RESTRICTED_ROLES_SQL, NOT_FOUND_ERROR, sendNotFound, hiddenRoleIdsOf, canViewRole, assertRoleVisible,
  hiddenRolesSql, hiddenFragment, notRestrictedSql, visiblePendingActionSql, visibleActivitySql, visibleCandidateSql,
} from './roleAccess.js';

// The pure half of restricted roles: who may see a role, the 404 a hidden thing answers, and the NULL-safe SQL fragments.
const res = () => {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  return { res: { status } as unknown as Response, status, json };
};
const req = (hidden?: string[]) => ({ hiddenRoleIds: hidden });

describe('hiddenRoleIdsOf / canViewRole (persona never counts: only the hidden set does)', () => {
  it('a request with nothing hidden (or no set at all) sees every role', () => {
    expect(hiddenRoleIdsOf(req())).toEqual([]);
    expect(hiddenRoleIdsOf(req([]))).toEqual([]);
    expect(canViewRole(req(), 'R0023')).toBe(true);
    expect(canViewRole(req([]), 'R0023')).toBe(true);
  });
  it('a hidden role id is not viewable, any other is', () => {
    expect(canViewRole(req(['R0023']), 'R0023')).toBe(false);
    expect(canViewRole(req(['R0023']), 'R0001')).toBe(true);
    expect(canViewRole(req(['R0002', 'R0023']), 'R0002')).toBe(false);
  });
  it('matching is exact: a prefix or a different case is a different id', () => {
    expect(canViewRole(req(['R0023']), 'R002')).toBe(true);
    expect(canViewRole(req(['R0023']), 'r0023')).toBe(true);
  });
  it.each([[null], [undefined], ['']])('%j means "no role": nothing hides it', roleId => {
    expect(canViewRole(req(['R0023']), roleId as string | null | undefined)).toBe(true);
  });
});

describe('the 404 a hidden thing answers is the one a nonexistent id answers', () => {
  it('uses the exact body of each route family and never 403 or 401', () => {
    for (const [kind, error] of Object.entries(NOT_FOUND_ERROR)) {
      const r = res();
      sendNotFound(r.res, kind as keyof typeof NOT_FOUND_ERROR);
      expect(r.status).toHaveBeenCalledWith(404);
      expect(r.json).toHaveBeenCalledWith({ error });
    }
    expect(NOT_FOUND_ERROR).toEqual({
      role: 'Role not found', application: 'Application not found', candidate: 'Candidate not found', round: 'Round not found', generic: 'Not found',
    });
  });
  it('defaults to the role body', () => {
    const r = res();
    sendNotFound(r.res);
    expect(r.json).toHaveBeenCalledWith({ error: 'Role not found' });
  });
  it('assertRoleVisible answers 404 and returns false for a hidden role, and sends nothing for a visible one', () => {
    const hidden = res();
    expect(assertRoleVisible(req(['R0023']), hidden.res, 'R0023', 'application')).toBe(false);
    expect(hidden.status).toHaveBeenCalledWith(404);
    expect(hidden.json).toHaveBeenCalledWith({ error: 'Application not found' });
    const ok = res();
    expect(assertRoleVisible(req(['R0023']), ok.res, 'R0001')).toBe(true);
    expect(ok.status).not.toHaveBeenCalled();
  });
  it('is byte-identical to a genuine miss: same status and body object', () => {
    const miss = res();
    sendNotFound(miss.res, 'role');
    const hidden = res();
    assertRoleVisible(req(['R0023']), hidden.res, 'R0023');
    expect(hidden.status.mock.calls).toEqual(miss.status.mock.calls);
    expect(hidden.json.mock.calls).toEqual(miss.json.mock.calls);
  });
});

describe('SQL fragments', () => {
  it('hiddenRolesSql COALESCEs the role column so a NULL role id is never turned into a NULL comparison', () => {
    expect(hiddenRolesSql('a.role_id', 3)).toBe(`COALESCE(a.role_id::text, '') <> ALL($3::text[])`);
    expect(hiddenRolesSql('r.id', 1)).toBe(`COALESCE(r.id::text, '') <> ALL($1::text[])`);
  });
  it('hiddenFragment is an AND suffix, and empty (no clause, no parameter) when nothing is hidden', () => {
    expect(hiddenFragment([], 'a.role_id', 2)).toBe('');
    expect(hiddenFragment(['R0023'], 'a.role_id', 2)).toBe(` AND COALESCE(a.role_id::text, '') <> ALL($2::text[])`);
  });
  it('notRestrictedSql is NULL-safe, so a LEFT JOINed roles row that matched nothing counts as not restricted', () => {
    expect(notRestrictedSql()).toBe('NOT COALESCE(r.is_restricted, false)');
    expect(notRestrictedSql('ro')).toBe('NOT COALESCE(ro.is_restricted, false)');
  });
  it('visiblePendingActionSql looks at the application role first, then the row role, then nothing', () => {
    expect(visiblePendingActionSql('pa', 'a', 4)).toBe(`NOT (COALESCE(a.role_id, pa.role_id, '') = ANY($4::text[]))`);
  });
  it('visibleActivitySql keeps rows with no role / no application and drops those on hidden ones', () => {
    const sql = visibleActivitySql('al', 2);
    expect(sql).toContain('al.role_id IS NULL OR al.role_id <> ALL($2::text[])');
    expect(sql).toContain('al.application_id IS NULL OR al.application_id NOT IN');
    expect(sql).toContain('hx.role_id = ANY($2::text[])');
    expect(sql.match(/\$2/g)).toHaveLength(2);
    expect(sql).not.toMatch(/\$[13-9]/);
  });
  it('visibleCandidateSql: no applications at all, or at least one on a role the caller may see', () => {
    const sql = visibleCandidateSql('c', 5);
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM applications ax WHERE ax.candidate_id = c.id)');
    expect(sql).toContain(`EXISTS (SELECT 1 FROM applications ax WHERE ax.candidate_id = c.id AND COALESCE(ax.role_id, '') <> ALL($5::text[]))`);
    expect(sql.startsWith('(') && sql.endsWith(')')).toBe(true);
  });
  it('no fragment contains the word LIMIT (candidates.ts derives its count query from the SQL text by regex)', () => {
    const all = [hiddenRolesSql('x', 1), hiddenFragment(['a'], 'x', 1), notRestrictedSql(), visiblePendingActionSql('p', 'a', 1), visibleActivitySql('al', 1), visibleCandidateSql('c', 1)];
    for (const f of all) expect(f).not.toMatch(/limit/i);
  });
  it('RESTRICTED_ROLES_SQL reads only restricted roles and their allow-list, with the user ids as text', () => {
    expect(RESTRICTED_ROLES_SQL).toContain('WHERE r.is_restricted');
    expect(RESTRICTED_ROLES_SQL).toContain('FROM roles r LEFT JOIN role_access ra ON ra.role_id = r.id');
    expect(RESTRICTED_ROLES_SQL).toContain('ra.user_id::text');
    expect(RESTRICTED_ROLES_SQL).not.toMatch(/\$\d/);
  });
});
