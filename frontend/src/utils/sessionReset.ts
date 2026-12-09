// What a sign-out and a sign-in must wipe from the browser tab so the next person never sees the previous person's data.
//
// Restricted roles (backend: roles.is_restricted + role_access) are hidden by the API per user, but this app caches API answers in react-query under
// keys that are NOT user-scoped (['role', id], ['candidate', id], ['roles', 'filter-options'], ['dashboard', …]) and remembers filters in sessionStorage
// ('hms:*', usePersistedState). Without a wipe, one person signing out and another signing in on the same tab would be served the first person's cached
// restricted-role data (a role detail, a role in the filter dropdown) until it went stale.

const PERSISTED_PREFIX = 'hms:';

/** Removes every `hms:` key (the filters/search usePersistedState keeps) from sessionStorage. Never throws (storage can be blocked). */
export function clearPersistedUiState(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith(PERSISTED_PREFIX)) keys.push(k);
    }
    keys.forEach(k => sessionStorage.removeItem(k));
  } catch {
    // storage unavailable: nothing was remembered either
  }
}
