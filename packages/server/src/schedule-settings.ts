import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { RuleError } from '@risk/engine';
import type { Store } from './store.js';
import type { TournamentSnapshot } from './tournaments.js';
import { nextStart, parseSchedule, SAVED_SCHEDULE_SOURCE, TournamentScheduler, type ScheduleEntry } from './tournament-schedule.js';

export interface ScheduleSettingsView {
  source: string | null;
  entries: unknown[];
  nextStarts: number[];
  persistent: boolean;
  envSource: string | null;
}

export class ScheduleSettings {
  constructor(
    private store: Store,
    private entriesFile: string | null,
    private stateFile: string | null,
    private onOpened: ((t: TournamentSnapshot, e: ScheduleEntry) => void) | null,
    private raw: unknown[],
    private source: string | null,
    private env: { raw: unknown[]; source: string } | null,
  ) {}

  view(): ScheduleSettingsView {
    const now = this.store.tournaments.clock.now();
    return {
      source: this.source,
      entries: this.raw,
      nextStarts: (this.store.schedule?.entries ?? []).map((e) => nextStart(e, now)),
      persistent: this.entriesFile !== null,
      envSource: this.env?.source ?? null,
    };
  }

  replace(raw: unknown): ScheduleSettingsView {
    if (!Array.isArray(raw)) throw new RuleError('entries must be a list of schedule entries');
    const entries = raw.length ? parseSchedule(raw, this.store.tournaments) : [];
    if (this.entriesFile) {
      mkdirSync(dirname(this.entriesFile), { recursive: true });
      const tmp = `${this.entriesFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(raw, null, 2));
      renameSync(tmp, this.entriesFile);
    }
    this.run(entries, raw, SAVED_SCHEDULE_SOURCE);
    return this.view();
  }

  reset(): ScheduleSettingsView {
    const raw = this.env?.raw ?? [];
    const entries = raw.length ? parseSchedule(raw, this.store.tournaments) : [];
    if (this.entriesFile && existsSync(this.entriesFile)) rmSync(this.entriesFile);
    this.run(entries, raw, this.env?.source ?? null);
    return this.view();
  }

  private run(entries: ScheduleEntry[], raw: unknown[], source: string | null) {
    const old = this.store.schedule;
    if (old) {
      old.persist();
      old.stop();
      if (!entries.length) old.cancelOpen();
    }
    this.store.schedule = entries.length ? new TournamentScheduler(this.store.tournaments, entries, this.stateFile, this.onOpened) : null;
    this.raw = raw;
    this.source = entries.length ? source : null;
    console.log(`tournament schedule: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} from ${this.source ?? 'nowhere (off)'}`);
  }
}
