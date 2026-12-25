import { EventEmitter } from 'node:events';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DebouncedFile, FILE_WRITE_MIN_INTERVAL_MS } from './debounced-file.js';
import {
  RuleError,
  createGame,
  createRng,
  finalPlacements,
  genMapId,
  getMap,
  maxBlizzards,
  isMapId,
  nestSeed,
  nextFloat,
  planNest,
  planToNest,
  rankByStanding,
  shuffle as seededShuffle,
  startGame,
  DEFAULT_TERRITORIES_PER_SEAT,
  TERRITORIES_PER_SEAT_RANGE,
  startOnSpots,
  stallOf,
  type GameOptions,
  type NestNode,
  type NestPlan,
  type NestPlanOptions,
  type Rng,
} from '@risk/engine';
import type { GameRoom, Store } from './store.js';
import type { CommitInfo } from './archive.js';
import { freeZergName, type BotKind } from './bot.js';
import { RateLimitedError, RateLimiter } from './rate-limit.js';
import { ROSTER_AGENT } from './roster.js';

export interface TournamentClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const REAL_CLOCK: TournamentClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export type TournamentFormat = 'knockout' | 'nested';

export type TournamentStyle = 'classic' | '1v1' | 'survival' | 'mega';
export const TOURNAMENT_STYLES: readonly TournamentStyle[] = ['classic', '1v1', 'survival', 'mega'];
export const STYLE_LABELS: Record<TournamentStyle, string> = { classic: 'Classic groups', '1v1': '1v1s', survival: 'Zerg survival', mega: 'Mega tourney' };
export const MEGA_MAP = 'mega_earth';
export const MEGA_ROUND_MINUTES = 240;
export const MEGA_ICE = { iceStartMinutes: 5, iceEveryMinutes: 1 } as const;
export const MEGA_BOT_DELAY_MS = 0;

export function parseStyle(raw: unknown): TournamentStyle | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string' && (TOURNAMENT_STYLES as readonly string[]).includes(raw)) return raw as TournamentStyle;
  throw new RuleError(`style must be one of ${TOURNAMENT_STYLES.map((x) => `"${x}"`).join(', ')}`);
}

export function stylePlanOptions(style: TournamentStyle | undefined, minTable: number | undefined, maxFinal: number, players = 2): NestPlanOptions {
  if (style === '1v1') return { minTable: 2, maxTable: 2, minFinal: 2, maxFinal: 2, prefer: 2 };
  if (style === 'mega') return { minFinal: Math.max(2, players), maxFinal: Math.max(2, players) };
  return { maxFinal, ...(minTable !== undefined ? { firstMinTable: minTable } : {}) };
}

export type TournamentStatus = 'registering' | 'running' | 'finished';

export interface Entrant {
  id: string;
  name: string;
  isBot: boolean;
  token?: string;
  kind?: BotKind;
  agent?: string;
  playerKey?: string;
  rosterId?: string;
  joinedAt: number;
  checkedInAt?: number;
  missed?: { name: string; token: string };
  dropped?: { reason: string; at: number; standIn: string };
}

export interface TournamentMatch {
  gameId: string | null;
  entrants: string[];
  seats: Record<string, { playerId: string; token: string }>;
  winner: string | null;
  status: 'playing' | 'finished' | 'bye' | 'abandoned' | 'decided';
  table?: number;
  map?: string;
  node?: number;
  standing?: { order: string[]; rolls: Record<string, number[]> };
  order?: string[];
  kills?: Record<string, number>;
  stats?: Record<string, TableStats>;
  lapRound?: number;
}

export interface TableStats {
  lost: number;
  destroyed: number;
  conquests: number;
  peak: number;
  turns: number;
}

export interface TournamentRound {
  round: number;
  matches: TournamentMatch[];
  deadline?: number;
  lastLapAt?: number;
  endedAt?: number;
}

export interface NestedSettings {
  finalMap: string | null;
  territoriesPerSeat: number;
  roundMinutes: number;
  finishShare: number;
  botDelayMs?: number;
  blizzardShare?: number;
  fixedSeed?: number;
  style?: TournamentStyle;
  minTable?: number;
  seed?: number;
  plan?: NestPlan;
  boards?: string[][];
  portals?: string[][][];
  nodes?: NestNode[];
  nodeOf?: number[][];
}

export interface TournamentSnapshot {
  id: string;
  name: string;
  status: TournamentStatus;
  options: Partial<GameOptions>;
  groupSize: number;
  maxEntrants: number;
  fillBots: boolean;
  entrants: Entrant[];
  rounds: TournamentRound[];
  champion: string | null;
  hostToken?: string;
  createdAt: number;
  updatedAt: number;
  version: number;
  format?: TournamentFormat;
  nested?: NestedSettings;
  scheduled?: TournamentScheduleInfo;
  requested?: TournamentCounts;
  aborted?: { at: number };
}

export interface TournamentScheduleInfo {
  startsAt: number;
  cancelled?: string;
  checkinMinutes?: number;
  noShows?: number;
}

export const DEFAULT_CHECKIN_MINUTES = 10;

export interface TournamentLimits {
  maxActive: number;
  keepFinished: number;
  preregPerJoiner: number;
  preregPerDay: number;
}

export const DEFAULT_TOURNAMENT_LIMITS: TournamentLimits = { maxActive: 20, keepFinished: 100, preregPerJoiner: 4, preregPerDay: 500 };

export interface CreateTournamentSpec {
  name?: string;
  options?: Partial<GameOptions>;
  groupSize?: number;
  maxEntrants?: number;
  fillBots?: boolean;
  format?: TournamentFormat;
  finalMap?: string;
  territoriesPerSeat?: number;
  roundMinutes?: number;
  finishShare?: number;
  botDelayMs?: number;
  seed?: number;
  style?: TournamentStyle;
  minTable?: number;
  scheduled?: { startsAt: number; checkinMinutes?: number };
  zergs?: number;
  delove?: number;
  open?: number;
}

export interface TournamentCounts {
  zergs: number;
  delove: number;
  open: number;
}

export interface TournamentView {
  id: string;
  name: string;
  status: TournamentStatus;
  map: string;
  options: Partial<GameOptions>;
  groupSize: number;
  maxEntrants: number;
  fillBots: boolean;
  entrants: { id: string; name: string; isBot: boolean; status: 'registered' | 'playing' | 'waiting' | 'out' | 'champion' | 'dropped'; dropped?: { reason: string; standIn: string } }[];
  rounds: {
    round: number;
    deadline?: number;
    lastLapAt?: number;
    endedAt?: number;
    matches: {
      gameId: string | null;
      status: TournamentMatch['status'];
      players: { entrantId: string; name: string }[];
      winner: string | null;
      map?: string;
      node?: number;
      standing?: TournamentMatch['standing'];
    }[];
  }[];
  champion: { entrantId: string; name: string } | null;
  format: TournamentFormat;
  nested?: {
    finalMap: string | null;
    territoriesPerSeat: number;
    roundMinutes: number;
    finishShare: number;
    botDelayMs: number | null;
    blizzardShare: number | null;
    style: TournamentStyle;
    minTable: number | null;
    plan: number[][] | null;
    zergs: number;
    nodes: NestNode[] | null;
  };
  scheduled?: TournamentScheduleInfo & { checkedIn?: number };
  aborted?: { at: number };
  createdAt: number;
  updatedAt: number;
  version: number;
  you?: {
    entrantId: string;
    name: string;
    status: TournamentView['entrants'][number]['status'];
    match: { gameId: string; playerId: string; token: string; round: number } | null;
    checkedIn?: boolean;
  };
}

export interface TournamentTableRef {
  id: string;
  name: string;
  round: number;
  table: number;
  tables: number;
  final: boolean;
}

export function tableLabel(ref: Pick<TournamentTableRef, 'round' | 'table' | 'tables' | 'final'>): string {
  if (ref.final) return 'the final';
  return ref.tables > 1 ? `Round ${ref.round}, table ${ref.table}` : `Round ${ref.round}`;
}

export interface TournamentSummary {
  id: string;
  name: string;
  status: TournamentStatus;
  map: string;
  entrants: number;
  maxEntrants: number;
  round: number;
  champion: string | null;
  startsAt?: number;
  cancelled?: string;
  updatedAt: number;
}

const MAX_NAME = 24;
const DEFAULT_MAX_ENTRANTS = 64;
const DEFAULT_MAX_NESTED_ENTRANTS = 128;
export const NESTED_TURN_TIMER_SECONDS = 90;
export const NESTED_ROUND_MINUTES = 15;
export const NESTED_DEFAULT_OPTIONS: Partial<GameOptions> = { autoSetup: true, capitals: true, stallFogLift: 3, stallStorm: 5, stallEnd: 5 };
export const MEGA_TURN_TIMER_SECONDS = 90;

