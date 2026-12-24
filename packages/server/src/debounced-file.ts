import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const FILE_WRITE_MIN_INTERVAL_MS = 5000;

export class DebouncedFile {
  private timer: NodeJS.Timeout | null = null;
  private pending: (() => string) | null = null;
  private lastWriteAt = 0;
  private lastHash: string | null = null;
  writes = 0;

  constructor(
    private file: string | null,
    private minIntervalMs = FILE_WRITE_MIN_INTERVAL_MS,
    private now: () => number = Date.now,
    private label = 'file',
  ) {}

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

  get dirty(): boolean {
    return this.pending !== null;
  }
}
