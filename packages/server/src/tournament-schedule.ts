import { existsSync, readFileSync } from 'node:fs';
import { DebouncedFile } from './debounced-file.js';
import { RuleError } from '@risk/engine';
import { parseTournamentSpec } from './http.js';
import { DEFAULT_CHECKIN_MINUTES, NESTED_ROUND_MINUTES, STYLE_LABELS, type CreateTournamentSpec, type TournamentManager, type TournamentSnapshot, type TournamentStyle } from './tournaments.js';

export interface ScheduleEntryInput {
  at?: string;
  daily?: string;
  every?: number;
  tz?: string;
  name?: string;
  signupMinutes?: number;
  signupDays?: number;
  roster?: number;
  checkinMinutes?: number;
  minEntrants?: number;
  style?: TournamentStyle;
  minTable?: number | number[];
  zergs?: number;
  [key: string]: unknown;
}

export interface ScheduleEntry {
  key: string;
  at: string;
  tz: string | null;
  days: number[] | null;
  minuteOfDay: number;
  every: number | null;
  roster: number;
  minTables: number[] | null;
  signupMinutes: number;
  checkinMinutes: number;
  minEntrants: number;
  spec: CreateTournamentSpec;
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const ENTRY_KEYS = new Set(['at', 'daily', 'every', 'tz', 'signupDays', 'roster', 'style', 'minTable', 'zergs', 'name', 'signupMinutes', 'checkinMinutes', 'minEntrants', 'finalMap', 'maxEntrants', 'roundMinutes', 'territoriesPerSeat', 'finishShare', 'botDelayMs', 'options']);
export const DEFAULT_SCHEDULED_MAX = 128;
export const CANCEL_NOT_ENOUGH = 'not enough entrants';
export const CANCEL_MISSED = 'missed: the server was down at the start';
export const CANCEL_CHANGED = 'the schedule changed';

export function parseAt(at: unknown): { days: number[] | null; minuteOfDay: number } {
  const m = typeof at === 'string' ? /^\s*(?:([A-Za-z]{3}(?:\s*,\s*[A-Za-z]{3})*)\s+)?(\d{1,2}):(\d{2})\s*$/.exec(at) : null;
  if (!m) throw new RuleError('at must be "HH:MM" or "Mon,Thu HH:MM" (UTC)');
  const h = Number(m[2]);
  const min = Number(m[3]);
  if (h > 23 || min > 59) throw new RuleError(`at "${at}": the time must be 00:00-23:59`);
  let days: number[] | null = null;
  if (m[1]) {
    days = [];
    for (const d of m[1].split(',').map((x) => x.trim().toLowerCase())) {
      const i = DAYS.indexOf(d);
      if (i < 0) throw new RuleError(`at "${at}": unknown day "${d}" (Sun, Mon, Tue, Wed, Thu, Fri, Sat)`);
      if (!days.includes(i)) days.push(i);
    }
    days.sort();
  }
  return { days, minuteOfDay: h * 60 + min };
}

function zoned(utcMs: number, tz: string): { y: number; m: number; d: number; offset: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(utcMs);
  const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)])) as Record<string, number>;
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return { y: p.year, m: p.month - 1, d: p.day, offset: Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / 60_000) };
}

function zonedInstant(y: number, m: number, d: number, minuteOfDay: number, tz: string): number {
  const wall = Date.UTC(y, m, d, 0, minuteOfDay);
  let t = wall - zoned(wall, tz).offset * 60_000;
  t = wall - zoned(t, tz).offset * 60_000;
  return t;
}

export function validTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function nextStart(e: Pick<ScheduleEntry, 'days' | 'minuteOfDay'> & { tz?: string | null; every?: number | null }, after: number): number {
  if (e.every) {
    const first = Math.floor(after / 60_000) + 1;
    const off = (((first - e.minuteOfDay) % e.every) + e.every) % e.every;
    return (off ? first + e.every - off : first) * 60_000;
  }
  if (e.tz) {
    const today = zoned(after, e.tz);
    for (let i = 0; i <= 8; i++) {
      const t = zonedInstant(today.y, today.m, today.d + i, e.minuteOfDay, e.tz);
      const weekday = new Date(Date.UTC(today.y, today.m, today.d + i)).getUTCDay();
      if (t > after && (!e.days || e.days.includes(weekday))) return t;
    }
    throw new Error('unreachable: no start within 8 days');
  }
  const d = new Date(after);
  for (let i = 0; i <= 8; i++) {
    const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + i, 0, e.minuteOfDay);
    if (t > after && (!e.days || e.days.includes(new Date(t).getUTCDay()))) return t;
  }
  throw new Error('unreachable: no start within 8 days');
}

