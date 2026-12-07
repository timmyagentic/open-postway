import { afterEach, describe, expect, it, vi } from 'vitest';
import { pollIntervalMs, runMailboxSegment, segmentWindow, superviseMailboxes } from '../src/worker/relay/listener';
import type { RelayEnv } from '../src/worker/relay/profile';

afterEach(() => vi.useRealTimers());
describe('Cloudflare listener windows', () => {
  it('keeps the old listener eligible for handover even with a late minute tick', () => {
    const boundary = Date.UTC(2026, 10, 28, 6, 35, 0);
    const predecessor = segmentWindow(boundary - 5_000); // :34:55 tick
    const successor = segmentWindow(boundary + 55_000); // :35:55 tick
    expect(predecessor.epoch).toBe(boundary - 300_000);
    expect(successor.epoch).toBe(boundary);
    expect(predecessor.until - (boundary + 55_000)).toBe(35_000);
    expect(segmentWindow(boundary + 115_000)).toEqual(successor);
    expect(successor.until - successor.epoch).toBeLessThan(15 * 60_000);
    expect(pollIntervalMs).toBe(10_000);
  });
  it('ignores delivery of an already expired Cron event before opening storage or mail', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T06:42:00Z'));
    const prepare = vi.fn();
    await runMailboxSegment({ DB: { prepare } } as unknown as RelayEnv, Date.parse('2026-11-28T06:35:00Z'));
    expect(prepare).not.toHaveBeenCalled();
  });
  it('starts only the next due source per tick and offsets its window', async () => {
    vi.useFakeTimers();
    const boundary = Date.UTC(2026, 11, 7, 15, 0);
    const now = boundary + 65_000;
    vi.setSystemTime(now);
    const route = { paused: 0, lock_until: 0, in_flight: null, problem: null };
    const begin = vi.fn<(...args: unknown[]) => { first: () => Promise<null> }>(
      () => ({ first: async () => null }),
    );
    const DB = {
      prepare: vi.fn((sql: string) =>
        sql.startsWith('SELECT')
          ? { all: async () => ({
              results: [
                { ...route, slot: 'active', listener_epoch: boundary, listener_until: now + 50_000 },
                { ...route, slot: 'active:qq', listener_epoch: boundary - 240_000, listener_until: now + 25_000 },
                { ...route, slot: 'active:paused', paused: 1, listener_epoch: -1, listener_until: 0 },
              ],
            }) }
          : { bind: begin },
      ),
    };
    await superviseMailboxes({ DB } as unknown as RelayEnv, now);
    expect(begin).toHaveBeenCalledOnce();
    expect(begin.mock.calls[0]).toEqual([
      expect.any(String), boundary + 60_000, now + 90_000, 'active:qq', now,
      boundary + 60_000, boundary + 60_000, now,
    ]);
  });
});
