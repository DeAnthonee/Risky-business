import { RiskHttpError, type RiskApi } from '@risk/mcp';

export interface RetryOptions {
  attempts?: number;
  baseMs?: number;
  maxMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  log?: (line: string) => void;
}

const SAFE = new Set([
  'rules',
  'map',
  'listGames',
  'getGame',
  'wait',
  'events',
  'chat',
  'leave',
  'closeGame',
  'listCharacters',
  'getCharacter',
  'characterHistory',
  'modelInfo',
  'characterMemory',
  'readDiary',
  'listTournaments',
  'nextTournament',
  'getTournament',
  'waitTournament',
]);

export function isTransient(e: unknown): boolean {
  if (e instanceof RiskHttpError) return e.status >= 500 || e.status === 429 || e.status === 408;
  return e instanceof Error;
}

export function backoffMs(n: number, base = 1000, max = 20_000, random: () => number = Math.random): number {
  return Math.round(Math.min(max, base * 2 ** n) * (0.75 + 0.5 * random()));
}

export function withRetry(api: RiskApi, o: RetryOptions = {}): RiskApi {
  const attempts = o.attempts ?? 4;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return new Proxy(api, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || typeof value !== 'function' || !SAFE.has(prop)) return typeof value === 'function' ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        for (let n = 0; ; n++) {
          try {
            return await value.apply(target, args);
          } catch (e) {
            if (n + 1 >= attempts || !isTransient(e)) throw e;
            const wait = backoffMs(n, o.baseMs, o.maxMs, o.random);
            o.log?.(`${prop} failed (${e instanceof Error ? e.message : String(e)}); retrying in ${(wait / 1000).toFixed(1)} s`);
            await sleep(wait);
          }
        }
      };
    },
  });
}