export function parseSchedule(raw: unknown, tournaments: Pick<TournamentManager, 'checkNested'>): ScheduleEntry[] {
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length) throw new RuleError('the schedule is empty');
  return list.map((item, i) => {
    const where = `schedule entry ${i + 1}`;
    try {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new RuleError('must be an object with "at" or "daily"');
      const e = item as ScheduleEntryInput;
      for (const k of Object.keys(e)) if (!ENTRY_KEYS.has(k)) throw new RuleError(`unknown key "${k}"`);
      if ((e.at === undefined) === (e.daily === undefined)) throw new RuleError('give either "at" or "daily"');
      if (e.daily !== undefined && (typeof e.daily !== 'string' || !/^\s*\d{1,2}:\d{2}\s*$/.test(e.daily))) throw new RuleError('daily must be "HH:MM"');
      if (e.tz !== undefined && !validTimeZone(e.tz)) throw new RuleError(`unknown time zone "${String(e.tz)}" (use an IANA name such as America/New_York)`);
      const at = String(e.at ?? e.daily);
      const { days, minuteOfDay } = parseAt(at);
      const whole = (v: unknown, name: string, lo: number, hi: number, fallback: number) => {
        if (v === undefined) return fallback;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) throw new RuleError(`${name} must be a whole number from ${lo} to ${hi}`);
        return v;
      };
      let every: number | null = null;
      if (e.every !== undefined) {
        every = whole(e.every, 'every', 5, 1440, 0);
        if (1440 % every) throw new RuleError('every must divide a day (1440 minutes): 5, 10, 15, 20, 30, 60, 120, ...');
        if (e.daily !== undefined || e.tz !== undefined || days) throw new RuleError('every goes with a plain "at": "HH:MM" (UTC), not with daily, tz or day names');
      }
      if (e.signupDays !== undefined && e.signupMinutes !== undefined) throw new RuleError('give signupMinutes or signupDays, not both');
      const signupMinutes = e.signupDays !== undefined ? whole(e.signupDays, 'signupDays', 1, 7, 1) * 1440 : whole(e.signupMinutes, 'signupMinutes', 1, 10080, 60);
      if (every && signupMinutes > every) throw new RuleError(`signupMinutes (${signupMinutes}) must be at most every (${every})`);
      const roster = whole(e.roster, 'roster', 0, 100, 0);
      const checkinMinutes = whole(e.checkinMinutes, 'checkinMinutes', 1, Math.min(60, signupMinutes), Math.min(DEFAULT_CHECKIN_MINUTES, signupMinutes));
      const minEntrants = whole(e.minEntrants, 'minEntrants', 2, 256, 2);
      const { at: _at, signupMinutes: _s, minEntrants: _m, ...rest } = e;
      const { checkinMinutes: _c, daily: _d, every: _ev, tz: _t, signupDays: _sd, roster: _r, minTable: _mt, ...specRest } = rest;
      const minTables = e.minTable === undefined ? null : Array.isArray(e.minTable) ? e.minTable : [e.minTable];
      if (minTables && (!minTables.length || minTables.length > 24)) throw new RuleError('minTable must be a number or a list of 1-24 numbers');
      const spec: CreateTournamentSpec = { ...parseTournamentSpec({ ...specRest, format: 'nested' }), name: String(e.name ?? 'Scheduled tournament') };
      for (const minTable of minTables ?? [undefined]) tournaments.checkNested({ ...spec, ...(minTable !== undefined ? { minTable } : {}) });
      const zergs = spec.zergs ?? 0;
      if (roster + zergs > (spec.maxEntrants ?? DEFAULT_SCHEDULED_MAX)) throw new RuleError(`roster (${roster})${zergs ? ` plus zergs (${zergs})` : ''} is more than maxEntrants (${spec.maxEntrants ?? DEFAULT_SCHEDULED_MAX})`);
      const key = JSON.stringify({ at: e.at, signupMinutes, minEntrants, ...rest });
      return { key, at, tz: e.tz ?? null, days, minuteOfDay, every, roster, minTables, signupMinutes, checkinMinutes, minEntrants, spec };
    } catch (err) {
      throw new RuleError(`${where}: ${(err as Error).message}`);
    }
  });
}

