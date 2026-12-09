import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeDb } from '../test/fakeDb.js';
import {
  loadRestrictedRoles, hiddenRoleIdsFor, invalidateRoleAccess, RoleAccessUnavailableError, ROLE_ACCESS_CACHE_TTL_MS,
} from './roleAccess.js';

// The restricted-roles cache: one global answer per instance, 5 s, single-flight, dropped by invalidateRoleAccess(), and a failure
// is never cached and never read as "nothing is restricted". The database is the shared fake (it answers the lookup itself).
// `queryHook` lets one test hold a lookup open or hand back a malformed row; by default every query goes to the fake.
const hook = vi.hoisted(() => ({ query: null as null | ((text: string, params?: unknown[]) => Promise<unknown[]>) }));
vi.mock('../db/index.js', async () => {
  const mod = (await import('../test/fakeDb.js')).dbModule();
  return { ...mod, query: (text: string, params?: unknown[]) => (hook.query ? hook.query(text, params) : mod.query(text, params)) };
});

beforeEach(() => { vi.useFakeTimers(); fakeDb.reset(); hook.query = null; invalidateRoleAccess(); });
afterEach(() => { vi.useRealTimers(); });

describe('loadRestrictedRoles', () => {
  it('with nothing restricted answers [] (the inert state)', async () => {
    expect(await loadRestrictedRoles()).toEqual([]);
  });

  it('returns each restricted role with the user ids that may see it', async () => {
    fakeDb.setRestrictedRoles([{ id: 'R0023', allowed: ['u1', 'u2'] }, { id: 'R0030', allowed: [] }]);
    expect(await loadRestrictedRoles()).toEqual([{ id: 'R0023', allowed: ['u1', 'u2'] }, { id: 'R0030', allowed: [] }]);
  });

  it('is cached for the TTL, then asks again', async () => {
    fakeDb.setRestrictedRoles([{ id: 'R0023', allowed: ['u1'] }]);
    await loadRestrictedRoles();
    await loadRestrictedRoles();
    expect(fakeDb.restrictedLookups).toBe(1);
    vi.advanceTimersByTime(ROLE_ACCESS_CACHE_TTL_MS - 1);
    await loadRestrictedRoles();
    expect(fakeDb.restrictedLookups).toBe(1);
    vi.advanceTimersByTime(2);
    await loadRestrictedRoles();
    expect(fakeDb.restrictedLookups).toBe(2);
  });

  it('the TTL is 5 seconds', () => { expect(ROLE_ACCESS_CACHE_TTL_MS).toBe(5000); });

  it('concurrent callers share ONE in-flight lookup', async () => {
    fakeDb.setRestrictedRoles([{ id: 'R0023', allowed: ['u1'] }]);
    const results = await Promise.all([loadRestrictedRoles(), loadRestrictedRoles(), loadRestrictedRoles()]);
    expect(fakeDb.restrictedLookups).toBe(1);
    expect(results[0]).toBe(results[1]);
  });

  it('invalidateRoleAccess() makes the next call read the database again', async () => {
    fakeDb.setRestrictedRoles([{ id: 'R0023', allowed: ['u1'] }]);
    await loadRestrictedRoles();
    fakeDb.setRestrictedRoles([]);
    expect(await loadRestrictedRoles()).toHaveLength(1);          // still the cached answer
    invalidateRoleAccess();
    expect(await loadRestrictedRoles()).toEqual([]);
    expect(fakeDb.restrictedLookups).toBe(2);
  });

  it('a load that was in flight when an invalidation happened is used by its waiters but never cached', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    hook.query = async () => { await gate; return [{ id: 'R0023', allowed: ['u1'] }]; };   // read BEFORE the write below committed
    const stale = loadRestrictedRoles();
    invalidateRoleAccess();                                                                // a role_access / is_restricted write happened
    hook.query = null;
    fakeDb.setRestrictedRoles([]);                                                         // what the database says now
    release();
    expect(await stale).toEqual([{ id: 'R0023', allowed: ['u1'] }]);                       // the request that waited gets what it read...
    expect(await loadRestrictedRoles()).toEqual([]);                                       // ...but it was not cached
  });

  it('a call after an invalidation does not join the older in-flight load', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    hook.query = async () => { await gate; return [{ id: 'R0023', allowed: ['old'] }]; };
    const older = loadRestrictedRoles();
    invalidateRoleAccess();
    hook.query = null;
    fakeDb.setRestrictedRoles([{ id: 'R0023', allowed: ['new'] }]);
    expect(await loadRestrictedRoles()).toEqual([{ id: 'R0023', allowed: ['new'] }]);
    release();
    await older;
    expect(await loadRestrictedRoles()).toEqual([{ id: 'R0023', allowed: ['new'] }]);      // the late old answer did not overwrite the new one
  });

  it('a database failure throws RoleAccessUnavailableError (status 503), never "nothing is restricted"', async () => {
    fakeDb.failRestrictedLookup();
    const err = await loadRestrictedRoles().catch(e => e);
    expect(err).toBeInstanceOf(RoleAccessUnavailableError);
    expect(err.status).toBe(503);
    expect(err.message).toBe('Could not verify role access');
  });

  it('a failure is not cached: the next call asks again and succeeds once the database is back', async () => {
    fakeDb.failRestrictedLookup();
    await expect(loadRestrictedRoles()).rejects.toBeInstanceOf(RoleAccessUnavailableError);
    fakeDb.failRestrictedLookup(false);
    fakeDb.setRestrictedRoles([{ id: 'R0023', allowed: ['u1'] }]);
    expect(await loadRestrictedRoles()).toEqual([{ id: 'R0023', allowed: ['u1'] }]);
    expect(fakeDb.restrictedLookups).toBe(2);
  });

  it('every concurrent waiter of a failing load sees the failure', async () => {
    fakeDb.failRestrictedLookup();
    const outcomes = await Promise.allSettled([loadRestrictedRoles(), loadRestrictedRoles()]);
    expect(outcomes.map(o => o.status)).toEqual(['rejected', 'rejected']);
    expect(fakeDb.restrictedLookups).toBe(1);
  });

  it('tolerates a malformed row (allowed not an array becomes nobody)', async () => {
    hook.query = async () => [{ id: 'R0023', allowed: null }];
    expect(await loadRestrictedRoles()).toEqual([{ id: 'R0023', allowed: [] }]);
  });
});

