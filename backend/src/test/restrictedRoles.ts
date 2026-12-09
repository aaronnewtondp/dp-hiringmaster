// Test helper: restrict roles in a route test that uses the shared fakeDb (src/test/fakeDb.ts).
//
//   vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
//   import { setRestrictedRoles, clearRestrictedRoles } from '../test/restrictedRoles.js';
//   setRestrictedRoles([{ id: 'R0023', allowed: [TEST_USERS.super_admin.userId] }]);   // everyone else gets R0023 in req.hiddenRoleIds
//   afterEach(() => clearRestrictedRoles());
//
// It sets the fake's answer AND drops services/roleAccess.ts's 5 s cache (a stale answer would otherwise leak from one test into the
// next). Call clearRestrictedRoles() in afterEach/beforeEach of any file that restricts a role.
import { fakeDb } from './fakeDb.js';
import { invalidateRoleAccess } from '../services/roleAccess.js';

export function setRestrictedRoles(roles: Array<{ id: string; allowed: string[] }>): void {
  fakeDb.setRestrictedRoles(roles);
  invalidateRoleAccess();
}

export function clearRestrictedRoles(): void {
  fakeDb.setRestrictedRoles([]).failRestrictedLookup(false);
  invalidateRoleAccess();
}
