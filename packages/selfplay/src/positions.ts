import { readFileSync } from 'node:fs';
import {
  addPlayer,
  createGame,
  createRng,
  NEUTRAL_ID,
  shuffle,
  startGame,
  stateAtStep,
  type GameRecord,
  type GameState,
  type PlayerId,
} from '@risk/engine';

export interface StartPosition {
  source: string;
  map: string;
  seats: number;
  alive: number;
  eliminated: string[];
  state: GameState;
}

export const seatId = (i: number) => `s${i}`;

export function aliveCount(state: GameState): number {
  return state.players.filter((p) => !p.isNeutral && p.alive).length;
}

export function stageSeats(state: GameState, ids: string[], agents: number, rotate: number): Map<number, number> {
  const order = state.turnOrder;
  const start = Math.max(0, order.indexOf(state.currentPlayer ?? order[0]));
  const out = new Map<number, number>();
  let r = 0;
  for (let k = 0; k < order.length; k++) {
    const id = order[(start + k) % order.length];
    if (!state.players.find((p) => p.id === id)?.alive) continue;
    out.set(ids.indexOf(id), (r + rotate) % agents);
    r++;
  }
  return out;
}

export function renameSeats(state: GameState, seatOrder: PlayerId[]): GameState {
  const ren = new Map<PlayerId, PlayerId>(seatOrder.map((id, i) => [id, seatId(i)]));
  ren.set(NEUTRAL_ID, NEUTRAL_ID);
  const r = (id: PlayerId): PlayerId => {
    const x = ren.get(id);
    if (x === undefined) throw new Error(`player ${id} is not a seat of this position`);
    return x;
  };
  const rn = (id: PlayerId | null) => (id === null ? null : r(id));
  const s = structuredClone(state);
  const seated = seatOrder.map((id) => {
    const p = s.players.find((x) => x.id === id);
    if (!p || p.isNeutral) throw new Error(`${id} is not a seat of this position`);
    return p;
  });
  const players = [...seated, ...s.players.filter((p) => p.isNeutral)].map((p) => ({
    ...p,
    id: r(p.id),
    name: r(p.id),
    ...(p.eliminatedBy !== undefined ? { eliminatedBy: r(p.eliminatedBy) } : {}),
  }));
  for (const t of Object.values(s.territories)) t.owner = rn(t.owner);
  return {
    ...s,
    players,
    turnOrder: s.turnOrder.map(r),
    currentPlayer: rn(s.currentPlayer),
    capitals: Object.fromEntries(Object.entries(s.capitals).map(([p, t]) => [r(p), t])),
    winner: rn(s.winner),
  };
}

function freshHasNeutral(state: GameState, seats: number): boolean {
  let g = createGame('probe', { ...state.options, maxPlayers: seats }, 1);
  for (let i = 0; i < seats; i++) g = addPlayer(g, seatId(i), seatId(i), true);
  return startGame(g).state.players.some((p) => p.isNeutral);
}

export function positionsFromRecord(record: GameRecord, alive: number[]): StartPosition[] {
  const seatsList = record.players.filter((p) => !p.isNeutral).map((p) => p.id);
  const n = seatsList.length;
  const real = new Set(seatsList);
  const outs = record.outcome.eliminations.filter((e) => e.step >= 0).sort((a, b) => a.step - b.step);
  const out: StartPosition[] = [];
  for (const k of alive) {
    if (k >= n) continue;
    const realOuts = outs.filter((e) => real.has(e.player));
    const e = realOuts[n - k - 1];
    if (!e) continue;
    const step = e.step + 1;
    if (step >= record.steps.length) continue;
    let state = stateAtStep(record, step);
    if (state.phase === 'finished' || aliveCount(state) !== k) continue;
    state = renameSeats({ ...state, options: { ...state.options, fogOfWar: false } }, seatsList);
    const hasNeutral = state.players.some((p) => p.isNeutral);
    if (hasNeutral !== freshHasNeutral(state, n)) continue;
    const ren = (id: string) => (id === NEUTRAL_ID ? id : seatId(seatsList.indexOf(id)));
    out.push({
      source: `record:${record.id}@${step}`,
      map: record.map,
      seats: n,
      alive: k,
      eliminated: outs.filter((x) => x.step < step).map((x) => ren(x.player)),
      state,
    });
  }
  return out;
}

export function startState(pos: StartPosition, seed: number, id: string): GameState {
  const s = structuredClone(pos.state);
  return { ...s, id, seed: seed >>> 0, rngState: seed >>> 0, deck: shuffle(createRng((seed ^ 0x5bd1e995) >>> 0), s.deck) };
}

export function readPositions(file: string, alive?: number): StartPosition[] {
  const all = readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as StartPosition);
  return alive === undefined ? all : all.filter((p) => p.alive === alive);
}
