import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GameOptions } from '@risk/engine';
import type { Agent } from './agents.js';
import type { GameResult, Seat } from './game.js';
import { runBatch } from './runner.js';
import { gameSeed } from './seed.js';
import type { Traits } from './traits.js';

export interface MatchConfig {
  candidate: Agent;
  best: Agent;
  games?: number;
  seed: number;
  players?: number;
  options?: Partial<GameOptions>;
  maxTurns?: number;
  traits?: Partial<Traits>;
  logDir?: string;
  onGame?: (result: GameResult, i: number) => void;
}

export interface MatchResult {
  candidate: string;
  best: string;
  games: number;
  wins: number;
  losses: number;
  draws: number;
  score: number;
  scoreLow: number;
  scoreHigh: number;
  elo: number;
  eloLow: number;
  eloHigh: number;
  turnLimit: number;
  meanTurns: number;
  points?: number;
  bestPoints?: number;
  pointsDiff?: number;
  meanPlacement?: number;
  killsPerGame?: number;
  pairPointsDiff?: number[];
}

export function matchSeats(i: number, players: number, candidate: Agent, best: Agent, traits?: Partial<Traits>): Seat[] {
  return Array.from({ length: players }, (_, s) => ({ agent: (s + i) % 2 === 0 ? candidate : best, traits }));
}

export function candidateScore(winner: number | null, i: number): number {
  if (winner === null) return 0.5;
  return (winner + i) % 2 === 0 ? 1 : 0;
}

const MAX_ELO = 800;

export function eloFromScore(s: number): number {
  if (s <= 0) return -MAX_ELO;
  if (s >= 1) return MAX_ELO;
  return Math.max(-MAX_ELO, Math.min(MAX_ELO, 400 * Math.log10(s / (1 - s))));
}

export function summarizeMatch(candidate: string, best: string, scores: number[], turns: number[], turnLimit: number, pairSize = 1): MatchResult {
  const n = scores.length;
  const mean = n ? scores.reduce((a, b) => a + b, 0) / n : 0.5;
  const units: number[] = [];
  for (let i = 0; i < n; i += pairSize) {
    const group = scores.slice(i, i + pairSize);
    units.push(group.reduce((a, b) => a + b, 0) / group.length);
  }
  const u = units.length;
  const variance = u > 1 ? units.reduce((a, s) => a + (s - mean) ** 2, 0) / (u - 1) : 0.25;
  const se = Math.sqrt(Math.max(variance, 0.09 / pairSize) / Math.max(u, 1));
  const lo = Math.max(0, mean - 1.96 * se);
  const hi = Math.min(1, mean + 1.96 * se);
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return {
    candidate,
    best,
    games: n,
    wins: scores.filter((s) => s === 1).length,
    losses: scores.filter((s) => s === 0).length,
    draws: scores.filter((s) => s === 0.5).length,
    score: r(mean),
    scoreLow: r(lo),
    scoreHigh: r(hi),
    elo: Math.round(eloFromScore(mean)),
    eloLow: Math.round(eloFromScore(lo)),
    eloHigh: Math.round(eloFromScore(hi)),
    turnLimit,
    meanTurns: n ? Math.round((turns.reduce((a, b) => a + b, 0) / n) * 10) / 10 : 0,
  };
}

