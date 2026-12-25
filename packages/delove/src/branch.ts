import { appendFileSync, writeFileSync } from 'node:fs';
import {
  applyAction,
  createRng,
  getMap,
  KILL_POINTS,
  legalMoves,
  placementPoints,
  reinforcementsFor,
  shuffle,
  type Action,
  type GameState,
  type PlayerId,
} from '@risk/engine';
import {
  candidateToAction,
  candidates,
  decisionInput,
  encodeDecision,
  makeTraits,
  seededRandom,
  type Agent,
  type Candidate,
  type DecisionContext,
  type StepContext,
} from '@risk/selfplay';
import type { NetScorer } from './net-agent.js';
import { seatOrder } from './net-agent.js';
import { copyStyles, parseStyles, type StyleMix } from './styles.js';

const END_ONLY: Candidate[] = [['end_turn']];

export const BRANCH_SCORES = ['share', 'points', 'kills', 'long', 'mid', 'close', 'range'] as const;
export type BranchScore = (typeof BRANCH_SCORES)[number];
export type ScoreMode = 'share' | 'points' | 'kills' | 'long' | 'mid';

export interface BranchOptions {
  options: number;
  rollouts: number;
  horizon: number;
  margin: number;
  skip: string[];
  weights: { armies: number; income: number; territories: number; cards: number; continents: number };
  score: BranchScore;
  killWeight: number;
  threat: number;
  closeRollouts: number;
  closeHorizon: number;
  root: 'top' | 'gumbel';
  gumbelK: number;
  copies: number;
  valueWeight: number;
  incumbent: 'teacher' | 'net';
  styles: string;
}

export const DEFAULT_BRANCH: BranchOptions = {
  options: 3,
  rollouts: 6,
  horizon: 2,
  margin: 0.02,
  skip: ['occupy'],
  valueWeight: 0,
  incumbent: 'teacher',
  styles: '',
  score: 'share',
  killWeight: 2,
  threat: 0.3,
  closeRollouts: 12,
  closeHorizon: 2,
  root: 'top',
  gumbelK: 8,
  copies: 0,
  weights: { armies: 0.3, income: 0.3, territories: 0.15, cards: 0.15, continents: 0.1 },
};

export const branchStats = {
  decisions: 0,
  branched: 0,
  simulations: 0,
  simulatedMoves: 0,
  changed: 0,
  gain: 0,
  changedByKind: {} as Record<string, number>,
  branchedByKind: {} as Record<string, number>,
  chosen: { score: 0, armies: 0, income: 0, territories: 0, cards: 0, continents: 0, won: 0, lost: 0 },
};

const TRACE = process.env.DELOVE_BRANCH_TRACE;

export function writeBranchStats(path: string): void {
  writeFileSync(path, JSON.stringify(branchStats, null, 2));
}

type StepPick = (ctx: StepContext) => number;

interface Score {
  score: number;
  armies: number;
  income: number;
  territories: number;
  cards: number;
  continents: number;
  won: number;
  lost: number;
}

function share(mine: number, total: number, players: number): number {
  return total > 0 ? mine / total : 1 / players;
}

export type RangeWeights = Pick<BranchOptions, 'killWeight' | 'threat'>;

