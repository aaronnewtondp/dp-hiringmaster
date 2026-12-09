// Restricted roles — the pure half (no database, no Express state beyond what is passed in).
//
// A restricted role (`roles.is_restricted`) and everything tied to it is visible ONLY to the users listed in `role_access`; a
// persona (HR, Leadership, Super Admin, a named Hiring Manager) never grants access to it. middleware/auth.ts computes
// `req.hiddenRoleIds` once per request (the restricted roles THIS caller is not listed on) from services/roleAccess.ts; every
// list, count, aggregate and by-id route then uses the helpers below, in the `namedHiringManagerSql` style: a SQL fragment that
// takes the array as ONE bound parameter.
//
// Rules the helpers encode (do not "simplify" them):
//  - A hidden thing answers with the SAME 404 body as a nonexistent id, never 403 (ids are sequential, so a 403 would confirm
//    the id exists) and never 401 (the frontend interceptor signs the user out on a 401).
//  - `<> ALL` over a possibly-NULL role id: a NULL makes the comparison NULL and the row silently vanishes (or leaks, under the
//    opposite polarity). Every fragment therefore COALESCEs the role id to '' first, so a row with no role at all stays visible
//    to a list that is meant to show it and a hidden id can never match '' (role ids are never empty).
//  - With nothing hidden, callers skip the clause entirely (`hiddenFragment` returns '' for an empty set), so the unfiltered
//    path is byte-for-byte the SQL it was before restricted roles existed.
import type { Request, Response } from 'express';

/**
 * The one statement that loads the restricted roles and who may see each (services/roleAccess.ts runs it; the test doubles in
 * src/test/ answer it by exact text, which is why it lives here and not next to the query). `allowed` is the user ids as text.
 */
export const RESTRICTED_ROLES_SQL =
  `SELECT r.id, COALESCE(array_agg(ra.user_id::text) FILTER (WHERE ra.user_id IS NOT NULL), '{}') AS allowed ` +
  `FROM roles r LEFT JOIN role_access ra ON ra.role_id = r.id WHERE r.is_restricted GROUP BY r.id`;

/** The 404 bodies a missing id answers, per kind of thing. A hidden id must answer exactly the same. */
export const NOT_FOUND_ERROR = {
  role: 'Role not found',
  application: 'Application not found',
  candidate: 'Candidate not found',
  round: 'Round not found',
  generic: 'Not found',
} as const;
export type NotFoundKind = keyof typeof NOT_FOUND_ERROR;

/** Send the 404 a nonexistent id gets, for the given kind of thing. Returns for `return notFound(...)`-style use. */
export function sendNotFound(res: Response, kind: NotFoundKind = 'role'): void {
  res.status(404).json({ error: NOT_FOUND_ERROR[kind] });
}

/** The restricted role ids this request's user may NOT see (`[]` when authenticate() has not run or nothing is restricted). */
export function hiddenRoleIdsOf(req: Pick<Request, 'hiddenRoleIds'>): string[] {
  return req.hiddenRoleIds ?? [];
}

/**
 * Whether the caller may see this role. A null/undefined/empty role id is "no role": nothing hides it (the caller decides what a
 * missing role means). Persona is deliberately not consulted: for a restricted role only the allow-list counts.
 */
export function canViewRole(req: Pick<Request, 'hiddenRoleIds'>, roleId: string | null | undefined): boolean {
  if (roleId === null || roleId === undefined || roleId === '') return true;
  return !hiddenRoleIdsOf(req).includes(String(roleId));
}

/**
 * Guard for a handler that has resolved a role id: sends the standard 404 and returns false when the caller may not see it, so
 * the handler does `if (!assertRoleVisible(req, res, id)) return;` BEFORE any write or side effect.
 * `kind` picks the 404 body to match what the same route answers for a nonexistent id ('Role not found' for /roles, 'Application
 * not found' for /applications/:id, ...).
 */
export function assertRoleVisible(
  req: Pick<Request, 'hiddenRoleIds'>,
  res: Response,
  roleId: string | null | undefined,
  kind: NotFoundKind = 'role',
): boolean {
  if (canViewRole(req, roleId)) return true;
  sendNotFound(res, kind);
  return false;
}

// ─── SQL fragments ──────────────────────────────────────────────────────────────────────────────────────────────────────
// `paramIdx` is the 1-based position of the bound `text[]` parameter (the caller pushes `hiddenRoleIdsOf(req)` there).

/** `<roleCol> is not one of the hidden roles` — NULL-safe: a NULL role column counts as visible. */
export function hiddenRolesSql(roleCol: string, paramIdx: number): string {
  return `COALESCE(${roleCol}::text, '') <> ALL($${paramIdx}::text[])`;
}

/** The same, as an ` AND ...` suffix, or '' when nothing is hidden (callers then also skip pushing the parameter). */
export function hiddenFragment(hidden: readonly string[], roleCol: string, paramIdx: number): string {
  return hidden.length ? ` AND ${hiddenRolesSql(roleCol, paramIdx)}` : '';
}

/**
 * For system context with no user (e-mails, digests, crons): the role itself is not restricted. NULL-safe, so it also works on
 * a LEFT JOINed roles alias that matched nothing (such a row counts as not restricted).
 */
export function notRestrictedSql(roleAlias = 'r'): string {
  return `NOT COALESCE(${roleAlias}.is_restricted, false)`;
}

/**
 * A `pending_actions` row (alias `pa`) is about a hidden role. The effective role is the application's current role, else the
 * row's own: some writers insert rows with no role_id (the 'Schedule interview' and 'Founder Review' actions, a few SLA rows), and
 * `pending_actions.role_id` goes stale when an application is moved to another role. `appAlias` is the (LEFT JOINed) applications
 * alias. Returns the condition for rows to KEEP.
 */
export function visiblePendingActionSql(paAlias: string, appAlias: string, paramIdx: number): string {
  return `NOT (COALESCE(${appAlias}.role_id, ${paAlias}.role_id, '') = ANY($${paramIdx}::text[]))`;
}

/**
 * An `activity_log` row (alias `al`) to KEEP: its own role_id is not hidden AND the application it is about is not on a hidden
 * role. Both legs are NULL-safe.
 */
export function visibleActivitySql(alAlias: string, paramIdx: number): string {
  return `(${alAlias}.role_id IS NULL OR ${alAlias}.role_id <> ALL($${paramIdx}::text[])) ` +
    `AND (${alAlias}.application_id IS NULL OR ${alAlias}.application_id NOT IN ` +
    `(SELECT hx.id FROM applications hx WHERE hx.role_id = ANY($${paramIdx}::text[])))`;
}

/**
 * A candidate (alias `cAlias`) to KEEP, for a caller with hidden roles: a candidate with applications is visible only while at
 * least one of them is on a role the caller may see; a candidate with no application at all stays visible (the unmatched-role
 * text of such a row is scrubbed separately).
 */
export function visibleCandidateSql(cAlias: string, paramIdx: number): string {
  return `(NOT EXISTS (SELECT 1 FROM applications ax WHERE ax.candidate_id = ${cAlias}.id) ` +
    `OR EXISTS (SELECT 1 FROM applications ax WHERE ax.candidate_id = ${cAlias}.id AND COALESCE(ax.role_id, '') <> ALL($${paramIdx}::text[])))`;
}