export async function runMatch(cfg: MatchConfig): Promise<MatchResult> {
  const games = Math.ceil((cfg.games ?? 200) / 2) * 2;
  const players = cfg.players ?? 2;
  const scores: number[] = [];
  const turns: number[] = [];
  let turnLimit = 0;
  const pts = { cand: 0, best: 0, candSeats: 0, bestSeats: 0, place: 0, kills: 0 };
  const gameDiff: number[] = [];
  await runBatch({
    games,
    seed: cfg.seed,
    seedOf: (i) => gameSeed(cfg.seed, Math.floor(i / 2)),
    seats: (i) => matchSeats(i, players, cfg.candidate, cfg.best, cfg.traits),
    options: cfg.options,
    maxTurns: cfg.maxTurns,
    onIllegal: 'surrender',
    logDir: cfg.logDir,
    onGame: (result, i) => {
      scores.push(candidateScore(result.winner, i));
      turns.push(result.turns);
      if (result.winner === null) turnLimit++;
      const g = { cand: 0, best: 0, candSeats: 0, bestSeats: 0 };
      result.points.forEach((p, s) => {
        if ((s + i) % 2 === 0) (pts.cand += p, pts.candSeats++, (pts.place += result.placement[s]), (pts.kills += result.kills[s]), (g.cand += p), g.candSeats++);
        else (pts.best += p), pts.bestSeats++, (g.best += p), g.bestSeats++;
      });
      gameDiff[i] = g.cand / Math.max(1, g.candSeats) - g.best / Math.max(1, g.bestSeats);
      cfg.onGame?.(result, i);
    },
  });
  const r2 = (x: number) => Math.round(x * 1000) / 1000;
  const points = r2(pts.cand / Math.max(1, pts.candSeats));
  const bestPoints = r2(pts.best / Math.max(1, pts.bestSeats));
  return {
    ...summarizeMatch(cfg.candidate.id, cfg.best.id, scores, turns, turnLimit, 2),
    points,
    bestPoints,
    pointsDiff: r2(points - bestPoints),
    meanPlacement: r2(pts.place / Math.max(1, pts.candSeats)),
    killsPerGame: r2(pts.kills / Math.max(1, pts.candSeats)),
    pairPointsDiff: Array.from({ length: games / 2 }, (_, k) => r2((gameDiff[2 * k] + gameDiff[2 * k + 1]) / 2)),
  };
}

export interface PromotionRule {
  minGames: number;
  threshold: number;
}

export const DEFAULT_PROMOTION: PromotionRule = { minGames: 200, threshold: 0.55 };

export function promotionDecision(r: MatchResult, rule: PromotionRule = DEFAULT_PROMOTION): { promote: boolean; reason: string } {
  if (r.games < rule.minGames) return { promote: false, reason: `only ${r.games} games (need ${rule.minGames})` };
  if (r.score < rule.threshold) return { promote: false, reason: `score ${r.score} below ${rule.threshold}` };
  if (r.scoreLow <= 0.5) return { promote: false, reason: `95% interval reaches ${r.scoreLow}, not clearly better than 0.5` };
  return { promote: true, reason: `score ${r.score} (95% ${r.scoreLow}-${r.scoreHigh}, ${r.elo >= 0 ? '+' : ''}${r.elo} Elo) over ${r.games} games` };
}

export interface LadderEntry {
  elo: number;
  games: number;
}

export interface LadderFile {
  v: 1;
  best: string | null;
  ratings: Record<string, LadderEntry>;
  history: (MatchResult & { at: string; promoted: boolean; reason: string })[];
}

export const BASE_ELO = 1000;

export function emptyLadder(): LadderFile {
  return { v: 1, best: null, ratings: {}, history: [] };
}

export function loadLadder(path: string): LadderFile {
  if (!existsSync(path)) return emptyLadder();
  const l = JSON.parse(readFileSync(path, 'utf8')) as LadderFile;
  if (l.v !== 1) throw new Error(`${path}: unsupported ladder version ${l.v}`);
  return l;
}

export function saveLadder(path: string, ladder: LadderFile): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(ladder, null, 2) + '\n');
  renameSync(tmp, path);
}

export function recordMatch(ladder: LadderFile, r: MatchResult, decision: { promote: boolean; reason: string }, at = new Date()): LadderFile {
  const next: LadderFile = structuredClone(ladder);
  if (next.best === null) {
    next.best = r.best;
    next.ratings[r.best] ??= { elo: BASE_ELO, games: 0 };
  }
  if (next.best !== r.best) throw new Error(`Match was against ${r.best} but the ladder's best is ${next.best}`);
  if (r.candidate === r.best) throw new Error(`Candidate ${r.candidate} is already the best version`);
  const bestEntry = next.ratings[r.best];
  bestEntry.games += r.games;
  const prev = next.ratings[r.candidate];
  next.ratings[r.candidate] = { elo: bestEntry.elo + r.elo, games: (prev?.games ?? 0) + r.games };
  if (decision.promote) next.best = r.candidate;
  next.history.push({ ...r, at: at.toISOString(), promoted: decision.promote, reason: decision.reason });
  return next;
}
