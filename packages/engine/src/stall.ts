import { rankByStanding } from './standing.js';
import { createRng, nextFloat } from './rng.js';
import type { IceEvent, IceStartedEvent } from './ice.js';
import { RuleError, type ActionResult, type GameEvent, type GameOptions, type GameState, type PlayerId, type TerritoryId } from './types.js';

declare module './types.js' {
  interface GameOptions {
    stallStorm?: number;
    stallEnd?: number;
  }
}

export const STORM_MIN = 10;
export const STORM_SHARE = 0.2;

export interface StallState {
  lastCaptureRound: number;
  fogLiftedRound?: number;
  stormRound?: number;
  stalemate?: { round: number; standing: PlayerId[]; rolls: Record<PlayerId, number[]> };
}

export interface StormEvent {
  type: 'storm';
  rounds: number;
  losses: Record<TerritoryId, number>;
}
export interface StalemateEvent {
  type: 'stalemate';
  rounds: number;
  standing: PlayerId[];
  rolls: Record<PlayerId, number[]>;
}
export type StallEvent = StormEvent | StalemateEvent | { type: 'game_over'; winner: PlayerId; reason: 'stalemate' };
export type AnyGameEvent = GameEvent | StallEvent | IceEvent | IceStartedEvent;

export function stallOf(state: GameState): StallState | undefined {
  return state.stall as StallState | undefined;
}

export function stallRelieversOn(o: GameOptions): boolean {
  return (!!o.fogOfWar && (o.stallFogLift ?? 0) > 0) || (o.stallStorm ?? 0) > 0 || (o.stallEnd ?? 0) > 0;
}

export function stalledRounds(state: GameState): number {
  return state.round - 1 - (state.stall?.lastCaptureRound ?? 0);
}

export function noteCapture(state: GameState): void {
  if (!stallRelieversOn(state.options)) return;
  const { stormRound: _, ...rest } = stallOf(state) ?? { lastCaptureRound: 0 };
  state.stall = { ...rest, lastCaptureRound: state.round };
}

export function checkStall(state: GameState, events: GameEvent[]): void {
  if (!stallRelieversOn(state.options)) return;
  state.stall ??= { lastCaptureRound: 0 };
  const stall = stallOf(state)!;
  const stalled = stalledRounds(state);
  const n = state.options.stallFogLift ?? 0;
  if (state.options.fogOfWar && !state.fogLifted && n > 0 && stalled >= n) {
    state.fogLifted = true;
    stall.fogLiftedRound = state.round;
    events.push({ type: 'fog_lifted', rounds: stalled });
  }
  const storm = state.options.stallStorm ?? 0;
  if (storm > 0 && stalled >= storm) {
    stall.stormRound ??= state.round;
    (events as AnyGameEvent[]).push({ type: 'storm', rounds: stalled, losses: stormLosses(state) });
  }
}

function stormLosses(state: GameState): Record<TerritoryId, number> {
  const neutral = new Set(state.players.filter((p) => p.isNeutral).map((p) => p.id));
  const losses: Record<TerritoryId, number> = {};
  for (const [id, t] of Object.entries(state.territories)) {
    if (t.owner === null || neutral.has(t.owner) || t.armies <= STORM_MIN) continue;
    const lost = Math.floor(t.armies * STORM_SHARE);
    t.armies -= lost;
    losses[id] = lost;
  }
  return losses;
}

export function stalemateRound(o: GameOptions): number | null {
  const end = o.stallEnd ?? 0;
  if (end <= 0) return null;
  const fog = o.fogOfWar ? (o.stallFogLift ?? 0) : 0;
  return Math.max(fog, o.stallStorm ?? 0) + end;
}

export function stalemateDue(state: GameState): boolean {
  const at = stalemateRound(state.options);
  if (at === null || state.phase === 'lobby' || state.phase === 'setup' || state.phase === 'finished' || state.pendingConquest) return false;
  return stalledRounds(state) >= at;
}

export function endInStalemate(state: GameState, eliminated: readonly PlayerId[] = [], at = Date.now()): ActionResult {
  if (!stalemateDue(state)) throw new RuleError('This game has not stalled long enough to end');
  const rng = createRng(state.rngState);
  const standing = rankByStanding(state, () => nextFloat(rng), eliminated);
  const rounds = stalledRounds(state);
  const stall: StallState = { ...(stallOf(state) ?? { lastCaptureRound: 0 }), stalemate: { round: state.round, standing: standing.order, rolls: standing.rolls } };
  const events: AnyGameEvent[] = [
    { type: 'stalemate', rounds, standing: standing.order, rolls: standing.rolls },
    { type: 'game_over', winner: standing.order[0], reason: 'stalemate' },
  ];
  return {
    state: { ...state, phase: 'finished', winner: standing.order[0], currentPlayer: null, finishedAt: at, rngState: rng.state, stall, version: state.version + 1 },
    events: events as GameEvent[],
  };
}

export function validateStallOptions(o: GameOptions): void {
  for (const key of ['stallFogLift', 'stallStorm', 'stallEnd'] as const) {
    const n = o[key] ?? 0;
    if (!Number.isInteger(n) || n < 0 || n > 20) throw new RuleError(`${key} must be an integer between 0 and 20`);
  }
}