export function slotMinTable(e: Pick<ScheduleEntry, 'minTables' | 'every'>, startsAt: number): number | undefined {
  if (!e.minTables) return undefined;
  const n = Math.floor(startsAt / ((e.every ?? 1440) * 60_000));
  return e.minTables[n % e.minTables.length];
}

export const SAVED_SCHEDULE_FILE = 'tournament-schedule-entries.json';
export const SAVED_SCHEDULE_SOURCE = 'the settings page';

export function scheduleFromSaved(file: string | null): { raw: unknown; source: string } | null {
  if (!file || !existsSync(file)) return null;
  return { raw: JSON.parse(readFileSync(file, 'utf8')), source: SAVED_SCHEDULE_SOURCE };
}

export function scheduleFromEnv(env: NodeJS.ProcessEnv): { raw: unknown; source: string } | null {
  if (env.RISK_TOURNAMENT_SCHEDULE) return { raw: JSON.parse(env.RISK_TOURNAMENT_SCHEDULE), source: 'RISK_TOURNAMENT_SCHEDULE' };
  if (env.RISK_TOURNAMENT_SCHEDULE_FILE) return { raw: JSON.parse(readFileSync(env.RISK_TOURNAMENT_SCHEDULE_FILE, 'utf8')), source: 'RISK_TOURNAMENT_SCHEDULE_FILE' };
  return null;
}

interface Slot {
  startsAt: number;
  tournamentId: string | null;
  done: boolean;
}

export interface NextTournament {
  next: {
    id: string | null;
    name: string;
    startsAt: number;
    opensAt: number;
    checkinOpensAt: number;
    entrants: number;
    checkedIn?: number;
    maxEntrants: number | null;
    minEntrants: number;
    roster: number;
    tz: string | null;
    style: TournamentStyle;
    label: string;
    minTable: number | null;
    zergs: number;
  } | null;
  running: { id: string; name: string; startsAt: number; round: number; style: TournamentStyle; label: string } | null;
  cancelled: { id: string; name: string; startsAt: number; reason: string; style: TournamentStyle; label: string } | null;
}

function styleOf(style: TournamentStyle | undefined): { style: TournamentStyle; label: string } {
  const s = style ?? 'classic';
  return { style: s, label: STYLE_LABELS[s] };
}

export class TournamentScheduler {
  private slots = new Map<string, Slot>();
  private oneOffs = new Map<string, { entry: string; slot: Slot }>();
  private timer: unknown = null;
  private retryAt = new Map<string, number>();
  private stopped = false;
  private out: DebouncedFile;