export function positionScore(
  s: GameState,
  me: PlayerId,
  w: BranchOptions['weights'],
  mode: ScoreMode = 'share',
  range: RangeWeights = DEFAULT_BRANCH,
): Score {
  const zero = { armies: 0, income: 0, territories: 0, cards: 0, continents: 0 };
  const all1 = { armies: 1, income: 1, territories: 1, cards: 1, continents: 1 };
  const points = mode === 'points';
  const kills = mode === 'kills';
  const long = mode === 'long';
  const mid = mode === 'mid';
  if (s.phase === 'finished') {
    const won = s.winner === me;
    const v = won ? 1 : 0;
    const score = points ? pointsScore(s, me, won ? 1 : null) : kills ? v + killCredit(s, me) : long ? v + range.killWeight * killCredit(s, me) : v;
    return won ? { score, ...all1, won: 1, lost: 0 } : { score, ...zero, won: 0, lost: 1 };
  }
  const alive = s.players.filter((p) => p.alive && !p.isNeutral);
  if (!alive.some((p) => p.id === me)) {
    const score = points ? pointsScore(s, me, null) : kills ? killCredit(s, me) : long ? 0 + range.killWeight * killCredit(s, me) : 0;
    return { score, ...zero, won: 0, lost: 1 };
  }
  const map = getMap(s.options.map);
  const by = (p: PlayerId) => {
    let territories = 0;
    let armies = 0;
    for (const t of map.territoryIds) if (s.territories[t].owner === p) (territories++, (armies += s.territories[t].armies));
    const r = reinforcementsFor(s, p);
    return { territories, armies, income: r.total, continents: r.continents.length, cards: s.players.find((x) => x.id === p)!.cards.length };
  };
  const all = alive.map((p) => ({ id: p.id, ...by(p.id) }));
  const n = all.length;
  const sum = (k: keyof typeof zero) => all.reduce((a, x) => a + x[k], 0);
  const totals = { armies: sum('armies'), income: sum('income'), territories: sum('territories'), cards: sum('cards'), continents: sum('continents') };
  const shares = (x: (typeof all)[number]) => ({
    armies: share(x.armies, totals.armies, n),
    income: share(x.income, totals.income, n),
    territories: share(x.territories, totals.territories, n),
    cards: share(x.cards, totals.cards, n),
    continents: share(x.continents, totals.continents, n),
  });
  const weighted = (sc: typeof zero) => w.armies * sc.armies + w.income * sc.income + w.territories * sc.territories + w.cards * sc.cards + w.continents * sc.continents;
  const sc = shares(all.find((x) => x.id === me)!);
  const mine = weighted(sc);
  const beat = (x: (typeof all)[number]) => {
    const b = 0.5 + 0.5 * n * (mine - weighted(shares(x)));
    return b < 0 ? 0 : b > 1 ? 1 : b;
  };
  if (mid && n <= 2) return { score: 1, ...sc, won: 0, lost: 0 };
  if (mid && n === 3) {
    let last = 1;
    for (const x of all) if (x.id !== me) last *= 1 - beat(x);
    const top2 = 1 - last;
    return { score: (1 - range.threat) * top2 + range.threat * threatDeflection(s, me, all.map((x) => ({ id: x.id, ...shares(x) }))), ...sc, won: 0, lost: 0 };
  }
  if (!points) return { score: kills ? mine + killCredit(s, me) : long ? mine + range.killWeight * killCredit(s, me) : mine, ...sc, won: 0, lost: 0 };
  let place = 1;
  for (const x of all) if (x.id !== me) place += 1 - beat(x);
  return { score: pointsScore(s, me, place), ...sc, won: 0, lost: 0 };
}

export function threatDeflection(s: GameState, me: PlayerId, alive: { id: PlayerId; armies: number; territories: number }[]): number {
  let lead: PlayerId | null = null;
  let best = -Infinity;
  for (const x of alive) {
    if (x.id === me) continue;
    const v = x.armies + x.territories;
    if (v > best) (best = v), (lead = x.id);
  }
  const third = alive.find((x) => x.id !== me && x.id !== lead)!.id;
  const map = getMap(s.options.map);
  let onMe = 0;
  let onThird = 0;
  for (const t of map.territoryIds) {
    if (s.territories[t].owner !== lead) continue;
    let me1 = false;
    let th1 = false;
    for (const u of map.adjacency[t]) {
      const o = s.territories[u].owner;
      if (o === me) me1 = true;
      else if (o === third) th1 = true;
    }
    if (me1) onMe += s.territories[t].armies;
    if (th1) onThird += s.territories[t].armies;
  }
  const tot = onMe + onThird;
  return tot > 0 ? onThird / tot : 0.5;
}

export function decisionScore(opts: BranchOptions, alive: number): { mode: ScoreMode; rollouts: number; horizon: number } {
  const score = opts.score === 'range' ? (alive >= 4 ? 'long' : alive === 3 ? 'mid' : 'close') : opts.score;
  if (score === 'close') return { mode: 'share', rollouts: opts.closeRollouts, horizon: opts.closeHorizon };
  return { mode: score, rollouts: opts.rollouts, horizon: opts.horizon };
}

export function killCredit(s: GameState, me: PlayerId): number {
  const ranked = s.players.filter((p) => !p.isNeutral);
  const N = ranked.length;
  const kills = ranked.filter((p) => !p.alive && p.eliminatedBy === me).length;
  return (KILL_POINTS * kills) / (placementPoints(1, N) - placementPoints(N, N));
}

