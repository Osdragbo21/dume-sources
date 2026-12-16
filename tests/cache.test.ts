import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TtlCache } from '../src/utils/cache.js';

describe('TtlCache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns cached values within TTL and expires them afterwards', () => {
    const cache = new TtlCache<string>({ defaultTtlMs: 1000 });
    cache.set('k1', 'v1');

    expect(cache.get('k1')).toBe('v1');
    vi.advanceTimersByTime(999);
    expect(cache.get('k1')).toBe('v1');

    vi.advanceTimersByTime(1);
    expect(cache.get('k1')).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it('caches successful getOrSet results and never caches rejected promises', async () => {
    const cache = new TtlCache<string>({ defaultTtlMs: 5000 });
    let calls = 0;

    await expect(
      cache.getOrSet('fail-key', async () => {
        calls += 1;
        throw new Error('upstream 502');
      }),
    ).rejects.toThrow('upstream 502');

    expect(cache.has('fail-key')).toBe(false);

    const ok1 = await cache.getOrSet('fail-key', async () => {
      calls += 1;
      return 'recovered';
    });
    const ok2 = await cache.getOrSet('fail-key', async () => {
      calls += 1;
      return 'should-not-run';
    });

    expect(ok1).toBe('recovered');
    expect(ok2).toBe('recovered');
    expect(calls).toBe(2);
  });

  it('evicts oldest entry when maxEntries capacity is reached', () => {
    const cache = new TtlCache<number>({ defaultTtlMs: 10000, maxEntries: 2 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);

    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
  });
});
