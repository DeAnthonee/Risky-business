import type { GameOptions, MapId } from '@risk/engine';
import { gameSeed, isZergName, playGame, zergBot, type Agent, type Seat } from '@risk/selfplay';
import { interval, type Interval } from './stage-eval.js';

export interface HordeTable {
  map: MapId;
  players: number;
  zergs: number;
}

export const DEFAULT_HORDE_TABLES = 'classic:3:2,classic:4:3,classic:4:2,classic:6:3,classic:6:2';

export const HOLD_ROUNDS = 30;

export function parseHordeTables(s: string): HordeTable[] {
  return s.split(',').map((t) => {
    const [map, players, zergs] = t.trim().split(':');
    const table = { map: map as MapId, players: Number(players), zergs: Number(zergs) };
    if (!Number.isInteger(table.players) || !Number.isInteger(table.zergs) || table.zergs < 1 || table.zergs >= table.players)
      throw new Error(`bad horde table "${t}" (map:players:zergs, 1 <= zergs < players)`);
    return table;
  });
}

export const tableName = (t: HordeTable) => `${t.map}:${t.players}:${t.zergs}`;

export interface HordeGame {
  table: string;
  seed: number;
  win: number;
  survived: number;
  rounds: number;
  gameRounds: number;
  place: number;
  kills: number;
  points: number;
  hold: number;
  rush: number;
  turnLimit: number;
}

export const RUSH_ROUNDS = 40;

export function hordeSeats(candidate: Agent, filler: Agent, table: HordeTable, shift: number, zerg: Agent = zergBot): { seats: Seat[]; me: number; zergSeats: number[] } {
  const me = shift % table.players;
  const seats: Seat[] = new Array(table.players);
  const zergSeats: number[] = [];
  for (let k = 0; k < table.players; k++) {
    const i = (me + k) % table.players;
    if (k === 0) seats[i] = { agent: candidate };
    else if (k <= table.zergs) {
      seats[i] = { agent: zerg };
      zergSeats.push(i);
    } else seats[i] = { agent: filler };
  }
  return { seats, me, zergSeats };
}

export function playHordeGame(candidate: Agent, filler: Agent, table: HordeTable, seed: number, shift: number, options: Partial<GameOptions> = {}, maxTurns = 500, zerg: Agent = zergBot): HordeGame {
  if (isZergName(candidate.id) || isZergName(filler.id)) throw new Error('the candidate and filler must not be Zergs');
  if (!isZergName(zerg.id)) throw new Error(`the Zerg seat must be a Zerg agent (got ${zerg.id})`);
  let lastRound = 0;
  const watched: Agent = { ...candidate, choose: (ctx) => ((lastRound = Math.max(lastRound, ctx.state.round)), candidate.choose(ctx)) };
  const { seats, me, zergSeats } = hordeSeats(watched, filler, table, shift, zerg);
  const r = playGame({ seed, seats, options: { map: table.map, ...options, maxPlayers: table.players }, maxTurns, onIllegal: 'surrender' });
  const win = Number(r.winner === me);
  const survived = Number(win === 1 || (r.winner === null && r.territories[me] > 0));
  const nonZerg = seats.map((_, i) => i).filter((i) => !zergSeats.includes(i));
  const solo = nonZerg.length === 1;
  const better = nonZerg.filter((i) => i !== me && r.placement[i] < r.placement[me]).length;
  const place = solo ? win : 1 - better / (nonZerg.length - 1);
  const turnLimit = Number(r.winner === null);
  const knocked = r.territories[me] === 0 ? 1 : 0;
  const rounds = knocked ? lastRound : r.rounds;
  const hold = solo ? (win ? 1 : Math.min(0.99, rounds / HOLD_ROUNDS)) : place;
  const rush = knocked ? 1 + 0.5 * Math.max(0, 1 - rounds / RUSH_ROUNDS) : turnLimit ? -1 : 0;
  return { table: tableName(table), seed, win, survived, rounds, gameRounds: r.rounds, place, kills: r.kills[me], points: r.points[me], hold, rush, turnLimit };
}

export type HordeMetric = 'hold' | 'win' | 'place' | 'rounds' | 'kills' | 'points' | 'rush';
export const HORDE_METRICS: HordeMetric[] = ['hold', 'win', 'place', 'rounds', 'kills', 'points', 'rush'];
const unbounded = (m: HordeMetric) => m === 'rounds' || m === 'kills' || m === 'points' || m === 'rush';

export interface HordeSummary {
  games: number;
  turnLimit: number;
  gameRounds: number;
  metrics: Record<HordeMetric, Interval>;
}

export function summarizeHorde(games: HordeGame[]): HordeSummary {
  const metrics = Object.fromEntries(HORDE_METRICS.map((m) => [m, interval(games.map((g) => g[m]), unbounded(m) ? 0 : 0.045)])) as Record<HordeMetric, Interval>;
  const gameRounds = Math.round((games.reduce((a, g) => a + g.gameRounds, 0) / Math.max(1, games.length)) * 10) / 10;
  return { games: games.length, turnLimit: games.reduce((a, g) => a + g.turnLimit, 0), gameRounds, metrics };
}

export function compareHorde(
  cand: HordeGame[],
  base: HordeGame[],
  metric: HordeMetric = 'hold',
): { diff: Interval; verdict: 'better' | 'worse' | 'even'; diffs: Record<HordeMetric, Interval> } {
  if (cand.length !== base.length) throw new Error('compareHorde needs the same games for both');
  const diffs = Object.fromEntries(HORDE_METRICS.map((m) => [m, interval(cand.map((g, i) => g[m] - base[i][m]), unbounded(m) ? 0 : 0.045)])) as Record<HordeMetric, Interval>;
  const diff = diffs[metric];
  return { diff, verdict: diff.low > 0 ? 'better' : diff.high < 0 ? 'worse' : 'even', diffs };
}

export function hordeSchedule(tables: HordeTable[], games: number, seed: number): { table: HordeTable; seed: number; shift: number }[] {
  const out: { table: HordeTable; seed: number; shift: number }[] = [];
  tables.forEach((table, t) => {
    for (let g = 0; g < games; g++) out.push({ table, seed: gameSeed(seed + 1000 * t, g), shift: g });
  });
  return out;
}
