// Restricted roles — the database half. See utils/roleAccess.ts for what the feature is and the SQL helpers.
//
// ONE global answer ("which roles are restricted, and which user ids may see each") is cached per server instance for
// ROLE_ACCESS_CACHE_TTL_MS, de-duplicated while a load is in flight, and dropped by invalidateRoleAccess(). Per-user hidden sets
// are derived from it in memory, so authenticate() costs at most one small query per instance per TTL, whoever calls.
//
// Honest limit: another warm serverless instance can keep showing a role that was JUST restricted (or keep hiding one that was just
// opened up) for up to the TTL. The writer's own instance is immediate (it calls invalidateRoleAccess()). So wait out the TTL, or
// redeploy, before creating data for a role that was only just restricted.
//
// Failure is closed: a database error is never cached and is thrown as RoleAccessUnavailableError, which authenticate() turns into a
// 503 'Could not verify role access' — it never falls back to "nothing is restricted".
import { query } from '../db/index.js';
import { RESTRICTED_ROLES_SQL } from '../utils/roleAccess.js';

export const ROLE_ACCESS_CACHE_TTL_MS = 5_000;

export interface RestrictedRole {
  id: string;
  /** users.id (as text) of everyone who may see the role. Empty = nobody. */
  allowed: string[];
}

/** The restricted-roles lookup failed; callers must fail closed (503), never assume "nothing is restricted". */
export class RoleAccessUnavailableError extends Error {
  readonly status = 503;
  constructor(cause?: unknown) {
    super('Could not verify role access');
    this.name = 'RoleAccessUnavailableError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

let cached: { at: number; roles: RestrictedRole[] } | null = null;
let inFlight: Promise<RestrictedRole[]> | null = null;
// Bumped by every invalidateRoleAccess(): a load that started before it may have read the rows BEFORE the write committed, so it
// answers the request that waited for it but is never cached.
let epoch = 0;

/** Forget the cached answer (call after anything that changes is_restricted or role_access). */
export function invalidateRoleAccess(): void {
  epoch++;
  cached = null;
  inFlight = null;
}

function normalise(rows: unknown): RestrictedRole[] {
  if (!Array.isArray(rows)) return [];
  return rows.map(r => {
    const row = r as { id?: unknown; allowed?: unknown };
    return {
      id: String(row.id),
      allowed: Array.isArray(row.allowed) ? row.allowed.map(String) : [],
    };
  });
}

/** Every restricted role with its allow-list. Cached (5 s), single-flight; throws RoleAccessUnavailableError on a database failure. */
export async function loadRestrictedRoles(): Promise<RestrictedRole[]> {
  const now = Date.now();
  if (cached && now - cached.at < ROLE_ACCESS_CACHE_TTL_MS) return cached.roles;
  if (inFlight) return inFlight;
  const myEpoch = epoch;
  const load: Promise<RestrictedRole[]> = (async () => {
    let roles: RestrictedRole[];
    try {
      roles = normalise(await query(RESTRICTED_ROLES_SQL));
    } catch (err) {
      throw new RoleAccessUnavailableError(err);
    }
    if (myEpoch === epoch) cached = { at: Date.now(), roles };
    return roles;
  })();
  inFlight = load;
  // Release the slot whatever happened (only if it is still ours: an invalidation may already have replaced it).
  const release = () => { if (inFlight === load) inFlight = null; };
  load.then(release, release);
  return load;
}

/**
 * The restricted role ids this user may NOT see. A user is allowed only when their id is on the role's list: persona never counts.
 * `everythingHidden` (smoke-test accounts) hides every restricted role even if the account somehow sits on a list.
 */
export async function hiddenRoleIdsFor(userId: string | undefined, opts: { everythingHidden?: boolean } = {}): Promise<string[]> {
  const roles = await loadRestrictedRoles();
  if (opts.everythingHidden || !userId) return roles.map(r => r.id);
  return roles.filter(r => !r.allowed.includes(userId)).map(r => r.id);
}