export function pointsScore(s: GameState, me: PlayerId, place: number | null): number {
  const ranked = s.players.filter((p) => !p.isNeutral);
  const N = ranked.length;
  const P = (i: number) => placementPoints(i, N);
  const kills = ranked.filter((p) => !p.alive && p.eliminatedBy === me).length;
  let pts: number;
  if (place === null) {
    const alive = ranked.filter((p) => p.alive).length;
    pts = P(alive + 1 > N ? N : alive + 1);
  } else {
    const i = Math.floor(place);
    const f = place - i;
    pts = i >= N ? P(N) : P(i) + f * (P(i + 1) - P(i));
  }
  return (pts + KILL_POINTS * kills - P(N)) / (P(1) - P(N));
}

const MAX_ROLLOUT_STEPS = 4000;

export interface RolloutNet {
  net: NetScorer;
  seats: 'all' | 'self';
}

export interface FogSearch {
  anchor: StepPick;
  sample: (state: GameState, me: PlayerId, random: () => number) => GameState;
  samples: number;
}

function topGap(logits: Float32Array): { best: number; gap: number } {
  let best = 0;
  for (let i = 1; i < logits.length; i++) if (logits[i] > logits[best]) best = i;
  let second = -Infinity;
  for (let i = 0; i < logits.length; i++) if (i !== best && logits[i] > second) second = logits[i];
  return { best, gap: logits[best] - second };
}

function rolloutPlayer(teacher: StepPick, rollout: RolloutNet, me: PlayerId): { pick: StepPick; gap: number } {
  const r = {
    gap: Infinity,
    pick: (ctx: StepContext): number => {
      if (rollout.seats === 'self' && ctx.me !== me) return teacher(ctx);
      if (ctx.candidates.length === 1) return 0;
      const t = topGap(rollout.net.score(ctx).logits);
      if (t.gap < r.gap) r.gap = t.gap;
      return t.best;
    },
  };
  return r;
}

function stylePlayer(codes: string[], players: string[], rollout: RolloutNet, stylePicks: Record<string, StepPick>): { pick: StepPick; gap: number } {
  const r = {
    gap: Infinity,
    pick: (ctx: StepContext): number => {
      const style = codes[players.indexOf(ctx.me)];
      if (style !== 'net') return stylePicks[style](ctx);
      if (ctx.candidates.length === 1) return 0;
      const t = topGap(rollout.net.score(ctx).logits);
      if (t.gap < r.gap) r.gap = t.gap;
      return t.best;
    },
  };
  return r;
}

function rollout(state: GameState, horizon: number, pick: StepPick, random: () => number): { state: GameState; moves: number } {
  let s = state;
  const stopRound = s.round + horizon;
  const traits = makeTraits();
  const seats = seatOrder(s);
  let moves = 0;
  while (s.phase !== 'finished' && s.round < stopRound && moves < MAX_ROLLOUT_STEPS) {
    const p = s.currentPlayer!;
    const legal = legalMoves(s, p);
    const cands = candidates(s, p, legal);
    if (cands.length === 0) break;
    const ctx: StepContext = { state: s, me: p, seat: seats.indexOf(p), legal, candidates: cands, traits, random, fortifyFrom: null };
    const action = completeAction(ctx, pick(ctx), pick);
    s = applyAction(s, p, action).state;
    moves++;
  }
  return { state: s, moves };
}

function completeAction(ctx: StepContext, i: number, pick: StepPick): Action {
  const map = getMap(ctx.state.options.map);
  const c = ctx.candidates[i];
  if (c[0] !== 'fortify_from') return candidateToAction(map, c);
  const second = candidates(ctx.state, ctx.me, ctx.legal, map.territoryIds[c[1]]);
  const j = pick({ ...ctx, candidates: second, fortifyFrom: c[1] });
  return candidateToAction(map, second[j], c[1]);
}

function isImportant(ctx: DecisionContext): boolean {
  const ph = ctx.state.phase;
  return (ph === 'reinforce' || ph === 'attack' || ph === 'fortify') && ctx.candidates.length > 1;
}

export const GUMBEL_C_VISIT = 50;
export const GUMBEL_C_SCALE = 1;

