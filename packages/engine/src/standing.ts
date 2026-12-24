import type { RandomSource } from './bot.js';
import { armiesOf, territoriesOf } from './engine.js';
import { RuleError, type ActionResult, type GameState, type PlayerId } from './types.js';
import { strongestZergOf } from './zerg.js';

export interface Standing {
  order: PlayerId[];
  rolls: Record<PlayerId, number[]>;
}

export function rankByStanding(state: GameState, random: RandomSource = Math.random, eliminated: readonly PlayerId[] = []): Standing {
  const rolls: Record<PlayerId, number[]> = {};
  const seated = state.turnOrder.length > 0 ? state.turnOrder : state.players.map((p) => p.id);
  const players = seated.map((id) => state.players.find((p) => p.id === id)!).filter((p) => p && !p.isNeutral);
  const alive = players.filter((p) => p.alive).map((p) => ({ id: p.id, territories: territoriesOf(state, p.id).length, armies: armiesOf(state, p.id) }));

  alive.sort((a, b) => b.territories - a.territories || b.armies - a.armies);
  const order: PlayerId[] = [];
  for (let i = 0; i < alive.length; ) {
    let j = i + 1;
    while (j < alive.length && alive[j].territories === alive[i].territories && alive[j].armies === alive[i].armies) j++;
    order.push(...breakTie(alive.slice(i, j).map((p) => p.id), random, rolls));
    i = j;
  }

  const out = players.filter((p) => !p.alive).map((p) => p.id);
  const known = [...eliminated].reverse().filter((id) => out.includes(id));
  order.push(...known, ...out.filter((id) => !known.includes(id)));
  return { order, rolls };
}

function breakTie(ids: PlayerId[], random: RandomSource, rolls: Record<PlayerId, number[]>): PlayerId[] {
  if (ids.length <= 1) return ids;
  const roll = new Map<PlayerId, number>();
  for (const id of ids) {
    const die = 1 + Math.floor(random() * 6);
    roll.set(id, die);
    (rolls[id] ??= []).push(die);
  }
  const faces = [...new Set(roll.values())].sort((a, b) => b - a);
  return faces.flatMap((f) => breakTie(ids.filter((id) => roll.get(id) === f), random, rolls));
}

export function onlySideLeft(state: GameState, side: ReadonlySet<PlayerId>): boolean {
  if (state.phase === 'lobby' || state.phase === 'finished' || state.pendingConquest) return false;
  const living = state.players.filter((p) => !p.isNeutral && p.alive);
  return living.length > 0 && living.every((p) => side.has(p.id));
}

export function endByStanding(state: GameState, side: ReadonlySet<PlayerId>, at = Date.now()): ActionResult {
  if (state.phase === 'lobby' || state.phase === 'finished') throw new RuleError('Only a game in progress can end by standing');
  if (state.pendingConquest) throw new RuleError('A conquest is being occupied: the game ends by standing after the armies move in');
  const winner = strongestZergOf(state, side);
  if (!winner) throw new RuleError('Nobody of that side is left to win');
  return {
    state: { ...state, phase: 'finished', winner, currentPlayer: null, finishedAt: at, version: state.version + 1 },
    events: [{ type: 'game_over', winner }],
  };
}

export function lastSurvivor(state: GameState, side: ReadonlySet<PlayerId>): PlayerId | null {
  if (state.phase === 'lobby' || state.phase === 'finished' || state.pendingConquest) return null;
  const others = state.players.filter((p) => !p.isNeutral && !side.has(p.id));
  if (others.length < 2) return null;
  const living = others.filter((p) => p.alive);
  return living.length === 1 ? living[0].id : null;
}

export function endBySurvival(state: GameState, side: ReadonlySet<PlayerId>, at = Date.now()): ActionResult {
  const winner = lastSurvivor(state, side);
  if (!winner) throw new RuleError('More than one survivor is left, or the game cannot end now');
  return {
    state: { ...state, phase: 'finished', winner, currentPlayer: null, finishedAt: at, version: state.version + 1 },
    events: [{ type: 'game_over', winner }],
  };
}