  constructor(
    private tournaments: TournamentManager,
    readonly entries: ScheduleEntry[],
    file: string | null,
    private onOpened: ((t: TournamentSnapshot, e: ScheduleEntry) => void) | null = null,
  ) {
    this.out = new DebouncedFile(file, undefined, undefined, 'the tournament schedule state');
    if (file && existsSync(file)) {
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8')) as { slots?: Record<string, Slot>; oneOffs?: Record<string, { entry: string; slot: Slot }> };
        for (const e of entries) if (saved.slots?.[e.key]) this.slots.set(e.key, saved.slots[e.key]);
        for (const [key, run] of Object.entries(saved.oneOffs ?? {})) {
          if (entries.some((e) => e.key === run.entry)) this.oneOffs.set(key, run);
          else if (run.slot.tournamentId && this.tournaments.get(run.slot.tournamentId)?.status === 'registering') this.tournaments.cancel(run.slot.tournamentId, CANCEL_CHANGED);
        }
        const keys = new Set(entries.map((e) => e.key));
        for (const [key, slot] of Object.entries(saved.slots ?? {})) {
          if (keys.has(key) || slot.done || !slot.tournamentId) continue;
          if (this.tournaments.get(slot.tournamentId)?.status === 'registering') {
            this.tournaments.cancel(slot.tournamentId, CANCEL_CHANGED);
            console.log(`tournament schedule: ${slot.tournamentId} called off (${CANCEL_CHANGED})`);
          }
        }
      } catch (err) {
        console.error('Failed to load the tournament schedule state:', err);
      }
    }
    this.tick();
  }

  private get now() {
    return this.tournaments.clock.now();
  }

  tick() {
    if (this.stopped) return;
    let wake = Infinity;
    for (const e of this.entries) {
      try {
        wake = Math.min(wake, this.step(e));
      } catch (err) {
        console.error(`tournament schedule (${e.at}):`, err);
        wake = Math.min(wake, this.now + 5 * 60_000);
      }
    }
    for (const [key, run] of this.oneOffs) {
      const e = this.entries.find((x) => x.key === run.entry);
      if (e && this.now < run.slot.startsAt) {
        wake = Math.min(wake, run.slot.startsAt);
        continue;
      }
      try {
        if (e) this.begin(e, run.slot);
      } catch (err) {
        console.error(`tournament schedule (on demand ${run.slot.tournamentId}):`, err);
      }
      this.oneOffs.delete(key);
    }
    this.save();
    this.arm(wake);
  }

  private step(e: ScheduleEntry): number {
    const now = this.now;
    let slot = this.slots.get(e.key);
    if (slot && !slot.done && slot.tournamentId && this.tournaments.get(slot.tournamentId)?.status !== 'registering') slot.done = true;
    if (!slot || slot.done) {
      const startsAt = nextStart(e, Math.max(now, slot?.startsAt ?? 0));
      slot = { startsAt, tournamentId: null, done: false };
      this.slots.set(e.key, slot);
    }
    const opensAt = slot.startsAt - e.signupMinutes * 60_000;
    if (!slot.tournamentId) {
      if (now < opensAt) return opensAt;
      if (now >= slot.startsAt) {
        slot.done = true;
        return this.step(e);
      }
      const retry = this.retryAt.get(e.key);
      if (retry !== undefined && now < retry) return retry;
      try {
        slot.tournamentId = this.open(e, slot.startsAt).id;
        this.retryAt.delete(e.key);
      } catch (err) {
        console.error(`tournament schedule: could not open "${e.spec.name}": ${(err as Error).message}`);
        const at = Math.min(now + 5 * 60_000, slot.startsAt);
        this.retryAt.set(e.key, at);
        return at;
      }
    }
    if (now < slot.startsAt) return slot.startsAt;
    this.begin(e, slot);
    return this.step(e);
  }

  private open(e: ScheduleEntry, startsAt: number): TournamentSnapshot {
    const seats = e.roster ? { delove: e.roster, maxEntrants: e.spec.maxEntrants ?? DEFAULT_SCHEDULED_MAX } : {};
    const minTable = slotMinTable(e, startsAt);
    const t = this.tournaments.create({ ...e.spec, ...seats, ...(minTable !== undefined ? { minTable } : {}), scheduled: { startsAt, checkinMinutes: e.checkinMinutes } });
    console.log(`tournament schedule: ${t.id} "${t.name}" open for sign-up, starts ${new Date(startsAt).toISOString()}${e.roster ? `, ${e.roster} roster seats requested` : ''}`);
    try {
      this.onOpened?.(t, e);
    } catch (err) {
      console.error(`tournament schedule: roster seats for ${t.id}: ${(err as Error).message}`);
    }
    return t;
  }

  private begin(e: ScheduleEntry, slot: Slot) {
    slot.done = true;
    const t = slot.tournamentId ? this.tournaments.get(slot.tournamentId) : undefined;
    if (!t || t.status !== 'registering') return;
    const people = t.entrants.filter((x) => !x.isBot && x.checkedInAt).length;
    const grace = (e.spec.roundMinutes ?? NESTED_ROUND_MINUTES) * 60_000;
    if (this.now > slot.startsAt + grace) this.tournaments.cancel(t.id, CANCEL_MISSED);
    else if (people < e.minEntrants) this.tournaments.cancel(t.id, CANCEL_NOT_ENOUGH);
    else this.tournaments.startScheduled(t.id);
    console.log(`tournament schedule: ${t.id} ${t.scheduled?.cancelled ? `called off (${t.scheduled.cancelled})` : `started with ${people} checked-in entrant(s), ${t.scheduled?.noShows ?? 0} no-show(s) swapped for Zergs`}`);
  }

  runNow(style: TournamentStyle, startsInMinutes?: number): TournamentSnapshot {
    const e = this.entries.find((x) => (x.spec.style ?? 'classic') === style);
    if (!e) throw new RuleError(`The schedule has no ${STYLE_LABELS[style]} entry`);
    const minutes = startsInMinutes ?? e.checkinMinutes;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new RuleError('startsInMinutes must be a whole number from 1 to 60');
    const startsAt = Math.ceil((this.now + minutes * 60_000) / 60_000) * 60_000;
    const t = this.open(e, startsAt);
    this.oneOffs.set(`${e.key}#now:${startsAt}:${t.id}`, { entry: e.key, slot: { startsAt, tournamentId: t.id, done: false } });
    this.tick();
    return t;
  }

  private arm(wake: number) {
    if (this.timer !== null) this.tournaments.clock.clearTimeout(this.timer);
    this.timer = null;
    if (!Number.isFinite(wake)) return;
    const ms = Math.min(Math.max(0, wake - this.now), 2 ** 31 - 1);
    this.timer = this.tournaments.clock.setTimeout(() => {
      this.timer = null;
      this.tick();
    }, ms);
  }

  next(): NextTournament {
    const scheduled = [...this.tournaments.tournaments.values()].filter((t) => t.scheduled);
    let next: NextTournament['next'] = null;
    for (const e of this.entries) {
      const slot = this.slots.get(e.key);
      if (!slot || slot.done) continue;
      if (next && next.startsAt <= slot.startsAt) continue;
      const t = slot.tournamentId ? this.tournaments.get(slot.tournamentId) : undefined;
      next = {
        id: t?.id ?? null,
        name: t?.name ?? e.spec.name ?? 'Scheduled tournament',
        startsAt: slot.startsAt,
        opensAt: slot.startsAt - e.signupMinutes * 60_000,
        checkinOpensAt: slot.startsAt - e.checkinMinutes * 60_000,
        entrants: t ? t.entrants.filter((x) => !x.isBot).length : 0,
        ...(t && this.tournaments.checkinOpen(t) ? { checkedIn: t.entrants.filter((x) => !x.isBot && x.checkedInAt).length } : {}),
        maxEntrants: t ? t.maxEntrants : (e.spec.maxEntrants ?? (e.roster ? DEFAULT_SCHEDULED_MAX : null)),
        minEntrants: e.minEntrants,
        roster: e.roster,
        tz: e.tz,
        ...styleOf(e.spec.style),
        minTable: t?.nested?.minTable ?? slotMinTable(e, slot.startsAt) ?? null,
        zergs: e.spec.zergs ?? 0,
      };
    }
    const playing = scheduled.filter((t) => t.status === 'running').sort((a, b) => b.scheduled!.startsAt - a.scheduled!.startsAt)[0];
    const lastStarted = Math.max(0, ...scheduled.filter((t) => t.status !== 'registering' && !t.scheduled!.cancelled).map((t) => t.scheduled!.startsAt));
    const off = scheduled.filter((t) => t.scheduled!.cancelled && t.scheduled!.startsAt > lastStarted).sort((a, b) => b.scheduled!.startsAt - a.scheduled!.startsAt)[0];
    return {
      next,
      running: playing ? { id: playing.id, name: playing.name, startsAt: playing.scheduled!.startsAt, round: playing.rounds.length, ...styleOf(playing.nested?.style) } : null,
      cancelled: off ? { id: off.id, name: off.name, startsAt: off.scheduled!.startsAt, reason: off.scheduled!.cancelled!, ...styleOf(off.nested?.style) } : null,
    };
  }

  persist() {
    this.save();
  }

  private save() {
    this.out.flush(() => JSON.stringify({ slots: Object.fromEntries(this.slots), oneOffs: Object.fromEntries(this.oneOffs) }));
  }

  cancelOpen() {
    const runs = [...this.slots.values(), ...[...this.oneOffs.values()].map((r) => r.slot)];
    for (const slot of runs) {
      if (slot.done || !slot.tournamentId || this.tournaments.get(slot.tournamentId)?.status !== 'registering') continue;
      this.tournaments.cancel(slot.tournamentId, CANCEL_CHANGED);
      console.log(`tournament schedule: ${slot.tournamentId} called off (${CANCEL_CHANGED})`);
    }
  }

  stop() {
    this.stopped = true;
    if (this.timer !== null) this.tournaments.clock.clearTimeout(this.timer);
    this.timer = null;
  }
}