export function gumbelSchedule(m: number, budget: number): { size: number; copies: number }[] {
  const sizes: number[] = [];
  for (let others = m - 1; ; others = Math.ceil(others / 2)) {
    sizes.push(1 + others);
    if (others <= 1) break;
  }
  return sizes.map((size) => ({ size, copies: Math.max(1, Math.floor(budget / (sizes.length * size))) }));
}

export function gumbel(u: number): number {
  return -Math.log(-Math.log(u));
}

function gumbelRoot(
  dctx: DecisionContext,
  base: StepContext,
  teacherIndex: number,
  teacher: StepPick,
  ranker: NetScorer | null,
  opts: BranchOptions,
  rolloutNet: RolloutNet | null,
): Action {
  const n = dctx.candidates.length;
  const logits = ranker ? ranker.score(base).logits : new Float32Array(n);
  const g = Array.from({ length: n }, () => gumbel(dctx.random()));
  const key = (i: number) => g[i] + logits[i];
  const rest = [...Array(n).keys()].filter((i) => i !== teacherIndex);
  rest.sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return kb > ka ? 1 : kb < ka ? -1 : a - b;
  });
  const order = [teacherIndex, ...rest.slice(0, Math.max(0, opts.gumbelK - 1))];
  const actions: Action[] = [];
  const kept: number[] = [];
  const keys = new Set<string>();
  for (const i of order) {
    const a = completeAction(base, i, teacher);
    const k = JSON.stringify(a);
    if (!keys.has(k)) (keys.add(k), actions.push(a), kept.push(i));
  }
  if (actions.length === 1) return actions[0];

  branchStats.branched++;
  const kind = dctx.candidates[teacherIndex][0];
  branchStats.branchedByKind[kind] = (branchStats.branchedByKind[kind] ?? 0) + 1;
  const ds = decisionScore(opts, dctx.state.players.filter((p) => p.alive && !p.isNeutral).length);
  const m = actions.length;
  const plan = gumbelSchedule(m, opts.copies > 0 ? opts.copies : opts.options * ds.rollouts);
  const total = plan.reduce((a, r) => a + r.copies, 0);
  const seeds = Array.from({ length: total }, () => Math.floor(dctx.random() * 0xffffffff) >>> 0);
  const zeroScore = (): Score => ({ score: 0, armies: 0, income: 0, territories: 0, cards: 0, continents: 0, won: 0, lost: 0 });
  const sums = actions.map(zeroScore);
  const count = new Array<number>(m).fill(0);
  const dead = new Array<boolean>(m).fill(false);
  const copyScores: { score: number; gap: number }[][] = actions.map(() => []);
  const play = (o: number) => {
    if (dead[o]) return;
    const seed = seeds[count[o]];
    const copy: GameState = { ...dctx.state, rngState: seed, deck: shuffle(createRng(seed ^ 0x5bd1e995), dctx.state.deck) };
    let after: GameState;
    try {
      after = applyAction(copy, dctx.me, actions[o]).state;
    } catch {
      dead[o] = true;
      return;
    }
    const player = rolloutNet ? rolloutPlayer(teacher, rolloutNet, dctx.me) : null;
    const r = rollout(after, ds.horizon, player ? player.pick : teacher, seededRandom(seed));
    branchStats.simulations++;
    branchStats.simulatedMoves += r.moves;
    const sc = positionScore(r.state, dctx.me, opts.weights, ds.mode, opts);
    if (player) copyScores[o].push({ score: sc.score, gap: player.gap });
    for (const k of Object.keys(sums[o]) as (keyof Score)[]) sums[o][k] += sc[k];
    count[o]++;
  };
  const mean = (o: number) => (dead[o] ? -Infinity : sums[o].score / count[o]);
  const priority = (o: number) => {
    const most = Math.max(...count);
    return key(kept[o]) + (GUMBEL_C_VISIT + most) * GUMBEL_C_SCALE * mean(o);
  };
  let live = [...Array(m).keys()];
  for (let r = 0; r < plan.length; r++) {
    for (const o of live) for (let c = 0; c < plan[r].copies; c++) play(o);
    if (r === plan.length - 1) break;
    const others = live.filter((o) => o !== 0);
    others.sort((a, b) => {
      const pa = priority(a);
      const pb = priority(b);
      return pb > pa ? 1 : pb < pa ? -1 : a - b;
    });
    live = [0, ...others.slice(0, plan[r + 1].size - 1).sort((a, b) => a - b)];
  }
  let best = live[0];
  for (const o of live) if (priority(o) > priority(best)) best = o;
  if (best !== 0 && mean(best) - mean(0) < opts.margin) best = 0;
  if (best !== 0) {
    branchStats.changed++;
    branchStats.changedByKind[kind] = (branchStats.changedByKind[kind] ?? 0) + 1;
  }
  branchStats.gain += mean(best) - mean(0);
  if (TRACE) {
    const line: Record<string, unknown> = {
      game: dctx.state.id, turn: dctx.state.turnNumber, seat: dctx.seat, options: kept, means: kept.map((_, o) => mean(o)), copies: count, best,
    };
    if (rolloutNet) {
      line.scores = copyScores.map((o) => o.map((c) => c.score));
      line.gaps = copyScores.map((o) => o.map((c) => (Number.isFinite(c.gap) ? c.gap : null)));
    }
    appendFileSync(TRACE, JSON.stringify(line) + '\n');
  }
  for (const k of Object.keys(branchStats.chosen) as (keyof Score)[]) branchStats.chosen[k] += sums[best][k] / count[best];
  return actions[best];
}