function styleDefaults(style: TournamentStyle | undefined, options: Partial<GameOptions>) {
  if (style !== 'mega') return;
  if (options.closingIce === undefined) options.closingIce = true;
  if (options.closingIce) {
    options.iceStartMinutes ??= MEGA_ICE.iceStartMinutes;
    options.iceEveryMinutes ??= MEGA_ICE.iceEveryMinutes;
  }
  if (options.cardValues === undefined) options.cardValues = 'fixed';
  if (options.turnTimer === undefined) {
    options.turnTimer = 'turn';
    if (options.turnTimerSeconds === undefined) options.turnTimerSeconds = MEGA_TURN_TIMER_SECONDS;
  }
}

export const NESTED_BLIZZARD_SHARE = 0.1;

export function blizzardsFor(mapId: string, share: number): number {
  const map = getMap(mapId as GameOptions['map']);
  return Math.min(maxBlizzards(map), Math.max(1, Math.round(share * map.territoryIds.length)));
}
const MAX_ENTRANTS = 256;
const NESTED_TABLE = { min: 3, max: 6 };
const NESTED_FINAL = { min: 6, max: 10 };

function newId(bytes: number): string {
  return randomBytes(bytes).toString('base64url');
}

function code(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = 'T';
  for (let i = 0; i < 5; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

function shuffle<T>(list: T[]): T[] {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function nextBotName(names: readonly string[]): string {
  const taken = new Set(names.map((n) => n.toLowerCase()));
  for (let n = 1; ; n++) if (!taken.has(`bot ${n}`)) return `Bot ${n}`;
}

export function tableSizes(n: number, size: number): number[] {
  if (n <= 0) return [];
  const tables = Math.ceil(n / size);
  const base = Math.floor(n / tables);
  const extra = n % tables;
  return Array.from({ length: tables }, (_, i) => base + (i < extra ? 1 : 0));
}

export class TournamentManager extends EventEmitter {
  tournaments = new Map<string, TournamentSnapshot>();
  onFinished: ((t: TournamentSnapshot) => void) | null = null;
  beforeStart: ((t: TournamentSnapshot) => void) | null = null;
  onSeatDropped: ((d: { tournamentId: string; gameId: string; playerId: string; name: string; fog: boolean }) => void) | null = null;
  delovePool: (() => { online: boolean; free: number; freeSearch: number }) | null = null;

  limits: TournamentLimits;

  private roundTimers = new Map<string, unknown>();
  private joiners = new Map<string, string>();
  private preregDaily: RateLimiter | null = null;

  constructor(
    private store: Store,
    file: string | null,
    limits: Partial<TournamentLimits> = {},
    readonly clock: TournamentClock = REAL_CLOCK,
  ) {
    super();
    this.out = new DebouncedFile(file, FILE_WRITE_MIN_INTERVAL_MS, undefined, 'tournaments');
    this.limits = { ...DEFAULT_TOURNAMENT_LIMITS, ...limits };
    if (this.limits.preregPerDay > 0) this.preregDaily = new RateLimiter(this.limits.preregPerDay, 24 * 60 * 60_000, () => this.clock.now());
    this.setMaxListeners(500);
    if (file && existsSync(file)) {
      try {
        const data = JSON.parse(readFileSync(file, 'utf8')) as TournamentSnapshot[];
        for (const t of data) this.tournaments.set(t.id, t);
        console.log(`Loaded ${this.tournaments.size} tournament(s) from ${file}`);
      } catch (err) {
        console.error('Failed to load saved tournaments:', err);
      }
    }
    for (const t of this.tournaments.values()) {
      if (t.status !== 'running') continue;
      for (const m of this.currentRound(t)?.matches ?? []) {
        if (m.status !== 'playing' || !m.gameId) continue;
        const room = this.store.get(m.gameId);
        if (room && !room.closed && room.decidedAt === null) this.watch(t, m, room);
        else m.status = 'abandoned';
      }
      this.advance(t);
      if (t.format === 'nested' && t.status === 'running') {
        const round = this.currentRound(t);
        if (round && !round.endedAt && round.deadline !== undefined && this.clock.now() >= round.deadline) {
          this.lastLap(t);
          this.changed(t);
        } else this.armRound(t);
      }
    }
    this.prune();
  }

  create(spec: CreateTournamentSpec): TournamentSnapshot {
    const counts = tournamentCounts(spec);
    if (!counts) return this.createUnfilled(spec);
    const total = counts.zergs + counts.delove + counts.open;
    if (spec.maxEntrants !== undefined && spec.maxEntrants < total) throw new RuleError(`maxEntrants (${spec.maxEntrants}) is less than the seats asked for (${total})`);
    const t = this.createUnfilled({ ...spec, maxEntrants: spec.maxEntrants ?? total });
    t.requested = counts;
    if (counts.zergs) this.addBots(t.id, 'zerg', counts.zergs);
    else this.changed(t);
    return t;
  }

  private createUnfilled(spec: CreateTournamentSpec): TournamentSnapshot {
    const { maxActive } = this.limits;
    if (maxActive > 0 && [...this.tournaments.values()].filter((x) => x.status !== 'finished').length >= maxActive)
      throw new RuleError(`Too many tournaments are open right now (${maxActive}); try again when one has finished`);
    if (spec.format === 'nested') return this.createNested(spec);
    if (spec.format !== undefined && spec.format !== 'knockout') throw new RuleError('format must be "knockout" or "nested"');
    if (spec.seed !== undefined) throw new RuleError('seed applies to nested tournaments only');
    const options: Partial<GameOptions> = { map: 'skirmish', ...(spec.options ?? {}) };
    delete options.maxPlayers;
    const map = getMap(options.map);
    const groupSize = spec.groupSize ?? Math.min(4, map.maxPlayers);
    if (!Number.isInteger(groupSize) || groupSize < 2 || groupSize > map.maxPlayers)
      throw new RuleError(`groupSize must be a whole number from 2 to ${map.maxPlayers} on this map`);
    const maxEntrants = spec.maxEntrants ?? DEFAULT_MAX_ENTRANTS;
    if (!Number.isInteger(maxEntrants) || maxEntrants < 2 || maxEntrants > MAX_ENTRANTS) throw new RuleError(`maxEntrants must be a whole number from 2 to ${MAX_ENTRANTS}`);
    for (let seats = 2; seats <= groupSize; seats++) createGame('CHECK', { ...options, maxPlayers: seats });
    let id = code();
    while (this.tournaments.has(id)) id = code();
    const now = Date.now();
    const t: TournamentSnapshot = {
      id,
      name: String(spec.name ?? '').trim().slice(0, 60) || 'Tournament',
      status: 'registering',
      options,
      groupSize,
      maxEntrants,
      fillBots: spec.fillBots ?? true,
      entrants: [],
      rounds: [],
      champion: null,
      hostToken: newId(24),
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    this.tournaments.set(id, t);
    this.changed(t);
    return t;
  }

  previewLimiter = new RateLimiter(PREVIEW_PER_MINUTE, 60_000);

  preview(spec: CreateTournamentSpec, client: string | null = null): TournamentPreview {
    if (client !== null && !this.previewLimiter.take(client)) throw new RateLimitedError(`Too many previews: at most ${PREVIEW_PER_MINUTE} a minute`);
    if (spec.format !== undefined && spec.format !== 'nested') throw new RuleError('The preview is for nested tournaments (format "nested")');
    const counts = tournamentCounts(spec);
    if (!counts) throw new RuleError('A tournament needs at least 2 seats: count Zergs, Delove seats and open spots');
    const total = counts.zergs + counts.delove + counts.open;
    this.createNested({ ...spec, format: 'nested', maxEntrants: spec.maxEntrants ?? Math.max(2, total) }, true);
    const tps = spec.territoriesPerSeat ?? DEFAULT_TERRITORIES_PER_SEAT;
    const roundMinutes = spec.roundMinutes ?? (spec.style === 'mega' ? MEGA_ROUND_MINUTES : NESTED_ROUND_MINUTES);
    const botDelayMs = spec.botDelayMs ?? (spec.style === 'mega' ? MEGA_BOT_DELAY_MS : 300);
    const finalMax = spec.finalMap ? this.maxFinal(spec.finalMap) : NESTED_FINAL.max;
    const plan = planNest(total, stylePlanOptions(spec.style, spec.minTable, finalMax, total));
    const entrants = [
      ...Array.from({ length: counts.open }, (_, i) => ({ id: `p${i}`, isBot: false })),
      ...Array.from({ length: counts.delove }, (_, i) => ({ id: `d${i}`, isBot: false })),
      ...Array.from({ length: counts.zergs + plan.zergs }, (_, i) => ({ id: `z${i}`, isBot: true, kind: 'zerg' as const })),
    ];
    const seated = seatNestedRound(plan.rounds[0], entrants, createRng(1), new Set(entrants.filter((e) => e.id.startsWith('d')).map((e) => e.id)));
    const firstRound = seated.map((ids, j) => ({ seats: plan.rounds[0][j].seats, people: ids.filter((id) => id.startsWith('p') || id.startsWith('d')).length, zergs: ids.filter((id) => id.startsWith('z')).length }));
    const roundsLow = plan.rounds.map((r) => {
      const biggest = Math.max(...r.map((x) => x.seats));
      return Math.min(roundMinutes, Math.max(1, Math.ceil((biggest * PREVIEW_BOT_MOVES_PER_SEAT * Math.max(botDelayMs, PREVIEW_MOVE_FLOOR_MS)) / 60_000)));
    });
    const options: Partial<GameOptions> = { ...NESTED_DEFAULT_OPTIONS, ...(spec.options ?? {}) };
    styleDefaults(spec.style, options);
    const timer = options.turnTimer === undefined ? { mode: 'move', seconds: NESTED_TURN_TIMER_SECONDS } : options.turnTimer === 'off' ? null : { mode: options.turnTimer, seconds: options.turnTimerSeconds ?? 15 };
    const warnings: string[] = [];
    const pool = this.delovePool?.() ?? null;
    if (counts.delove) {
      if (!pool) warnings.push(`The ${counts.delove} Delove seats are stored with the tournament; no Delove seat pool is set up here, so an operator joins them (npm run delove-seat) or Zergs take them at the start.`);
      else if (!pool.online) warnings.push(`Delove seat pool offline: the ${counts.delove} Delove seats go to Zergs at the start unless it comes back before then.`);
      else warnings.push(`Delove: ${pool.free} seats available now${pool.free < counts.delove ? `, fewer than the ${counts.delove} asked for (the rest go to Zergs at the start)` : ''}.`);
    }
    if (plan.zergs) warnings.push(`The plan adds ${plan.zergs} Zergs so the numbers fit a bracket.`);
    const allBots = firstRound.filter((t) => t.people === 0).length;
    if (allBots) warnings.push(`${allBots} round-1 tables would be server bots only (fewer people than tables).`);
    if (counts.open) warnings.push('The breakdown assumes every open spot is taken; the plan is made again from the real entrants at the start.');
    return {
      counts,
      seats: total,
      plannerZergs: plan.zergs,
      rounds: plan.rounds.length,
      tablesPerRound: plan.rounds.map((r) => r.length),
      seatsPerRound: plan.rounds.map((r) => r.map((x) => x.seats)),
      finalists: plan.finalSeats,
      finalBoard: spec.finalMap
        ? { map: spec.finalMap, name: getMap(spec.finalMap).name, generated: false, territories: getMap(spec.finalMap).territoryIds.length }
        : { map: null, name: 'a generated board', generated: true, territories: plan.finalSeats * tps },
      firstRound,
      timer,
      minutes: { low: roundsLow.reduce((a, b) => a + b, 0), high: plan.rounds.length * roundMinutes, perRound: roundMinutes },
      delovePool: pool,
      warnings,
    };
  }

  checkNested(spec: CreateTournamentSpec): void {
    this.createNested(spec, true);
  }

  private createNested(spec: CreateTournamentSpec, dryRun: true): null;
  private createNested(spec: CreateTournamentSpec, dryRun?: false): TournamentSnapshot;
  private createNested(spec: CreateTournamentSpec, dryRun = false): TournamentSnapshot | null {
    const options: Partial<GameOptions> = { ...NESTED_DEFAULT_OPTIONS, ...(spec.options ?? {}) };
    delete options.maxPlayers;
    delete options.map;
    styleDefaults(spec.style, options);
    if (spec.style === '1v1') {
      options.capitals = false;
      delete options.chooseCapitals;
    }
    const tps = spec.territoriesPerSeat ?? DEFAULT_TERRITORIES_PER_SEAT;
    if (!Number.isInteger(tps) || tps < TERRITORIES_PER_SEAT_RANGE.min || tps > TERRITORIES_PER_SEAT_RANGE.max)
      throw new RuleError(`territoriesPerSeat must be a whole number from ${TERRITORIES_PER_SEAT_RANGE.min} to ${TERRITORIES_PER_SEAT_RANGE.max}`);
    const roundMinutes = spec.roundMinutes ?? (spec.style === 'mega' ? MEGA_ROUND_MINUTES : NESTED_ROUND_MINUTES);
    if (!Number.isInteger(roundMinutes) || roundMinutes < 1 || roundMinutes > 240) throw new RuleError('roundMinutes must be a whole number from 1 to 240');
    const finishShare = spec.finishShare ?? 0.51;
    if (typeof finishShare !== 'number' || !(finishShare >= 0.1 && finishShare <= 1)) throw new RuleError('finishShare must be a number from 0.1 to 1');
    const botDelayMs = spec.botDelayMs ?? (spec.style === 'mega' ? MEGA_BOT_DELAY_MS : 300);
    if (!Number.isInteger(botDelayMs) || botDelayMs < 0 || botDelayMs > 2000) throw new RuleError('botDelayMs must be a whole number from 0 to 2000');
    if (options.turnTimer === undefined) {
      options.turnTimer = 'move';
      if (options.turnTimerSeconds === undefined) options.turnTimerSeconds = NESTED_TURN_TIMER_SECONDS;
    }
    if (spec.seed !== undefined && (!Number.isInteger(spec.seed) || spec.seed < 0 || spec.seed > 0xffffffff)) throw new RuleError('seed must be a whole number from 0 to 4294967295');
    const maxEntrants = spec.maxEntrants ?? (spec.style === 'mega' ? getMap(MEGA_MAP).maxPlayers : DEFAULT_MAX_NESTED_ENTRANTS);
    if (!Number.isInteger(maxEntrants) || maxEntrants < 2 || maxEntrants > MAX_ENTRANTS) throw new RuleError(`maxEntrants must be a whole number from 2 to ${MAX_ENTRANTS}`);
    const style = spec.style ?? 'classic';
    if (!TOURNAMENT_STYLES.includes(style)) throw new RuleError(`style must be one of ${TOURNAMENT_STYLES.join(', ')}`);
    if (spec.minTable !== undefined) {
      if (style === '1v1') throw new RuleError('minTable is for classic and survival tournaments (1v1 tables always seat 2)');
      if (!Number.isInteger(spec.minTable) || spec.minTable < NESTED_TABLE.min || spec.minTable > NESTED_TABLE.max) throw new RuleError(`minTable must be a whole number from ${NESTED_TABLE.min} to ${NESTED_TABLE.max}`);
    }
    if (style === '1v1' && spec.finalMap !== undefined) throw new RuleError('A 1v1 final is a two-seat generated board: leave finalMap out');
    if (style === 'mega') {
      if (spec.minTable !== undefined) throw new RuleError('minTable is for classic and survival tournaments (a mega tournament is one table)');
      if (spec.finalMap !== undefined && spec.finalMap !== MEGA_MAP) throw new RuleError(`A mega tournament plays on ${MEGA_MAP}: leave finalMap out`);
      const seats = getMap(MEGA_MAP).maxPlayers;
      if (maxEntrants > seats) throw new RuleError(`A mega tournament seats at most ${seats} (maxEntrants)`);
      for (const n of [2, maxEntrants]) createGame('CHECK', { ...options, map: MEGA_MAP as GameOptions['map'], maxPlayers: n });
    }
    let finalMap: string | null = style === 'mega' ? MEGA_MAP : null;
    if (spec.finalMap !== undefined && style !== 'mega') {
      if (!isMapId(spec.finalMap)) throw new RuleError(`Unknown map "${spec.finalMap}"`);
      finalMap = spec.finalMap;
      if (this.maxFinal(finalMap) < NESTED_FINAL.min) throw new RuleError(`The final needs a board seating ${NESTED_FINAL.min}+ players with a region per seat`);
    }
    for (let seats = 2; seats <= NESTED_FINAL.max; seats++) createGame('CHECK', { ...options, map: genMapId({ seed: 1, seats, territoriesPerSeat: tps }), maxPlayers: seats });
    if (finalMap) for (let seats = NESTED_FINAL.min; seats <= this.maxFinal(finalMap); seats++) createGame('CHECK', { ...options, map: finalMap as GameOptions['map'], maxPlayers: seats });
    const blizzardShare = options.blizzards === undefined ? NESTED_BLIZZARD_SHARE : undefined;
    if (dryRun) return null;
    let id = code();
    while (this.tournaments.has(id)) id = code();
    const now = Date.now();
    const t: TournamentSnapshot = {
      id,
      name: String(spec.name ?? '').trim().slice(0, 60) || 'Tournament',
      status: 'registering',
      options,
      groupSize: NESTED_TABLE.max,
      maxEntrants,
      fillBots: true,
      entrants: [],
      rounds: [],
      champion: null,
      hostToken: newId(24),
      createdAt: now,
      updatedAt: now,
      version: 1,
      format: 'nested',
      nested: {
        finalMap,
        territoriesPerSeat: tps,
        roundMinutes,
        finishShare,
        botDelayMs,
        ...(blizzardShare !== undefined ? { blizzardShare } : {}),
        ...(spec.seed !== undefined ? { fixedSeed: spec.seed } : {}),
        ...(style !== 'classic' ? { style } : {}),
        ...(spec.minTable !== undefined ? { minTable: spec.minTable } : {}),
      },
      ...(spec.scheduled ? { scheduled: { startsAt: spec.scheduled.startsAt, ...(spec.scheduled.checkinMinutes !== undefined ? { checkinMinutes: spec.scheduled.checkinMinutes } : {}) } } : {}),
    };
    this.tournaments.set(id, t);
    this.changed(t);
    return t;
  }

  private maxFinal(map: string): number {
    const m = getMap(map);
    return Math.min(NESTED_FINAL.max, m.maxPlayers, m.continents.length);
  }

  start(id: string): TournamentSnapshot {
    const t = this.require(id);
    if (t.status !== 'registering') throw new RuleError('This tournament has already started');
    this.beforeStart?.(t);
    if (!t.entrants.length) throw new RuleError('Nobody has joined yet');
    if (t.format === 'nested') return this.startNested(t);
    if (t.fillBots) {
      const target = Math.max(2, Math.ceil(t.entrants.length / t.groupSize) * t.groupSize);
      while (t.entrants.length < target) t.entrants.push({ id: `e_${newId(6)}`, name: nextBotName(t.entrants.map((e) => e.name)), isBot: true, joinedAt: Date.now() });
    }
    if (t.entrants.length < 2) throw new RuleError('A tournament needs at least 2 entrants (or turn fillBots on)');
    t.status = 'running';
    this.buildRound(t, t.entrants.map((e) => e.id));
    this.changed(t);
    return t;
  }

  forfeit(id: string, entrantId: string): TournamentSnapshot {
    const t = this.require(id);
    const m = this.currentRound(t)?.matches.find((x) => x.status === 'playing' && x.entrants.includes(entrantId));
    if (!m?.gameId) throw new RuleError('That entrant is not playing a table right now');
    const room = this.store.get(m.gameId);
    if (!room) throw new RuleError('That table no longer exists');
    room.act(m.seats[entrantId].playerId, { type: 'surrender' });
    return t;
  }

  cancel(id: string, reason: string): TournamentSnapshot {
    const t = this.require(id);
    if (t.status !== 'registering') throw new RuleError('This tournament has already started');
    t.status = 'finished';
    t.scheduled = { startsAt: t.scheduled?.startsAt ?? this.clock.now(), cancelled: reason };
    this.changed(t);
    return t;
  }

  abort(id: string): TournamentSnapshot {
    const t = this.require(id);
    if (t.status === 'finished') return t;
    const now = this.clock.now();
    t.status = 'finished';
    t.champion = null;
    t.aborted = { at: now };
    this.clearRoundTimer(t.id);
    const round = this.currentRound(t);
    for (const m of round?.matches ?? []) {
      if (m.status !== 'playing') continue;
      m.status = 'abandoned';
      const room = m.gameId ? this.store.get(m.gameId) : undefined;
      if (!room || room.closed) continue;
      const rng = createRng(room.state.rngState);
      const standing = rankByStanding(room.state, () => nextFloat(rng), room.eliminationOrder);
      const byPlayer = new Map(Object.entries(m.seats).map(([eid, s]) => [s.playerId, eid]));
      const order = standing.order.map((pid) => byPlayer.get(pid)).filter((eid): eid is string => !!eid);
      m.standing = { order, rolls: Object.fromEntries(Object.entries(standing.rolls).filter(([pid]) => byPlayer.has(pid)).map(([pid, r]) => [byPlayer.get(pid)!, r])) };
      this.scoreTable(m, room);
      m.order = order;
      this.store.delete(room.id, 'admin', { standing: standing.order, rolls: standing.rolls });
    }
    if (round && round.endedAt === undefined) round.endedAt = now;
    this.changed(t);
    return t;
  }

  removeEntrant(id: string, entrantId: string): void {
    const t = this.require(id);
    if (t.status !== 'registering') throw new RuleError('Registration is closed: this tournament has started');
    const before = t.entrants.length;
    t.entrants = t.entrants.filter((e) => e.id !== entrantId);
    if (t.entrants.length === before) return;
    this.joiners.delete(entrantId);
    this.changed(t);
  }

  delete(id: string): boolean {
    const t = this.tournaments.get(id.toUpperCase());
    if (!t) return false;
    if (t.status !== 'finished') this.abort(t.id);
    this.tournaments.delete(t.id);
    this.clearRoundTimer(t.id);
    for (const m of this.currentRound(t)?.matches ?? []) if (m.status === 'playing' && m.gameId) this.store.delete(m.gameId, 'admin');
    this.emit('change', t.id);
    this.store.requestSave();
    return true;
  }

  isHost(id: string, token: string | undefined): boolean {
    const t = this.get(String(id));
    if (!t?.hostToken || !token) return false;
    const a = Buffer.from(token);
    const b = Buffer.from(t.hostToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  addBots(id: string, kind: BotKind, count: number): { entrantId: string; name: string }[] {
    const t = this.require(id);
    if (t.status !== 'registering') throw new RuleError('Registration is closed: this tournament has started');
    if (!Number.isInteger(count) || count < 1) throw new RuleError('count must be a whole number of at least 1');
    if (t.entrants.length + count > t.maxEntrants) throw new RuleError(`That would pass the tournament's ${t.maxEntrants} entrants`);
    const added: { entrantId: string; name: string }[] = [];
    for (let i = 0; i < count; i++) {
      const names = t.entrants.map((e) => e.name);
      const name = kind === 'zerg' ? freeZergName(names) : nextBotName(names);
      const entrant: Entrant = { id: `e_${newId(6)}`, name, isBot: true, joinedAt: Date.now(), ...(kind === 'zerg' ? { kind } : {}) };
      t.entrants.push(entrant);
      added.push({ entrantId: entrant.id, name });
    }
    this.changed(t);
    return added;
  }

  join(id: string, rawName: unknown, agent?: string, player?: { id: string; name: string }, joiner?: string | null, rosterId?: string): { entrantId: string; token: string } {
    const t = this.require(id);
    if (t.status !== 'registering') throw new RuleError('Registration is closed: this tournament has started');
    const full = t.entrants.length >= t.maxEntrants;
    const freeSeat = full && joiner ? (this.roomFor?.(t) ?? null) : null;
    if (full && !freeSeat) throw new RuleError('This tournament is full');
    const cap = this.limits.preregPerJoiner;
    if (t.scheduled && joiner && cap > 0 && this.openRegistrations(joiner) >= cap)
      throw new RuleError(`You already hold ${cap} open registrations for scheduled tournaments; join more once one has started`);
    const name = (player ? player.name : String(rawName ?? '')).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
    if (!name) throw new RuleError('A name is required');
    if (player && t.entrants.some((e) => e.playerKey === player.id)) throw new RuleError('This player has already joined this tournament');
    if (rosterId && t.entrants.some((e) => e.rosterId === rosterId)) throw new RuleError('This roster name has already joined this tournament');
    if (t.entrants.some((e) => e.name.toLowerCase() === name.toLowerCase())) throw new RuleError(`The name "${name}" is taken in this tournament`);
    if (t.scheduled && joiner && this.preregDaily && !this.preregDaily.take('site'))
      throw new RateLimitedError(`Too many tournament registrations on this site today (at most ${this.limits.preregPerDay} in 24 h); try again later`);
    const entrant: Entrant = { id: `e_${newId(6)}`, name, isBot: false, token: newId(24), joinedAt: Date.now(), ...(rosterId ? { agent: ROSTER_AGENT, rosterId } : agent ? { agent } : {}), ...(player ? { playerKey: player.id } : {}) };
    freeSeat?.();
    if (this.checkinOpen(t)) entrant.checkedInAt = this.clock.now();
    t.entrants.push(entrant);
    if (t.scheduled && joiner) this.joiners.set(entrant.id, joiner);
    this.changed(t);
    return { entrantId: entrant.id, token: entrant.token! };
  }

  private openRegistrations(joiner: string): number {
    let n = 0;
    for (const t of this.tournaments.values()) {
      if (t.status !== 'registering' || !t.scheduled) continue;
      for (const e of t.entrants) if (this.joiners.get(e.id) === joiner) n++;
    }
    return n;
  }

  checkinOpen(t: TournamentSnapshot): boolean {
    const s = t.scheduled;
    if (!s || s.cancelled || t.status !== 'registering') return false;
    return this.clock.now() >= s.startsAt - (s.checkinMinutes ?? DEFAULT_CHECKIN_MINUTES) * 60_000;
  }

  checkIn(id: string, token: string | undefined): void {
    const t = this.get(String(id));
    if (!t || !token || !this.checkinOpen(t)) return;
    const me = t.entrants.find((e) => e.token === token);
    if (!me || me.checkedInAt) return;
    me.checkedInAt = this.clock.now();
    this.changed(t);
  }

  startScheduled(id: string): TournamentSnapshot {
    const t = this.require(id);
    if (t.status !== 'registering') throw new RuleError('This tournament has already started');
    let noShows = 0;
    for (const e of t.entrants) {
      if (e.isBot || e.checkedInAt) continue;
      const missed = { name: e.name, token: e.token ?? '' };
      e.name = freeZergName(t.entrants.map((x) => x.name));
      e.isBot = true;
      e.kind = 'zerg';
      e.missed = missed;
      delete e.token;
      delete e.agent;
      delete e.playerKey;
      delete e.rosterId;
      noShows++;
    }
    if (t.scheduled) t.scheduled.noShows = noShows;
    return this.start(t.id);
  }

  tableOf(tournamentId: string, gameId: string): TournamentTableRef | null {
    const t = this.get(tournamentId);
    if (!t) return null;
    for (const r of t.rounds) {
      const i = r.matches.findIndex((m) => m.gameId === gameId);
      if (i < 0) continue;
      const planned = t.nested?.plan?.rounds.length;
      const final = planned ? r.round === planned : r.matches.length === 1 && r.round > 1;
      return { id: t.id, name: t.name, round: r.round, table: i + 1, tables: r.matches.length, final };
    }
    return null;
  }

  houseAiEntrants: ((tournamentId: string) => ReadonlySet<string>) | null = null;
  roomFor: ((t: TournamentSnapshot) => (() => void) | null) | null = null;

  private houseAiIds(t: TournamentSnapshot): Set<string> {
    const bound = this.houseAiEntrants?.(t.id) ?? new Set<string>();
    return new Set(t.entrants.filter((e) => isHouseAi(e, bound)).map((e) => e.id));
  }

  hostEntrants(id: string, deloveIds: ReadonlySet<string> = new Set()): HostEntrants {
    const t = this.require(id);
    const kindOf = (e: Entrant): HostEntrantKind => {
      if (e.isBot) return e.kind === 'zerg' ? 'zerg' : 'bot';
      if (e.rosterId) return 'agent';
      if (deloveIds.has(e.id) || /^delove(@|$)/i.test(e.agent ?? '')) return 'delove';
      return e.agent ? 'agent' : 'human';
    };
    const entrants = t.entrants
      .map((e) => ({ id: e.id, name: e.name, kind: kindOf(e), ...(e.agent ? { agent: e.agent } : {}), joinedAt: e.joinedAt }))
      .sort((a, b) => b.joinedAt - a.joinedAt);
    const count = (k: HostEntrantKind) => entrants.filter((e) => e.kind === k).length;
    return {
      status: t.status,
      maxEntrants: t.maxEntrants,
      version: t.version,
      counts: { zergs: count('zerg'), delove: count('delove'), agents: count('agent'), humans: count('human'), bots: count('bot'), open: Math.max(0, t.maxEntrants - t.entrants.length) },
      entrants,
    };
  }

  get(id: string): TournamentSnapshot | undefined {
    return this.tournaments.get(id.toUpperCase());
  }

  list(): TournamentSummary[] {
    return [...this.tournaments.values()]
      .map((t) => ({
        id: t.id,
        name: t.name,
        status: t.status,
        map: t.format === 'nested' ? 'nested' : String(t.options.map),
        entrants: t.entrants.length,
        maxEntrants: t.maxEntrants,
        round: t.rounds.length,
        champion: t.champion ? (this.entrant(t, t.champion)?.name ?? null) : null,
        ...(t.scheduled ? { startsAt: t.scheduled.startsAt, ...(t.scheduled.cancelled ? { cancelled: t.scheduled.cancelled } : {}) } : {}),
        updatedAt: t.updatedAt,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  view(id: string, token?: string): TournamentView {
    const t = this.require(id);
    const status = (e: Entrant) => this.entrantStatus(t, e.id);
    const name = (eid: string) => this.entrant(t, eid)?.name ?? '?';
    const view: TournamentView = {
      id: t.id,
      name: t.name,
      status: t.status,
      map: t.format === 'nested' ? 'nested' : String(t.options.map),
      options: t.options,
      groupSize: t.groupSize,
      maxEntrants: t.maxEntrants,
      fillBots: t.fillBots,
      entrants: t.entrants.map((e) => ({ id: e.id, name: e.name, isBot: e.isBot, status: status(e), ...(e.dropped ? { dropped: { reason: e.dropped.reason, standIn: e.dropped.standIn } } : {}) })),
      rounds: t.rounds.map((r) => ({
        round: r.round,
        ...(r.deadline !== undefined ? { deadline: r.deadline } : {}),
        ...(r.lastLapAt !== undefined ? { lastLapAt: r.lastLapAt } : {}),
        ...(r.endedAt !== undefined ? { endedAt: r.endedAt } : {}),
        matches: r.matches.map((m) => ({
          gameId: m.gameId,
          status: m.status,
          players: m.entrants.map((eid) => ({ entrantId: eid, name: name(eid) })),
          winner: m.winner,
          ...(m.map ? { map: m.map } : {}),
          ...(m.node !== undefined ? { node: m.node } : {}),
          ...(m.standing ? { standing: m.standing } : {}),
        })),
      })),
      champion: t.champion ? { entrantId: t.champion, name: name(t.champion) } : null,
      format: t.format ?? 'knockout',
      ...(t.nested
        ? {
            nested: {
              finalMap: t.nested.finalMap,
              territoriesPerSeat: t.nested.territoriesPerSeat,
              roundMinutes: t.nested.roundMinutes,
              finishShare: t.nested.finishShare,
              botDelayMs: t.nested.botDelayMs ?? null,
              blizzardShare: t.nested.blizzardShare ?? null,
              style: t.nested.style ?? 'classic',
              minTable: t.nested.minTable ?? null,
              plan: t.nested.plan ? t.nested.plan.rounds.map((r) => r.map((x) => x.seats)) : null,
              zergs: t.nested.plan?.zergs ?? 0,
              nodes: t.nested.nodes ?? null,
            },
          }
        : {}),
      ...(t.scheduled
        ? {
            scheduled: {
              ...t.scheduled,
              checkinMinutes: t.scheduled.checkinMinutes ?? DEFAULT_CHECKIN_MINUTES,
              ...(this.checkinOpen(t) ? { checkedIn: t.entrants.filter((e) => !e.isBot && e.checkedInAt).length } : {}),
            },
          }
        : {}),
      ...(t.requested ? { requested: { ...t.requested } } : {}),
      ...(t.aborted ? { aborted: { ...t.aborted } } : {}),
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      version: t.version,
    };
    const me = token ? t.entrants.find((e) => e.token === token) : undefined;
    if (token && !me) {
      const missed = t.entrants.find((e) => e.missed?.token === token);
      if (missed) throw new RuleError(`${missed.missed!.name} missed check-in for this tournament: the seat went to a Zerg (${missed.name})`);
      throw new RuleError('Unknown entrant token for this tournament');
    }
    if (me) {
      const round = this.currentRound(t);
      const m = round?.matches.find((x) => x.status === 'playing' && x.entrants.includes(me.id));
      view.you = {
        entrantId: me.id,
        name: me.name,
        status: status(me),
        match: m?.gameId ? { gameId: m.gameId, ...m.seats[me.id], round: round!.round } : null,
        ...(t.scheduled ? { checkedIn: !!me.checkedInAt } : {}),
      };
    }
    return view;
  }

  waitFor(id: string, since: number | undefined, timeoutMs: number): Promise<'change' | 'timeout'> {
    const t = this.require(id);
    if (since === undefined || t.version > since) return Promise.resolve('change');
    return new Promise((resolve) => {
      const onChange = (changed: string) => {
        if (changed !== t.id) return;
        cleanup();
        resolve('change');
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve('timeout');
      }, timeoutMs);
      const release = () => {
        cleanup();
        resolve('timeout');
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.off('change', onChange);
        this.off('release', release);
      };
      this.on('change', onChange);
      this.on('release', release);
    });
  }

  releaseWaiters() {
    this.emit('release');
  }

  isManagedTable(room: GameRoom): boolean {
    if (!room.tournamentId) return false;
    const t = this.tournaments.get(room.tournamentId);
    return !!t && (this.currentRound(t)?.matches.some((m) => m.gameId === room.id && m.status === 'playing') ?? false);
  }

  private out: DebouncedFile;

  save() {
    this.out.flush(() => this.serialize());
  }

  requestSave() {
    this.out.request(() => this.serialize());
  }

  private serialize(): string {
    return JSON.stringify([...this.tournaments.values()]);
  }

  private require(id: string): TournamentSnapshot {
    const t = this.get(String(id));
    if (!t) throw new RuleError('Tournament not found');
    return t;
  }

  private entrant(t: TournamentSnapshot, id: string) {
    return t.entrants.find((e) => e.id === id);
  }

  private currentRound(t: TournamentSnapshot): TournamentRound | undefined {
    return t.rounds.at(-1);
  }

  private survivalWinner(t: TournamentSnapshot, m: TournamentMatch) {
    if (t.nested?.style !== 'survival' || !m.order || (m.status !== 'finished' && m.status !== 'decided')) return;
    const zerg = (eid: string) => this.entrant(t, eid)?.kind === 'zerg';
    m.order = [...m.order.filter((eid) => !zerg(eid)), ...m.order.filter(zerg)];
    const survivor = this.firstNotDropped(t, m.order.filter((eid) => !zerg(eid)));
    if (survivor) m.winner = survivor;
  }

  private firstNotDropped(t: TournamentSnapshot, order: readonly string[]): string | null {
    return order.find((eid) => !this.entrant(t, eid)?.dropped) ?? null;
  }

  private entrantStatus(t: TournamentSnapshot, id: string): TournamentView['entrants'][number]['status'] {
    if (t.status === 'registering') return 'registered';
    if (t.champion === id) return 'champion';
    if (this.entrant(t, id)?.dropped) return 'dropped';
    const m = this.currentRound(t)?.matches.find((x) => x.entrants.includes(id));
    if (!m) return 'out';
    if (m.status === 'playing') return 'playing';
    return m.winner === id ? (t.status === 'finished' ? 'champion' : 'waiting') : 'out';
  }

  private changed(t: TournamentSnapshot) {
    t.version++;
    t.updatedAt = Date.now();
    this.emit('change', t.id);
    if (t.status === 'finished') this.prune();
    this.store.requestSave();
  }

  private prune() {
    const finished = [...this.tournaments.values()].reverse().filter((t) => t.status === 'finished').sort((a, b) => b.updatedAt - a.updatedAt);
    for (const t of finished.slice(Math.max(1, this.limits.keepFinished))) {
      this.tournaments.delete(t.id);
      this.emit('change', t.id);
    }
  }

  private buildRound(t: TournamentSnapshot, ids: string[]) {
    const round = t.rounds.length + 1;
    const order = shuffle(ids);
    const matches: TournamentMatch[] = [];
    let at = 0;
    for (const [i, size] of tableSizes(order.length, t.groupSize).entries()) {
      const entrants = order.slice(at, at + size);
      at += size;
      if (entrants.length === 1) {
        matches.push({ gameId: null, entrants, seats: {}, winner: entrants[0], status: 'bye' });
        continue;
      }
      const players = entrants.map((eid) => this.entrant(t, eid)!);
      const tables = tableSizes(order.length, t.groupSize).length;
      const label = tables === 1 ? (round === 1 ? 'Table 1' : 'Final') : `Table ${i + 1}`;
      const { room, seats } = this.store.createTable(`${t.name} · R${round} ${label}`.slice(0, 40), { ...t.options, maxPlayers: entrants.length }, players.map((p) => ({ name: p.name, isBot: p.isBot, ...(p.kind ? { kind: p.kind } : {}), agent: p.agent, ...(p.playerKey ? { playerKey: p.playerKey } : {}), ...(p.rosterId ? { rosterId: p.rosterId } : {}) })), t.id);
      const match: TournamentMatch = { gameId: room.id, entrants, seats: Object.fromEntries(entrants.map((eid, k) => [eid, seats[k]])), winner: null, status: 'playing' };
      matches.push(match);
    }
    t.rounds.push({ round, matches });
    for (const m of matches) if (m.status === 'playing') this.watch(t, m, this.store.get(m.gameId!)!);
  }

  private watch(t: TournamentSnapshot, m: TournamentMatch, room: GameRoom) {
    let roundsSeen = room.state.round;
    const onDrop = ({ playerId, reason, standIn }: { playerId: string; reason: string; standIn: string }) => {
      const e = this.entrant(t, Object.entries(m.seats).find(([, s]) => s.playerId === playerId)?.[0] ?? '');
      if (!e || e.dropped) return;
      e.dropped = { reason, at: this.clock.now(), standIn };
      if (this.tournaments.get(t.id) !== t) return;
      this.changed(t);
      this.onSeatDropped?.({ tournamentId: t.id, gameId: room.id, playerId, name: e.name, fog: !!room.state.options.fogOfWar });
    };
    room.on('seat_dropped', onDrop);
    const settle = () => {
      if (m.status !== 'playing') return;
      if (t.format === 'nested' && room.state.phase !== 'finished' && !room.closed) {
        if (room.state.round === roundsSeen) return;
        roundsSeen = room.state.round;
        if (this.tournaments.get(t.id) === t && this.checkRound(t)) this.changed(t);
        return;
      }
      if (room.state.phase === 'finished') {
        const winner = Object.entries(m.seats).find(([, s]) => s.playerId === room.state.winner)?.[0] ?? null;
        m.winner = winner;
        m.status = winner ? 'finished' : 'abandoned';
        if (winner && this.entrant(t, winner)?.dropped) {
          const rng = createRng(nestSeed(t.nested?.seed ?? 0, `drop:${t.rounds.length}:${m.table ?? 0}`));
          const standing = rankByStanding(room.state, () => nextFloat(rng), room.eliminationOrder);
          const byPlayer = new Map(Object.entries(m.seats).map(([eid, s]) => [s.playerId, eid]));
          const order = standing.order.map((pid) => byPlayer.get(pid)).filter((eid): eid is string => !!eid);
          m.standing = { order, rolls: Object.fromEntries(Object.entries(standing.rolls).filter(([pid]) => byPlayer.has(pid)).map(([pid, r]) => [byPlayer.get(pid)!, r])) };
          m.winner = this.firstNotDropped(t, order);
          m.status = m.winner ? 'decided' : 'abandoned';
        }
        const stalemate = stallOf(room.state)?.stalemate;
        if (winner && stalemate) {
          const byPlayer = new Map(Object.entries(m.seats).map(([eid, s]) => [s.playerId, eid]));
          const order = stalemate.standing.map((pid) => byPlayer.get(pid)).filter((eid): eid is string => !!eid);
          m.status = 'decided';
          m.standing = { order, rolls: Object.fromEntries(Object.entries(stalemate.rolls).filter(([pid]) => byPlayer.has(pid)).map(([pid, r]) => [byPlayer.get(pid)!, r])) };
          m.winner = this.firstNotDropped(t, order);
          if (!m.winner) m.status = 'abandoned';
        }
      } else if (room.closed) {
        m.status = 'abandoned';
      } else return;
      this.scoreTable(m, room);
      if (m.status === 'decided' && m.standing) m.order = m.standing.order;
      this.survivalWinner(t, m);
      room.off('change', settle);
      room.off('closed', settle);
      room.off('seat_dropped', onDrop);
      if (this.tournaments.get(t.id) !== t) return;
      this.advance(t);
      this.changed(t);
    };
    room.on('change', settle);
    room.on('closed', settle);
    this.collectStats(m, room);
    settle();
  }

  private collectors = new WeakMap<TournamentMatch, () => void>();

  private collectStats(m: TournamentMatch, room: GameRoom) {
    if (this.collectors.has(m)) return;
    const byPlayer = new Map(Object.entries(m.seats).map(([eid, s]) => [s.playerId, eid]));
    const stats = (m.stats ??= {});
    const of = (eid: string) => (stats[eid] ??= { lost: 0, destroyed: 0, conquests: 0, peak: 0, turns: 0 });
    for (const eid of byPlayer.values()) of(eid);
    const collect = ({ next, events }: CommitInfo) => {
      for (const e of events) {
        if (e.type === 'battle') {
          const a = byPlayer.get(e.attacker);
          const d = byPlayer.get(e.defender);
          if (a) (of(a).lost += e.attackerLosses), (of(a).destroyed += e.defenderLosses);
          if (d) (of(d).lost += e.defenderLosses), (of(d).destroyed += e.attackerLosses);
        } else if (e.type === 'conquered') {
          const p = byPlayer.get(e.player);
          if (p) of(p).conquests++;
        } else if (e.type === 'eliminated') {
          const p = byPlayer.get(e.player);
          if (p) of(p).turns = next.turnNumber;
        }
      }
      const armies = new Map<string, number>();
      for (const t of Object.values(next.territories)) if (t.owner) armies.set(t.owner, (armies.get(t.owner) ?? 0) + t.armies);
      for (const [pid, eid] of byPlayer) of(eid).peak = Math.max(of(eid).peak, armies.get(pid) ?? 0);
    };
    room.on('commit', collect);
    this.collectors.set(m, () => room.off('commit', collect));
  }

  private scoreTable(m: TournamentMatch, room: GameRoom) {
    this.collectors.get(m)?.();
    this.collectors.delete(m);
    const byPlayer = new Map(Object.entries(m.seats).map(([eid, s]) => [s.playerId, eid]));
    for (const p of room.state.players) {
      const eid = byPlayer.get(p.id);
      const st = eid ? m.stats?.[eid] : undefined;
      if (st && p.alive) st.turns = room.state.turnNumber;
    }
    const entrantOf = new Map(Object.entries(m.seats).map(([eid, s]) => [s.playerId, eid]));
    const placings = finalPlacements(room.state, room.eliminationOrder).filter((p) => entrantOf.has(p.id));
    m.order = placings.map((p) => entrantOf.get(p.id)!);
    m.kills = Object.fromEntries(placings.map((p) => [entrantOf.get(p.id)!, p.killed.filter((v) => entrantOf.has(v)).length]));
  }

  private advance(t: TournamentSnapshot) {
    if (t.status !== 'running') return;
    if (t.format === 'nested') return this.checkRound(t);
    const round = this.currentRound(t);
    if (!round || round.matches.some((m) => m.status === 'playing')) return;
    const winners = round.matches.map((m) => m.winner).filter((w): w is string => !!w);
    if (winners.length <= 1) {
      t.champion = winners[0] ?? null;
      t.status = 'finished';
      this.onFinished?.(t);
      return;
    }
    this.buildRound(t, winners);
  }

  private startNested(t: TournamentSnapshot): TournamentSnapshot {
    const n = t.nested!;
    const plan = planNest(t.entrants.length, stylePlanOptions(n.style, n.minTable, n.finalMap ? this.maxFinal(n.finalMap) : NESTED_FINAL.max, t.entrants.length));
    for (let i = 1; i <= plan.zergs; i++) {
      const entrant: Entrant = { id: `e_${newId(6)}`, name: freeZergName(t.entrants.map((e) => e.name)), isBot: true, kind: 'zerg', joinedAt: Date.now() };
      t.entrants.push(entrant);
    }
    n.seed = n.fixedSeed ?? randomBytes(4).readUInt32LE(0);
    n.plan = plan;
    const { boards, nodes, index } = planToNest(plan, { seed: n.seed, final: n.finalMap ? { map: n.finalMap } : undefined, boards: { territoriesPerSeat: n.territoriesPerSeat } });
    n.boards = boards.map((round) => round.map((node) => node.map));
    n.portals = boards.map((round) => round.map((node) => node.portals));
    n.nodes = nodes;
    n.nodeOf = index;
    t.status = 'running';
    const tables = seatNestedRound(plan.rounds[0], t.entrants, createRng(nestSeed(n.seed, 'seats')), this.houseAiIds(t));
    this.buildNestedRound(t, 0, tables.map((g) => g.map((entrant) => ({ entrant, portal: null }))));
    this.changed(t);
    return t;
  }

  private buildNestedRound(t: TournamentSnapshot, r: number, groups: { entrant: string; portal: number | null }[][]) {
    const n = t.nested!;
    const last = r === n.plan!.rounds.length - 1;
    const matches: TournamentMatch[] = groups.map((group, j) => {
      const entrants = group.map((g) => g.entrant);
      const map = n.boards![r][j];
      const node = n.nodeOf?.[r]?.[j];
      if (entrants.length === 0) return { gameId: null, entrants, seats: {}, winner: null, status: 'abandoned', table: j, map, node };
      if (entrants.length === 1) return { gameId: null, entrants, seats: {}, winner: entrants[0], status: 'bye', table: j, map, node };
      const players = entrants.map((eid) => this.entrant(t, eid)!);
      const label = last ? 'Final' : `Table ${j + 1}`;
      const portals = n.portals?.[r]?.[j] ?? [];
      const onPortals = group.every((g) => g.portal !== null && portals[g.portal] !== undefined);
      const rng = createRng(nestSeed(n.seed!, `start:${r + 1}:${j}`));
      const { room, seats } = this.store.createTable(
        `${t.name} · R${r + 1} ${label}`.slice(0, 40),
        { ...t.options, ...(n.blizzardShare !== undefined ? { blizzards: blizzardsFor(map, n.blizzardShare) } : {}), map: map as GameOptions['map'], maxPlayers: entrants.length },
        players.map((p) => ({ name: p.name, isBot: p.isBot, ...(p.kind ? { kind: p.kind } : {}), agent: p.agent, ...(p.playerKey ? { playerKey: p.playerKey } : {}), ...(p.rosterId ? { rosterId: p.rosterId } : {}) })),
        t.id,
        {
          ...(n.botDelayMs !== undefined ? { botDelayMs: n.botDelayMs } : {}),
          ...(n.style === 'survival' ? { survival: true } : {}),
          ...(onPortals
            ? {
                prepare: (lobby, seated) => {
                  try {
                    return startOnSpots(lobby, Object.fromEntries(seated.map((s, k) => [s.playerId, portals[group[k].portal!]])), () => nextFloat(rng));
                  } catch (err) {
                    console.error(`[tournament ${t.id}] start on portals failed, starting normally:`, err);
                    return startGame(lobby);
                  }
                },
              }
            : {}),
        },
      );
      return { gameId: room.id, entrants, seats: Object.fromEntries(entrants.map((eid, k) => [eid, seats[k]])), winner: null, status: 'playing', table: j, map, node };
    });
    const round: TournamentRound = { round: r + 1, matches, deadline: this.clock.now() + n.roundMinutes * 60_000 };
    t.rounds.push(round);
    for (const m of matches) if (m.status === 'playing') this.watch(t, m, this.store.get(m.gameId!)!);
    if (this.currentRound(t) === round && !round.endedAt) {
      this.armRound(t);
      this.checkRound(t);
    }
  }

  private checkRound(t: TournamentSnapshot): boolean {
    const round = this.currentRound(t);
    if (t.status !== 'running' || !round || round.endedAt) return false;
    const playing = round.matches.filter((m) => m.status === 'playing');
    const lapDone = (m: TournamentMatch) => {
      const room = m.gameId ? this.store.get(m.gameId) : undefined;
      return !room || room.closed || m.lapRound === undefined || room.state.round > m.lapRound;
    };
    if (playing.length > 0 && (round.lastLapAt === undefined || !playing.every(lapDone))) return false;
    this.endRound(t);
    return true;
  }

  private lastLap(t: TournamentSnapshot) {
    const round = this.currentRound(t);
    if (t.status !== 'running' || !round || round.endedAt) return;
    this.clearRoundTimer(t.id);
    if (round.lastLapAt === undefined) {
      round.lastLapAt = this.clock.now();
      for (const m of round.matches) {
        if (m.status !== 'playing' || m.lapRound !== undefined) continue;
        const room = m.gameId ? this.store.get(m.gameId) : undefined;
        if (room && !room.closed) m.lapRound = room.state.round;
      }
    }
    if (this.clock.now() >= lapEnd(t, round)) this.endRound(t);
    else if (!this.checkRound(t)) this.armRound(t);
  }

  private endRound(t: TournamentSnapshot) {
    const round = this.currentRound(t);
    const n = t.nested!;
    if (t.status !== 'running' || !round || round.endedAt) return;
    this.clearRoundTimer(t.id);
    const now = this.clock.now();
    for (const m of round.matches) {
      if (m.status !== 'playing') continue;
      const room = m.gameId ? this.store.get(m.gameId) : undefined;
      if (!room || room.closed) {
        m.status = 'abandoned';
        continue;
      }
      const rng = createRng(nestSeed(n.seed!, `${round.round}:${m.table}`));
      const standing = rankByStanding(room.state, () => nextFloat(rng), room.eliminationOrder);
      const byPlayer = new Map(Object.entries(m.seats).map(([eid, s]) => [s.playerId, eid]));
      const order = standing.order.map((pid) => byPlayer.get(pid)).filter((eid): eid is string => !!eid);
      m.standing = { order, rolls: Object.fromEntries(Object.entries(standing.rolls).filter(([pid]) => byPlayer.has(pid)).map(([pid, r]) => [byPlayer.get(pid)!, r])) };
      m.winner = this.firstNotDropped(t, order);
      m.status = m.winner ? 'decided' : 'abandoned';
      this.scoreTable(m, room);
      m.order = order;
      this.survivalWinner(t, m);
      const names = (m.order ?? order).map((eid, i) => `${i + 1}. ${this.entrant(t, eid)?.name ?? '?'}`).join(', ');
      room.decide(`Round ${round.round} is over: this table was decided on standing (territories, then armies, then dice): ${names}.`, now, { standing: standing.order, rolls: standing.rolls });
    }
    round.endedAt = now;
    const plan = n.plan!;
    const r = round.round - 1;
    if (r === plan.rounds.length - 1) {
      t.champion = round.matches[0]?.winner ?? null;
      t.status = 'finished';
      this.onFinished?.(t);
      return;
    }
    const groups = plan.rounds[r + 1].map((parent) =>
      round.matches
        .filter((m) => plan.rounds[r][m.table!].parent === parent.index && m.winner)
        .sort((a, b) => plan.rounds[r][a.table!].portal! - plan.rounds[r][b.table!].portal!)
        .map((m) => ({ entrant: m.winner!, portal: plan.rounds[r][m.table!].portal })),
    );
    this.buildNestedRound(t, r + 1, groups);
  }

  private armRound(t: TournamentSnapshot) {
    this.clearRoundTimer(t.id);
    const round = this.currentRound(t);
    if (t.status !== 'running' || !round || round.endedAt || round.deadline === undefined) return;
    const lap = round.lastLapAt !== undefined;
    const handle = this.clock.setTimeout(() => {
      this.roundTimers.delete(t.id);
      if (this.tournaments.get(t.id) !== t || this.currentRound(t) !== round) return;
      if (lap) this.endRound(t);
      else this.lastLap(t);
      this.changed(t);
    }, Math.max(0, (lap ? lapEnd(t, round) : round.deadline) - this.clock.now()));
    this.roundTimers.set(t.id, handle);
  }

  private clearRoundTimer(id: string) {
    const h = this.roundTimers.get(id);
    if (h !== undefined) this.clock.clearTimeout(h);
    this.roundTimers.delete(id);
  }

  stopTimers() {
    for (const id of [...this.roundTimers.keys()]) this.clearRoundTimer(id);
  }
}

function lapEnd(t: TournamentSnapshot, round: TournamentRound): number {
  return round.deadline! + t.nested!.roundMinutes * 60_000;
}

export function seatNestedRound(
  tables: readonly { seats: number; parent?: number | null }[],
  entrants: readonly { id: string; isBot: boolean; kind?: BotKind }[],
  rng: Rng,
  house: ReadonlySet<string> = new Set(),
): string[][] {
  const seated = tables.map(() => [] as string[]);
  const people = new Array(tables.length).fill(0);
  const housed = new Array(tables.length).fill(0);
  const bots = new Array(tables.length).fill(0);
  const groupPeople = new Map<number | null | undefined, number>();
  const free = (j: number) => tables[j].seats - seated[j].length;
  const place = (eid: string, better: (a: number, b: number) => boolean) => {
    let best = -1;
    for (let j = 0; j < tables.length; j++) if (free(j) > 0 && (best < 0 || better(j, best))) best = j;
    if (best < 0) throw new RuleError('More entrants than seats in the plan');
    seated[best].push(eid);
    return best;
  };
  for (const eid of seededShuffle(rng, entrants.filter((e) => !e.isBot && !house.has(e.id)).map((e) => e.id))) {
    const j = place(eid, (a, b) => {
      if (people[a] !== people[b]) return people[a] < people[b];
      const ga = groupPeople.get(tables[a].parent) ?? 0;
      const gb = groupPeople.get(tables[b].parent) ?? 0;
      if (ga !== gb) return ga < gb;
      return free(a) > free(b);
    });
    people[j]++;
    groupPeople.set(tables[j].parent, (groupPeople.get(tables[j].parent) ?? 0) + 1);
  }
  const fewestHouse = (a: number, b: number) => (housed[a] !== housed[b] ? housed[a] < housed[b] : free(a) > free(b));
  for (const eid of seededShuffle(rng, entrants.filter((e) => !e.isBot && house.has(e.id)).map((e) => e.id))) housed[place(eid, fewestHouse)]++;
  const fewestBots = (a: number, b: number) => (bots[a] !== bots[b] ? bots[a] < bots[b] : free(a) > free(b));
  for (const zerg of [true, false]) {
    for (const eid of seededShuffle(rng, entrants.filter((e) => e.isBot && (e.kind === 'zerg') === zerg).map((e) => e.id))) bots[place(eid, fewestBots)]++;
  }
  return seated;
}

const PREVIEW_BOT_MOVES_PER_SEAT = 75;
const PREVIEW_MOVE_FLOOR_MS = 50;
export const PREVIEW_PER_MINUTE = 30;

export interface TournamentPreview {
  counts: TournamentCounts;
  seats: number;
  plannerZergs: number;
  rounds: number;
  tablesPerRound: number[];
  seatsPerRound: number[][];
  finalists: number;
  finalBoard: { map: string | null; name: string; generated: boolean; territories: number };
  firstRound: { seats: number; people: number; zergs: number }[];
  timer: { mode: string; seconds: number } | null;
  minutes: { low: number; high: number; perRound: number };
  delovePool: { online: boolean; free: number; freeSearch: number } | null;
  warnings: string[];
}

export function tournamentCounts(spec: Pick<CreateTournamentSpec, 'zergs' | 'delove' | 'open'>): TournamentCounts | null {
  if (spec.zergs === undefined && spec.delove === undefined && spec.open === undefined) return null;
  const n = (v: number | undefined, key: string) => {
    if (v === undefined) return 0;
    if (!Number.isInteger(v) || v < 0 || v > MAX_ENTRANTS) throw new RuleError(`${key} must be a whole number from 0 to ${MAX_ENTRANTS}`);
    return v;
  };
  const counts = { zergs: n(spec.zergs, 'zergs'), delove: n(spec.delove, 'delove'), open: n(spec.open, 'open') };
  const total = counts.zergs + counts.delove + counts.open;
  if (total < 2) throw new RuleError('A tournament needs at least 2 seats: count Zergs, Delove seats and open spots');
  if (total > MAX_ENTRANTS) throw new RuleError(`At most ${MAX_ENTRANTS} seats in a tournament`);
  return counts;
}

export type HostEntrantKind = 'zerg' | 'bot' | 'delove' | 'agent' | 'human';

export interface HostEntrants {
  status: TournamentStatus;
  maxEntrants: number;
  version: number;
  counts: { zergs: number; delove: number; agents: number; humans: number; bots: number; open: number };
  entrants: { id: string; name: string; kind: HostEntrantKind; agent?: string; joinedAt: number }[];
}

export const HOUSE_AI_AGENT = /^(delove|jacob-sensei)@/i;

export function isHouseAi(e: { id: string; isBot: boolean; agent?: string }, bound: ReadonlySet<string> = new Set()): boolean {
  return !e.isBot && (bound.has(e.id) || HOUSE_AI_AGENT.test(e.agent ?? ''));
}
