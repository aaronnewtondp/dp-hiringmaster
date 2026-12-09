import { describe, it, expect, beforeEach } from 'vitest';
import { FakeDb } from './fakeDb.js';
import { RESTRICTED_ROLES_SQL } from '../utils/roleAccess.js';
import { isRestrictedRolesLookup, isAuthLookup, authLookupRows, NO_RESTRICTED_ROWS, ACCESS_LOOKUP_SQL } from './accessLookup.js';

// The test double answers authenticate()'s restricted-roles lookup by itself, like the account lookup: an empty set by default, never in the call log.
let db: FakeDb;
beforeEach(() => { db = new FakeDb(); });

describe('FakeDb restricted-roles lookup', () => {
  it('answers no restricted roles by default, on every entry point', async () => {
    expect(await db.query(RESTRICTED_ROLES_SQL)).toEqual([]);
    expect(await db.pool.query(RESTRICTED_ROLES_SQL)).toEqual({ rows: [], rowCount: 0 });
    expect(db.restrictedLookups).toBe(2);
  });
  it('is not recorded in the call log, does not count as touching the database, and does not consume a whenOnce reply', async () => {
    db.whenOnce(/^SELECT 1/, [{ one: 1 }]);
    await db.query(RESTRICTED_ROLES_SQL);
    expect(db.calls).toEqual([]);
    expect(db.untouched()).toBe(true);
    expect(await db.query('SELECT 1')).toEqual([{ one: 1 }]);
  });
  it('matches the statement whatever its whitespace', async () => {
    db.setRestrictedRoles([{ id: 'R0023', allowed: ['u1'] }]);
    expect(await db.query(`  ${RESTRICTED_ROLES_SQL.replace(/ /g, '\n  ')}  `)).toEqual([{ id: 'R0023', allowed: ['u1'] }]);
  });
  it('setRestrictedRoles programs the answer (a copy: later edits of the input do not leak in)', async () => {
    const roles = [{ id: 'R0023', allowed: ['u1'] }];
    db.setRestrictedRoles(roles);
    roles[0].allowed.push('u2');
    expect(await db.query(RESTRICTED_ROLES_SQL)).toEqual([{ id: 'R0023', allowed: ['u1'] }]);
  });
  it('failRestrictedLookup makes it throw like a database error, and can be switched off', async () => {
    db.failRestrictedLookup();
    await expect(db.query(RESTRICTED_ROLES_SQL)).rejects.toThrow('simulated database failure');
    db.failRestrictedLookup(false);
    expect(await db.query(RESTRICTED_ROLES_SQL)).toEqual([]);
  });
  it('reset() clears the programmed roles, the failure switch and the counter', async () => {
    db.setRestrictedRoles([{ id: 'R0023', allowed: [] }]).failRestrictedLookup();
    db.reset();
    expect(await db.query(RESTRICTED_ROLES_SQL)).toEqual([]);
    expect(db.restrictedLookups).toBe(1);
  });
  it('does not swallow other statements that mention roles', async () => {
    db.whenOne(/FROM roles WHERE is_restricted/, { id: 'R1' });
    expect(await db.queryOne('SELECT id FROM roles WHERE is_restricted')).toEqual({ id: 'R1' });
    expect(db.calls).toHaveLength(1);
  });
});

describe('accessLookup helpers for hand-written mocks', () => {
  it('recognise the restricted-roles statement and the account statement, and nothing else', () => {
    expect(isRestrictedRolesLookup(RESTRICTED_ROLES_SQL)).toBe(true);
    expect(isRestrictedRolesLookup(`${RESTRICTED_ROLES_SQL}\n`)).toBe(true);
    expect(isRestrictedRolesLookup('SELECT id FROM roles')).toBe(false);
    expect(isAuthLookup(ACCESS_LOOKUP_SQL)).toBe(true);
    expect(isAuthLookup(RESTRICTED_ROLES_SQL)).toBe(true);
    expect(isAuthLookup('SELECT 1')).toBe(false);
  });
  it('authLookupRows answers an active account for the first and no restricted roles for the second', () => {
    expect(authLookupRows(ACCESS_LOOKUP_SQL)).toEqual([{ is_active: true }]);
    expect(authLookupRows(RESTRICTED_ROLES_SQL)).toBe(NO_RESTRICTED_ROWS);
    expect(NO_RESTRICTED_ROWS).toEqual([]);
  });
});
