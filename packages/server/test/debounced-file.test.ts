import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DebouncedFile } from '../src/debounced-file.js';
import { NO_SEAT_CAPS, SeatRequests } from '../src/seat-requests.js';
import { Store } from '../src/store.js';

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'risk-debounced-'));
}

describe('DebouncedFile', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('a burst of requests is one write, and it holds the newest content', () => {
    const file = join(tmpDir(), 'a.json');
    const out = new DebouncedFile(file, 5000);
    out.request(() => '{"n":1}');
    vi.advanceTimersByTime(0);
    expect(out.writes).toBe(1);
    for (let n = 2; n <= 50; n++) {
      out.request(() => `{"n":${n}}`);
      vi.advanceTimersByTime(100);
    }
    // 50 requests over 5 s: still only the first write plus at most the one the gap allows.
    expect(out.writes).toBeLessThanOrEqual(2);
    vi.advanceTimersByTime(5000);
    expect(out.writes).toBe(2);
    expect(readFileSync(file, 'utf8')).toBe('{"n":50}');
  });

  it('writes at most once per interval however often it is asked', () => {
    const out = new DebouncedFile(join(tmpDir(), 'b.json'), 5000);
    for (let t = 0; t < 60_000; t += 250) {
      out.request(() => JSON.stringify({ t }));
      vi.advanceTimersByTime(250);
    }
    // One minute of requests every 250 ms (240 of them): about 12 writes, never more than one per 5 s.
    expect(out.writes).toBeLessThanOrEqual(13);
    expect(out.writes).toBeGreaterThanOrEqual(10);
  });

  it('skips a write whose content is what is already on disk', () => {
    const file = join(tmpDir(), 'c.json');
    const out = new DebouncedFile(file, 1000);
    out.flush(() => '{"same":true}');
    out.flush(() => '{"same":true}');
    out.request(() => '{"same":true}');
    vi.advanceTimersByTime(5000);
    expect(out.writes).toBe(1);
    out.flush(() => '{"same":false}');
    expect(out.writes).toBe(2);
  });

  it('flush writes the waiting content now, atomically (no temp file left behind)', () => {
    const dir = tmpDir();
    const file = join(dir, 'd.json');
    const out = new DebouncedFile(file, 5000);
    out.request(() => '{"v":1}');
    vi.advanceTimersByTime(0);
    out.request(() => '{"v":2}');
    expect(out.dirty).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('{"v":1}');
    out.flush();
    expect(out.dirty).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('{"v":2}');
    expect(readdirSync(dir)).toEqual(['d.json']);
    // The timer the request armed does not write again.
    vi.advanceTimersByTime(10_000);
    expect(out.writes).toBe(2);
  });

  it('does nothing without a file', () => {
    const out = new DebouncedFile(null);
    out.request(() => 'x');
    out.flush(() => 'y');
    vi.advanceTimersByTime(10_000);
    expect(out.writes).toBe(0);
  });

  it('a failed serialize leaves the old file whole', () => {
    const file = join(tmpDir(), 'e.json');
    writeFileSync(file, '{"old":true}');
    const out = new DebouncedFile(file, 1000);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    out.flush(() => {
      throw new Error('boom');
    });
    expect(readFileSync(file, 'utf8')).toBe('{"old":true}');
    expect(out.writes).toBe(0);
    err.mockRestore();
  });
});

describe('Store snapshots', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('many game changes rewrite games.json and tournaments.json a few times, and save() still writes at once', () => {
    const dir = tmpDir();
    const store = new Store(join(dir, 'games.json'));
    const games = (store as any).gamesOut as DebouncedFile;
    // A new table every 300 ms for a minute (each one changes the snapshot and asks for a save).
    for (let i = 0; i < 200; i++) {
      store.create(`Table ${i}`, { maxPlayers: 2 }, 'Host');
      vi.advanceTimersByTime(300);
    }
    // Bounded by one write per 5 s, not one per 500 ms (which would be 100+).
    expect(games.writes).toBeGreaterThanOrEqual(5);
    expect(games.writes).toBeLessThanOrEqual(14);
    store.save();
    expect(JSON.parse(readFileSync(join(dir, 'games.json'), 'utf8'))).toHaveLength(store.rooms.size);
    const before = games.writes;
    store.save();
    expect(games.writes).toBe(before);
  });
});

describe('the Delove pool poll', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('a poll every second for a minute rewrites seat-requests.json a handful of times, and shutdown flushes the last one', () => {
    const dir = tmpDir();
    const file = join(dir, 'seat-requests.json');
    const store = new Store(null);
    const requests = new SeatRequests(store.tournaments, NO_SEAT_CAPS, 'pool-key', file);
    const out = (requests as any).out as DebouncedFile;
    for (let s = 0; s < 60; s++) {
      requests.report(s % 3, 0);
      vi.advanceTimersByTime(1000);
    }
    // 60 polls with a changing free count: one write per 5 s at most (it used to be 60).
    expect(out.writes).toBeLessThanOrEqual(13);
    requests.report(7, 1);
    requests.flush();
    expect(JSON.parse(readFileSync(file, 'utf8')).pool).toMatchObject({ free: 7, freeSearch: 1 });
    expect(readdirSync(dir)).toEqual(['seat-requests.json']);
  });
});
