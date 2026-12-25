import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { GameOptions } from '@risk/engine';
import type { Agent } from './agents.js';
import { playGame, type GameConfig, type GameResult, type Seat } from './game.js';
import { foggedAgent } from './seat-view.js';
import { JsonlWriter, writeLogMeta } from './log.js';
import { gameSeed } from './seed.js';

export interface BatchConfig {
  games: number;
  seed: number;
  startIndex?: number;
  seats: (i: number) => Seat[];
  seedOf?: (i: number) => number;
  options?: Partial<GameOptions>;
  stage?: { alive: number; agents: Agent[] };
  start?: (i: number, seed: number) => GameConfig['start'];
  maxTurns?: number;
  onIllegal?: 'throw' | 'surrender';
  logDir?: string;
  gzip?: boolean;
  onGame?: (result: GameResult, i: number) => void;
}

export type GameSummary = Omit<GameResult, 'records'> & { index: number; ms: number };

export async function runBatch(cfg: BatchConfig): Promise<GameSummary[]> {
  const first = cfg.startIndex ?? 0;
  const last = first + cfg.games - 1;
  const seedOf = cfg.seedOf ?? ((i: number) => gameSeed(cfg.seed, i));
  let decisions: JsonlWriter | null = null;
  let games: JsonlWriter | null = null;
  if (cfg.logDir) {
    mkdirSync(cfg.logDir, { recursive: true });
    writeLogMeta(cfg.logDir);
    const range = `${first}-${last}`;
    decisions = new JsonlWriter(join(cfg.logDir, `decisions-${range}.jsonl${cfg.gzip === false ? '' : '.gz'}`));
    games = new JsonlWriter(join(cfg.logDir, `games-${range}.jsonl`));
  }

  const out: GameSummary[] = [];
  try {
    for (let i = first; i <= last; i++) {
      const t0 = performance.now();
      const seed = seedOf(i);
      const result = playGame({
        id: `g${i}`,
        seed,
        seats: cfg.seats(i).map((s) => ({ ...s, agent: foggedAgent(s.agent) })),
        ...(cfg.stage ? { stage: { ...cfg.stage, agents: cfg.stage.agents.map(foggedAgent), rotate: i } } : {}),
        ...(cfg.start ? { start: cfg.start(i, seed) } : {}),
        options: cfg.options,
        maxTurns: cfg.maxTurns,
        onIllegal: cfg.onIllegal,
        record: decisions !== null,
      });
      const { records, ...rest } = result;
      const summary: GameSummary = { index: i, ...rest, ms: Math.round(performance.now() - t0) };
      if (decisions && records) await decisions.write(records);
      if (games) await games.write([summary]);
      out.push(summary);
      cfg.onGame?.(result, i);
    }
  } finally {
    await decisions?.close();
    await games?.close();
  }
  return out;
}
