import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import { authenticate, invalidateUserAccess } from './auth.js';
import { fakeDb } from '../test/fakeDb.js';
import { setRestrictedRoles, clearRestrictedRoles } from '../test/restrictedRoles.js';
import { setEnv, SMOKE_USER } from '../test/routeHarness.js';

// authenticate() computes req.hiddenRoleIds: the restricted roles this caller is NOT on the allow-list for. Persona never lifts it.
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());

const SECRET = 'role-access-secret';
type Claims = { userId: string; email: string; name: string; persona: string };
const claims = (userId: string, persona = 'hr_recruiter'): Claims => ({ userId, email: `${userId}@example.test`, name: `Test ${userId}`, persona });

async function call(who: Claims = claims('U1'), method = 'GET') {
  const token = jwt.sign(who, SECRET, { expiresIn: '1h' });
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const req = { headers: { authorization: `Bearer ${token}` }, method } as unknown as Request;
  const next = vi.fn();
  await authenticate(req, { status, headersSent: false } as unknown as Response, next);
  return { next, status: status.mock.calls.map(c => c[0]), body: json.mock.calls.map(c => c[0]), req };
}

let restoreEnv: () => void;
beforeEach(() => { restoreEnv = setEnv({ JWT_SECRET: SECRET }); fakeDb.reset(); invalidateUserAccess(); clearRestrictedRoles(); });
afterEach(() => { restoreEnv(); clearRestrictedRoles(); });

describe('authenticate — req.hiddenRoleIds', () => {
  it('with no restricted role it is [] for everybody (nothing changes for anyone)', async () => {
    const r = await call();
    expect(r.next).toHaveBeenCalledTimes(1);
    expect(r.req.hiddenRoleIds).toEqual([]);
  });

  it('a listed user does not have the role hidden; everyone else does', async () => {
    setRestrictedRoles([{ id: 'R0023', allowed: ['U1', 'U2'] }]);
    expect((await call(claims('U1'))).req.hiddenRoleIds).toEqual([]);
    expect((await call(claims('U2'))).req.hiddenRoleIds).toEqual([]);
    expect((await call(claims('U3'))).req.hiddenRoleIds).toEqual(['R0023']);
  });

  it.each(['hr_recruiter', 'leadership', 'super_admin', 'hiring_manager'])('persona %s grants nothing: an unlisted %s has it hidden', async persona => {
    setRestrictedRoles([{ id: 'R0023', allowed: ['U1'] }]);
    const r = await call(claims('U9', persona));
    expect(r.next).toHaveBeenCalledTimes(1);
    expect(r.req.hiddenRoleIds).toEqual(['R0023']);
  });

  it('the allow-list works for any persona: a listed hiring manager is not hidden from it', async () => {
    setRestrictedRoles([{ id: 'R0023', allowed: ['U5'] }]);
    expect((await call(claims('U5', 'hiring_manager'))).req.hiddenRoleIds).toEqual([]);
  });

  it('several restricted roles: hidden is the ones the caller is not on', async () => {
    setRestrictedRoles([{ id: 'R0023', allowed: ['U1'] }, { id: 'R0031', allowed: ['U2'] }, { id: 'R0044', allowed: ['U1', 'U2'] }]);
    expect((await call(claims('U1'))).req.hiddenRoleIds).toEqual(['R0031']);
    expect((await call(claims('U2'))).req.hiddenRoleIds).toEqual(['R0023']);
    expect((await call(claims('U3'))).req.hiddenRoleIds).toEqual(['R0023', 'R0031', 'R0044']);
  });

  it('a restricted role with an empty list is hidden from everyone', async () => {
    setRestrictedRoles([{ id: 'R0023', allowed: [] }]);
    expect((await call(claims('U1', 'super_admin'))).req.hiddenRoleIds).toEqual(['R0023']);
  });

  it('smoke-test accounts get every restricted role hidden, even if one were somehow on a list', async () => {
    setRestrictedRoles([{ id: 'R0023', allowed: [SMOKE_USER.userId] }]);
    const r = await call(SMOKE_USER as Claims);
    expect(r.next).toHaveBeenCalledTimes(1);
    expect(r.req.hiddenRoleIds).toEqual(['R0023']);
  });

  it('a smoke write is still refused 403 before any lookup (the restricted-roles one included)', async () => {
    const r = await call(SMOKE_USER as Claims, 'POST');
    expect(r.status).toEqual([403]);
    expect(fakeDb.restrictedLookups).toBe(0);
    expect(fakeDb.accessLookups).toBe(0);
  });

  it('a failed restricted-roles lookup fails CLOSED: 503 "Could not verify role access", next not called, nothing left on req', async () => {
    fakeDb.failRestrictedLookup();
    const r = await call();
    expect(r.next).not.toHaveBeenCalled();
    expect([r.status, r.body]).toEqual([[503], [{ error: 'Could not verify role access' }]]);
    expect(r.req.user).toBeUndefined();
    expect(r.req.hiddenRoleIds).toBeUndefined();
  });

  it('the failure is not cached: once the database is back the next request passes', async () => {
    fakeDb.failRestrictedLookup();
    expect((await call()).status).toEqual([503]);
    fakeDb.failRestrictedLookup(false);
    expect((await call()).next).toHaveBeenCalledTimes(1);
  });

  it('a deactivated user is refused 401 BEFORE the restricted-roles lookup (it is never asked)', async () => {
    fakeDb.setUserAccess('U1', 'inactive');
    const r = await call(claims('U1'));
    expect(r.status).toEqual([401]);
    expect(fakeDb.restrictedLookups).toBe(0);
  });

  it('the lookup is one per TTL however many requests come in (it is global, not per user)', async () => {
    setRestrictedRoles([{ id: 'R0023', allowed: ['U1'] }]);
    await call(claims('U1')); await call(claims('U2')); await call(claims('U3'));
    expect(fakeDb.restrictedLookups).toBe(1);
  });

  it('it answers the same set a persona change would: the persona from the database never changes the hidden set', async () => {
    setRestrictedRoles([{ id: 'R0023', allowed: ['U1'] }]);
    fakeDb.setUserPersona('U7', 'super_admin');
    const r = await call(claims('U7', 'hr_recruiter'));
    expect(r.req.user?.persona).toBe('super_admin');
    expect(r.req.hiddenRoleIds).toEqual(['R0023']);
  });
});
