import { getMap, type MapDef } from './maps.js';
import { passTurnFrom } from './engine.js';
import { RuleError, type GameEvent, type GameOptions, type GameState, type PlayerId, type TerritoryId } from './types.js';

declare module './types.js' {
  interface GameOptions {
    closingIce?: boolean;
    iceStartMinutes?: number;
    iceEveryRounds?: number;
    iceEveryMinutes?: number;
    iceRingsPerStep?: number;
    iceSafeRings?: number;
  }
}

export const ICE_DEFAULTS = { iceStartMinutes: 15, iceEveryRounds: 1, iceEveryMinutes: 0, iceRingsPerStep: 1, iceSafeRings: 6 } as const;
export const ICE_BANDS = 30;

export interface IceState {
  level: number;
  startedRound: number;
  steps?: number;
  startedAt?: number;
}
export interface IceStartedEvent {
  type: 'ice_started';
}
export interface IceEvent {
  type: 'ice';
  level: number;
  frozen: TerritoryId[];
  retreats: { from: TerritoryId; to: TerritoryId; armies: number }[];
  lost: Record<TerritoryId, number>;
  eliminated: PlayerId[];
}

type IceGame = GameState & { ice?: IceState };
export function iceOf(state: GameState): IceState | undefined {
  return (state as IceGame).ice;
}

export function iceRings(map: MapDef): { north: Record<TerritoryId, number>; south: Record<TerritoryId, number>; rings: number } {
  if (map.poleRings) {
    const north: Record<TerritoryId, number> = {};
    const south: Record<TerritoryId, number> = {};
    for (const t of map.territoryIds) [north[t], south[t]] = map.poleRings.territories[t];
    return { north, south, rings: map.poleRings.rings };
  }
  const ys = map.territories.map((t) => t.y);
  const [top, span] = [Math.min(...ys), Math.max(1, Math.max(...ys) - Math.min(...ys))];
  const north: Record<TerritoryId, number> = {};
  const south: Record<TerritoryId, number> = {};
  for (const t of map.territoryIds) {
    const band = Math.min(ICE_BANDS - 1, Math.max(0, Math.floor(((map.territoryById[t].y - top) / span) * ICE_BANDS)));
    north[t] = band;
    south[t] = ICE_BANDS - 1 - band;
  }
  return { north, south, rings: ICE_BANDS };
}

export function iceMaxLevel(o: GameOptions, rings: number): number {
  return Math.max(0, Math.floor((rings - (o.iceSafeRings ?? ICE_DEFAULTS.iceSafeRings)) / 2));
}

export function underIce(rings: ReturnType<typeof iceRings>, t: TerritoryId, level: number): boolean {
  return rings.north[t] < level || rings.south[t] < level;
}

export function validateIceOptions(o: GameOptions): void {
  if (o.closingIce !== undefined && typeof o.closingIce !== 'boolean') throw new RuleError('closingIce must be true or false');
  const ranges = { iceStartMinutes: [0, 600], iceEveryRounds: [1, 10], iceEveryMinutes: [0, 60], iceRingsPerStep: [1, 5], iceSafeRings: [1, 40] } as const;
  for (const [key, [lo, hi]] of Object.entries(ranges) as [keyof typeof ranges, readonly [number, number]][]) {
    const n = o[key];
    if (n !== undefined && (!Number.isInteger(n) || n < lo || n > hi)) throw new RuleError(`${key} must be an integer between ${lo} and ${hi}`);
  }
}

export function iceCanStart(state: GameState): boolean {
  return !!state.options.closingIce && !iceOf(state) && state.phase !== 'lobby' && state.phase !== 'setup' && state.phase !== 'capitals' && state.phase !== 'finished';
}

export function startIce(state: GameState, at?: number): { state: GameState; events: GameEvent[] } {
  if (!iceCanStart(state)) throw new RuleError('The closing ice cannot start now');
  const ice: IceState = { level: 0, startedRound: state.round, ...(at !== undefined ? { startedAt: at } : {}) };
  const next = { ...state, ice, version: state.version + 1 } as IceGame;
  return { state: next, events: [{ type: 'ice_started' } as unknown as GameEvent] };
}

export function iceOnClock(o: GameOptions): boolean {
  return (o.iceEveryMinutes ?? ICE_DEFAULTS.iceEveryMinutes) > 0;
}

