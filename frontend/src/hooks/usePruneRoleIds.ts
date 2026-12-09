import { useEffect } from 'react';

/**
 * Drops persisted Role-filter ids that the role dropdown no longer offers.
 *
 * `roleIds` is remembered in sessionStorage; the dropdown's options come from GET /roles/filter-options, which never lists a role the signed-in person
 * may not see (a restricted role they are not on the allow-list of, a role that has since closed). A remembered id that is not offered would otherwise
 * stay an invisible filter: sent to the API, narrowing the list, and impossible to untick. Does nothing until the options have loaded
 * (`options` undefined), so a slow or failed request never wipes a filter.
 */
export function usePruneRoleIds(
  roleIds: string[],
  setRoleIds: (value: string[]) => void,
  options: ReadonlyArray<{ value: string }> | undefined,
): void {
  // a string key, not the array: callers build `options` with .map on every render
  const offeredKey = options ? options.map(o => o.value).join('\u0000') : null;
  useEffect(() => {
    if (offeredKey === null || roleIds.length === 0) return;
    const offered = new Set(offeredKey === '' ? [] : offeredKey.split('\u0000'));
    const kept = roleIds.filter(id => offered.has(id));
    if (kept.length !== roleIds.length) setRoleIds(kept);
    // setRoleIds comes from usePersistedState and is a new function every render: depending on it would re-run this every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offeredKey, roleIds]);
}
