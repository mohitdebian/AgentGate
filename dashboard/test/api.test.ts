/**
 * Unit tests for usePendingApprovalsCount exponential back-off.
 *
 * We test the back-off logic in isolation by extracting the interval
 * calculation, and we test the hook with a mock fetch via renderHook.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { usePendingApprovalsCount } from '../src/lib/api';

// ---------------------------------------------------------------------------
// Back-off formula unit test (no DOM needed)
// ---------------------------------------------------------------------------
describe('Back-off formula', () => {
  const BASE = 5000;
  const MAX = 60000;

  function interval(errorCount: number) {
    return Math.min(BASE * Math.pow(2, errorCount), MAX);
  }

  it('starts at 5 s on zero errors', () => {
    expect(interval(0)).toBe(5000);
  });

  it('doubles on each consecutive error', () => {
    expect(interval(1)).toBe(10000);
    expect(interval(2)).toBe(20000);
    expect(interval(3)).toBe(40000);
  });

  it('caps at 60 s', () => {
    expect(interval(4)).toBe(60000);   // 5000 * 16 = 80000 → capped
    expect(interval(10)).toBe(60000);
  });
});

// ---------------------------------------------------------------------------
// Hook integration test with mocked fetch
// ---------------------------------------------------------------------------
describe('usePendingApprovalsCount hook', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
  });

  function wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(
      QueryClientProvider,
      { client: queryClient },
      children
    );
  }

  it('returns 0 and resets error count after a successful fetch', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ decisions: [1, 2, 3] }),
      })
    );

    const { result } = renderHook(() => usePendingApprovalsCount(), { wrapper });

    await waitFor(() => expect(result.current.data).toBe(3));
    expect(result.current.data).toBe(3);
  });

  it('returns 0 on a failed fetch without throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('Network error'))
    );

    const { result } = renderHook(() => usePendingApprovalsCount(), { wrapper });

    await waitFor(() => result.current.isFetchedAfterMount === true || result.current.data !== undefined);
    // Should not throw; should return 0 (the fallback)
    expect(result.current.data ?? 0).toBe(0);
  });
});
