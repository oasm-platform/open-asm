import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useFilterInteraction, useReportFilterInteraction } from './filter-interaction';

describe('useFilterInteraction', () => {
  it('is true while any reporter is open and false again when they all close or unmount', () => {
    const watcher = renderHook(() => useFilterInteraction());
    const a = renderHook(({ open }) => useReportFilterInteraction(open), { initialProps: { open: false } });
    const b = renderHook(({ open }) => useReportFilterInteraction(open), { initialProps: { open: false } });
    expect(watcher.result.current).toBe(false);

    a.rerender({ open: true });
    expect(watcher.result.current).toBe(true);
    b.rerender({ open: true });
    a.rerender({ open: false });
    expect(watcher.result.current).toBe(true);

    act(() => b.unmount());
    expect(watcher.result.current).toBe(false);
  });
});
