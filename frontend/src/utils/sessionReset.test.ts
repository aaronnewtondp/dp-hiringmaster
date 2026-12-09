import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clearPersistedUiState } from './sessionReset.ts';

beforeEach(() => { sessionStorage.clear(); localStorage.clear(); });

describe('clearPersistedUiState', () => {
  it('removes every hms: key from sessionStorage and nothing else', () => {
    sessionStorage.setItem('hms:candidates.roleIds', '["R1"]');
    sessionStorage.setItem('hms:dashboard.search', '"x"');
    sessionStorage.setItem('hmsx', 'kept');
    sessionStorage.setItem('other', 'kept');
    localStorage.setItem('hms:local', 'kept');
    localStorage.setItem('hms_token', 'kept');
    clearPersistedUiState();
    expect(sessionStorage.length).toBe(2);
    expect(sessionStorage.getItem('hmsx')).toBe('kept');
    expect(sessionStorage.getItem('other')).toBe('kept');
    expect(localStorage.getItem('hms:local')).toBe('kept');
    expect(localStorage.getItem('hms_token')).toBe('kept');
  });

  it('is a no-op on an empty storage', () => {
    expect(() => clearPersistedUiState()).not.toThrow();
  });

  it('never throws when storage is blocked', () => {
    const spy = vi.spyOn(Storage.prototype, 'key').mockImplementation(() => { throw new Error('blocked'); });
    sessionStorage.setItem('hms:a', '1');
    expect(() => clearPersistedUiState()).not.toThrow();
    spy.mockRestore();
  });
});