export function branchAgent(
  id: string,
  teacher: StepPick,
  ranker: NetScorer | null,
  opts: BranchOptions = DEFAULT_BRANCH,
  valuer: NetScorer | null = null,
  rolloutNet: RolloutNet | null = null,
  fog: FogSearch | null = null,
  stylePicks: Record<string, StepPick> | null = null,
): Agent {
  if (opts.root === 'gumbel' && opts.valueWeight > 0) throw new Error('branch: the Gumbel root does not blend the value head (valueWeight must be 0)');
  if (opts.root === 'gumbel' && opts.incumbent === 'net') throw new Error("branch: incumbent 'net' needs the 'top' root");
  const mix: StyleMix | null = parseStyles(opts.styles);
  if (mix) {
    if (opts.root !== 'top') throw new Error("branch: styles need the 'top' root");
    if (!rolloutNet) throw new Error('branch: styles need a rollout network (DELOVE_BRANCH_ROLLOUT)');
    for (const n of mix.names) if (n !== 'net' && !stylePicks?.[n]) throw new Error(`branch: no teacher for style ${n}`);
  }
  return {
    id,
    choose(dctx) {
      if (dctx.candidates.length === 0) return null;
      const base: StepContext = { ...dctx, fortifyFrom: null };
      branchStats.decisions++;
      const fogged = fog !== null && !!dctx.state.options.fogOfWar;
      const lead = fogged ? fog.anchor : teacher;
      const teacherIndex = lead(base);
      if (!isImportant(dctx) || opts.skip.includes(dctx.candidates[teacherIndex][0])) return completeAction(base, teacherIndex, lead);
      if (opts.root === 'gumbel' && !fogged) return gumbelRoot(dctx, base, teacherIndex, teacher, ranker, opts, rolloutNet);

      const logits = ranker ? ranker.score(base).logits : null;
      const order: number[] = [];
      if (opts.incumbent === 'net' && logits && !fogged) {
        let top = 0;
        for (let i = 1; i < logits.length; i++) if (logits[i] > logits[top]) top = i;
        order.push(top);
      }
      if (!order.includes(teacherIndex)) order.push(teacherIndex);
      if (fogged) {
        const t = teacher(base);
        if (!order.includes(t)) order.push(t);
      }
      if (logits) {
        const ranked = [...logits.keys()].sort((a, b) => logits[b] - logits[a]);
        for (const i of ranked) if (order.length < opts.options && !order.includes(i)) order.push(i);
      } else {
        for (let i = 0; i < dctx.candidates.length && order.length < opts.options; i++) if (!order.includes(i)) order.push(i);
      }
      const actions: Action[] = [];
      const keys = new Set<string>();
      for (const i of order) {
        const a = completeAction(base, i, lead);
        const k = JSON.stringify(a);
        if (!keys.has(k)) (keys.add(k), actions.push(a));
      }
      if (actions.length === 1) return actions[0];

      branchStats.branched++;
      const kind = dctx.candidates[teacherIndex][0];
      branchStats.branchedByKind[kind] = (branchStats.branchedByKind[kind] ?? 0) + 1;
      const ds = decisionScore(opts, dctx.state.players.filter((p) => p.alive && !p.isNeutral).length);
      const seeds = Array.from({ length: fogged ? Math.max(ds.rollouts, fog.samples) : ds.rollouts }, () => Math.floor(dctx.random() * 0xffffffff) >>> 0);
      const boards = fogged ? seeds.map((seed) => fog.sample(dctx.state, dctx.me, seededRandom(seed ^ 0x2545f491))) : null;
      const useValue = opts.valueWeight > 0 && valuer !== null;
      const ids = seatOrder(dctx.state);
      const ends: { option: number; state: GameState }[] = [];
      const copies: { score: number; gap: number }[][] = [];
      const results: { mean: number; parts: Score }[] = actions.map((action, option) => {
        const parts: Score = { score: 0, armies: 0, income: 0, territories: 0, cards: 0, continents: 0, won: 0, lost: 0 };
        const mine: { score: number; gap: number }[] = [];
        copies.push(mine);
        for (const [n, seed] of seeds.entries()) {
          const copy: GameState = boards
            ? { ...boards[n], rngState: seed }
            : { ...dctx.state, rngState: seed, deck: shuffle(createRng(seed ^ 0x5bd1e995), dctx.state.deck) };
          let after: GameState;
          try {
            after = applyAction(copy, dctx.me, action).state;
          } catch {
            parts.score = -Infinity;
            break;
          }
          const player = mix
            ? stylePlayer(copyStyles(seed, ids.length, ids.indexOf(dctx.me), mix), ids, rolloutNet!, stylePicks!)
            : rolloutNet
              ? rolloutPlayer(teacher, rolloutNet, dctx.me)
              : null;
          const r = rollout(after, ds.horizon, player ? player.pick : teacher, seededRandom(seed));
          branchStats.simulations++;
          branchStats.simulatedMoves += r.moves;
          const sc = positionScore(r.state, dctx.me, opts.weights, ds.mode, opts);
          if (player) mine.push({ score: sc.score, gap: player.gap });
          for (const k of Object.keys(parts) as (keyof Score)[]) parts[k] += sc[k];
          if (useValue) ends.push({ option, state: r.state });
        }
        for (const k of Object.keys(parts) as (keyof Score)[]) parts[k] /= seeds.length;
        return { mean: parts.score, parts };
      });
      if (useValue) {
        const open = ends.filter((e) => e.state.phase !== 'finished');
        const traits = makeTraits();
        const v = valuer!.values(
          open.map((e) => encodeDecision(decisionInput(e.state, seatOrder(e.state), dctx.me, traits, END_ONLY))),
          dctx.state.options.map,
        );
        const sum = new Array<number>(actions.length).fill(0);
        let j = 0;
        for (const e of ends) sum[e.option] += e.state.phase === 'finished' ? (e.state.winner === dctx.me ? 1 : 0) : v[j++];
        results.forEach((r, i) => {
          if (Number.isFinite(r.mean)) r.mean = (1 - opts.valueWeight) * r.mean + (opts.valueWeight * sum[i]) / seeds.length;
        });
      }
      let best = 0;
      for (let i = 1; i < results.length; i++) if (results[i].mean > results[best].mean) best = i;
      if (best !== 0 && results[best].mean - results[0].mean < opts.margin) best = 0;
      if (best !== 0) {
        branchStats.changed++;
        branchStats.changedByKind[kind] = (branchStats.changedByKind[kind] ?? 0) + 1;
      }
      branchStats.gain += results[best].mean - results[0].mean;
      if (TRACE) {
        const options = order.slice(0, actions.length);
        const line: Record<string, unknown> = { game: dctx.state.id, turn: dctx.state.turnNumber, seat: dctx.seat, options, means: results.map((r) => r.mean), best };
        if (rolloutNet) {
          line.scores = copies.map((o) => o.map((c) => c.score));
          line.gaps = copies.map((o) => o.map((c) => (Number.isFinite(c.gap) ? c.gap : null)));
        }
        if (mix) line.styles = seeds.map((seed) => copyStyles(seed, ids.length, ids.indexOf(dctx.me), mix));
        appendFileSync(TRACE, JSON.stringify(line) + '\n');
      }
      for (const k of Object.keys(branchStats.chosen) as (keyof Score)[]) branchStats.chosen[k] += results[best].parts[k];
      return actions[best];
    },
  };
}

export type { Candidate };
