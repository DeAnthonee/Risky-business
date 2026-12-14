import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** A file is rewritten at most this often by the debounced paths (every write wakes fseventsd and any file watcher). */
export const FILE_WRITE_MIN_INTERVAL_MS = 5000;

/**
 * One JSON file on disk, written atomically (temp file then rename, so a crash never leaves half a file), and only
 * when its content changed. `request` is the debounced path: it keeps the newest serializer and writes at most once per
 * `minIntervalMs`. `flush` writes now (shutdown, tests, and changes that must not wait).
 */
export class DebouncedFile {
  private timer: NodeJS.Timeout | null = null;
  private pending: (() => string) | null = null;
  private lastWriteAt = 0;
  private lastHash: string | null = null;
  /** Files actually written (not skipped as unchanged); for tests and the load figures. */
  writes = 0;

  constructor(
    private file: string | null,
    private minIntervalMs = FILE_WRITE_MIN_INTERVAL_MS,
    private now: () => number = Date.now,
    private label = 'file',
  ) {}

  /** Write this content soon: after the minimum gap since the last write (`gapMs` overrides it for this request). A later request replaces an earlier one. */
  request(serialize: () => string, gapMs = this.minIntervalMs) {
    if (!this.file) return;
    this.pending = serialize;
    if (this.timer) return;
    const wait = Math.max(0, this.lastWriteAt + gapMs - this.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
    this.timer.unref();
  }

  /** Write now: the pending serializer if one is waiting, else `serialize`. Skipped when the text is what is on disk. */
  flush(serialize?: () => string) {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const make = serialize ?? this.pending;
    this.pending = null;
    if (!this.file || !make) return;
    try {
      const text = make();
      const hash = createHash('sha1').update(text).digest('hex');
      if (hash === this.lastHash) return;
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, text);
      renameSync(tmp, this.file);
      this.lastHash = hash;
      this.lastWriteAt = this.now();
      this.writes++;
    } catch (err) {
      console.error(`Failed to save ${this.label}:`, err);
    }
  }

  /** True while a debounced write is waiting. */
  get dirty(): boolean {
    return this.pending !== null;
  }
}
