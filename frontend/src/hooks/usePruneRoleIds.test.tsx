import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { usePruneRoleIds } from './usePruneRoleIds.ts';

const opts = (...ids: string[]) => ids.map(value => ({ value }));

describe('usePruneRoleIds', () => {
  it('drops a remembered role the dropdown does not offer (a restricted role the person may not see) and keeps the rest', () => {
    const set = vi.fn();
    renderHook(() => usePruneRoleIds(['R0001', 'R0023'], set, opts('R0001', 'R0002')));
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith(['R0001']);
  });

  it('can empty the filter completely', () => {
    const set = vi.fn();
    renderHook(() => usePruneRoleIds(['R0023'], set, opts('R0001')));
    expect(set).toHaveBeenCalledWith([]);
  });

  it('does nothing while the options have not loaded (a slow or failed request never wipes a filter)', () => {
    const set = vi.fn();
    renderHook(() => usePruneRoleIds(['R0023'], set, undefined));
    expect(set).not.toHaveBeenCalled();
  });

  it('does nothing when every remembered role is offered, or when none is remembered', () => {
    const set = vi.fn();
    renderHook(() => usePruneRoleIds(['R0001'], set, opts('R0001', 'R0002')));
    renderHook(() => usePruneRoleIds([], set, opts('R0001')));
    expect(set).not.toHaveBeenCalled();
  });

  it('an options list that loaded empty prunes everything', () => {
    const set = vi.fn();
    renderHook(() => usePruneRoleIds(['R0001'], set, []));
    expect(set).toHaveBeenCalledWith([]);
  });

  it('does not re-run for a new array with the same ids', () => {
    const set = vi.fn();
    const { rerender } = renderHook(({ o }) => usePruneRoleIds(['R0001'], set, o), { initialProps: { o: opts('R0001') } });
    rerender({ o: opts('R0001') });
    expect(set).not.toHaveBeenCalled();
  });
});