describe('hiddenRoleIdsFor (the allow-list is the only thing that grants access)', () => {
  beforeEach(() => {
    fakeDb.setRestrictedRoles([{ id: 'R0023', allowed: ['aaron', 'mansi'] }, { id: 'R0040', allowed: ['mansi'] }]);
  });
  it('a listed user does not have that role hidden', async () => {
    expect(await hiddenRoleIdsFor('aaron')).toEqual(['R0040']);
    expect(await hiddenRoleIdsFor('mansi')).toEqual([]);
  });
  it('an unlisted user has every restricted role hidden, whatever their persona', async () => {
    expect(await hiddenRoleIdsFor('someone-else')).toEqual(['R0023', 'R0040']);
  });
  it('a missing user id hides everything', async () => {
    expect(await hiddenRoleIdsFor(undefined)).toEqual(['R0023', 'R0040']);
  });
  it('everythingHidden (smoke accounts) hides every restricted role even for a listed id', async () => {
    expect(await hiddenRoleIdsFor('mansi', { everythingHidden: true })).toEqual(['R0023', 'R0040']);
  });
  it('a restricted role with an empty list is hidden from everyone (fail-safe)', async () => {
    fakeDb.setRestrictedRoles([{ id: 'R0023', allowed: [] }]);
    invalidateRoleAccess();
    expect(await hiddenRoleIdsFor('aaron')).toEqual(['R0023']);
  });
  it('with nothing restricted, nothing is hidden', async () => {
    fakeDb.setRestrictedRoles([]);
    invalidateRoleAccess();
    expect(await hiddenRoleIdsFor('aaron')).toEqual([]);
  });
});
