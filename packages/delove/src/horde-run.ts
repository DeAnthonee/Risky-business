import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { GameOptions, ZergParams } from '@risk/engine';
import { makeZergAgent, resolveAgent } from '@risk/selfplay';
import { playHordeGame, type HordeGame, type HordeTable } from './horde.js';

export interface HordeJob {
  agent: string;
  filler: string;
  zerg: string;
  zergParams?: ZergParams;
  games: { table: HordeTable; seed: number; shift: number }[];
  options: Partial<GameOptions>;
  maxTurns: number;
}

export function runHordeJob(job: HordeJob): HordeGame[] {
  const agent = resolveAgent(job.agent);
  const filler = resolveAgent(job.filler);
  const zerg = job.zergParams ? makeZergAgent(job.zerg, job.zergParams) : resolveAgent(job.zerg);
  return job.games.map((g) => playHordeGame(agent, filler, g.table, g.seed, g.shift, job.options, job.maxTurns, zerg));
}

export async function runHordeParallel(job: HordeJob, procs: number): Promise<HordeGame[]> {
  if (procs <= 1) return runHordeJob(job);
  const chunks: HordeJob[] = Array.from({ length: procs }, () => ({ ...job, games: [] }));
  job.games.forEach((g, i) => chunks[i % procs].games.push(g));
  const results = await Promise.all(
    chunks.map(
      (chunk) =>
        new Promise<HordeGame[]>((resolve, reject) => {
          const w = new Worker(new URL(import.meta.url), { workerData: chunk });
          w.once('message', (games: HordeGame[]) => void w.terminate().then(() => resolve(games)));
          w.once('error', reject);
        }),
    ),
  );
  const out: HordeGame[] = new Array(job.games.length);
  results.forEach((r, c) => r.forEach((g, k) => (out[k * procs + c] = g)));
  return out;
}

if (!isMainThread && workerData && (workerData as HordeJob).games) parentPort!.postMessage(runHordeJob(workerData as HordeJob));