export function checkIce(state: GameState, events: GameEvent[]): void {
  const ice = iceOf(state);
  if (!ice || !state.options.closingIce || iceOnClock(state.options)) return;
  const every = state.options.iceEveryRounds ?? ICE_DEFAULTS.iceEveryRounds;
  if ((state.round - ice.startedRound) % every !== 0 || state.round === ice.startedRound) return;
  freeze(state, ice, events);
}

export function iceStepsDue(state: GameState, now: number): number {
  const ice = iceOf(state);
  if (!ice || !state.options.closingIce || !iceOnClock(state.options) || state.phase === 'finished' || state.startedAt == null) return 0;
  if (ice.level >= iceMaxLevel(state.options, iceRings(getMap(state.options.map)).rings)) return 0;
  const start = iceClockStart(state, ice);
  const due = Math.floor((now - start) / (state.options.iceEveryMinutes! * 60_000));
  return Math.max(0, due - (ice.steps ?? 0));
}

export function iceClockStart(state: GameState, ice: IceState): number {
  return ice.startedAt ?? state.startedAt! + (state.options.iceStartMinutes ?? ICE_DEFAULTS.iceStartMinutes) * 60_000;
}

export function advanceIce(state: GameState): { state: GameState; events: GameEvent[] } {
  if (!iceOf(state) || !state.options.closingIce || state.phase === 'finished') throw new RuleError('The closing ice is not advancing');
  const next = structuredClone(state) as IceGame;
  const ice = next.ice!;
  const events: GameEvent[] = [];
  ice.steps = (ice.steps ?? 0) + 1;
  const onTurn = next.currentPlayer;
  freeze(next, ice, events);
  if (next.phase !== 'finished' && onTurn && !next.players.find((p) => p.id === onTurn)!.alive) passTurnFrom(next, onTurn, events);
  next.version++;
  return { state: next, events };
}

function freeze(state: GameState, ice: IceState, events: GameEvent[]): void {
  const map = getMap(state.options.map);
  const rings = iceRings(map);
  const level = Math.min(iceMaxLevel(state.options, rings.rings), ice.level + (state.options.iceRingsPerStep ?? ICE_DEFAULTS.iceRingsPerStep));
  if (level <= ice.level) return;
  ice.level = level;
  const frozenBefore = new Set(state.blizzards);
  const frozen = map.territoryIds.filter((t) => !frozenBefore.has(t) && underIce(rings, t, level));
  const nowFrozen = new Set([...frozenBefore, ...frozen]);
  const retreats: IceEvent['retreats'] = [];
  const lost: Record<TerritoryId, number> = {};
  const pc = state.pendingConquest;
  const intoConquest = pc && frozen.includes(pc.from) && !nowFrozen.has(pc.to) ? pc : null;
  if (pc && (nowFrozen.has(pc.from) || nowFrozen.has(pc.to))) state.pendingConquest = null;
  for (const t of frozen) {
    const { owner, armies } = state.territories[t];
    if (owner && armies > 0) {
      let to: TerritoryId | null = intoConquest && t === intoConquest.from ? intoConquest.to : null;
      if (!to) for (const n of map.adjacency[t]) if (!nowFrozen.has(n) && state.territories[n].owner === owner && (to === null || state.territories[n].armies > state.territories[to].armies)) to = n;
      if (to) {
        state.territories[to].armies += armies;
        retreats.push({ from: t, to, armies });
      } else lost[t] = armies;
    }
    state.territories[t] = { owner: null, armies: 0 };
    for (const [pid, cap] of Object.entries(state.capitals)) if (cap === t) delete state.capitals[pid];
  }
  state.blizzards = [...state.blizzards, ...frozen];
  const eliminated: PlayerId[] = [];
  for (const p of state.players) {
    if (p.isNeutral || !p.alive || map.territoryIds.some((t) => state.territories[t].owner === p.id)) continue;
    p.alive = false;
    state.discard.push(...p.cards);
    p.cards = [];
    p.armiesToPlace = 0;
    eliminated.push(p.id);
  }
  events.push({ type: 'ice', level, frozen, retreats, lost, eliminated } as unknown as GameEvent);
  for (const id of eliminated) events.push({ type: 'eliminated', player: id, by: null });
  const alive = state.players.filter((p) => p.alive && !p.isNeutral);
  const winner = alive.length === 1 ? alive[0].id : alive.length === 0 && eliminated.length ? eliminated[0] : null;
  if (winner) {
    state.phase = 'finished';
    state.winner = winner;
    state.finishedAt = Date.now();
    state.currentPlayer = null;
    events.push({ type: 'game_over', winner, reason: 'domination' });
  }
}
