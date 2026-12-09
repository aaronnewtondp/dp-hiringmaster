// Shared by tests that drive the REAL authenticate() with a hand-written database mock (the fakeDb-based harness answers this
// itself, see FakeDb.setUserAccess). authenticate() confirms the account is still active with this exact statement; a mock
// that is sequence- or catch-all-based must answer it FIRST so the lookup neither consumes a programmed reply nor shows up in
// the assertions about what the route itself queried.
export const ACCESS_LOOKUP_SQL = 'SELECT is_active, persona FROM users WHERE id=$1';

/** True for authenticate()'s live account-status lookup. */
export function isAccessLookup(sql: unknown): boolean {
  return String(sql).replace(/\s+/g, ' ').trim() === ACCESS_LOOKUP_SQL;
}

/** The rows an ordinary active account gets back. */
export const ACTIVE_ACCOUNT_ROWS: Array<{ is_active: boolean }> = [{ is_active: true }];

// ─── Restricted roles ─────────────────────────────────────────────────────────────────────────────────────────────────
// authenticate() then runs ONE more statement (the restricted-roles lookup, services/roleAccess.ts), cached for 5 s. A hand-written
// mock that runs the real authenticate() must answer it too (with NO_RESTRICTED_ROWS unless the test is about restricted roles),
// before its own matching, exactly like the account lookup above. The fakeDb-based harness does it itself.
import { RESTRICTED_ROLES_SQL } from '../utils/roleAccess.js';
export const RESTRICTED_ROLES_LOOKUP_SQL = RESTRICTED_ROLES_SQL;

/** True for authenticate()'s restricted-roles lookup. */
export function isRestrictedRolesLookup(sql: unknown): boolean {
  return String(sql).replace(/\s+/g, ' ').trim() === RESTRICTED_ROLES_SQL.replace(/\s+/g, ' ').trim();
}

/** What an installation with no restricted role answers. */
export const NO_RESTRICTED_ROWS: Array<{ id: string; allowed: string[] }> = [];

/** True for either of authenticate()'s two lookups; answer with `authLookupRows(sql)` when it is one. */
export function isAuthLookup(sql: unknown): boolean {
  return isAccessLookup(sql) || isRestrictedRolesLookup(sql);
}

/** The rows an ordinary, active, unrestricted installation answers to authenticate()'s two lookups (only valid when isAuthLookup(sql)). */
export function authLookupRows(sql: unknown): Array<Record<string, unknown>> {
  return isAccessLookup(sql) ? ACTIVE_ACCOUNT_ROWS : NO_RESTRICTED_ROWS;
}
