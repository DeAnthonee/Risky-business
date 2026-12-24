import { readFileSync } from 'node:fs';
import { gameSeed, mixSeed, seededRandom } from '@risk/selfplay';

export interface LeagueMember {
  id: string;
  kind: string;
  elo?: number;
  active?: boolean;
}

export interface League {
  v: 1;
  main: string;
  mainElo?: number;
  members: LeagueMember[];
  pfsp: { curve: 'hard' | 'variance' | 'even'; power?: number };
  exploiterShare?: number;
  splitGames?: number;
}

export function loadLeague(path: string): League {
  const l = JSON.parse(readFileSync(path, 'utf8')) as League;
  if (l.v !== 1) throw new Error(`${path}: unsupported league version ${l.v}`);
  return l;
}

export function winChance(mainElo: number, memberElo: number): number {
  return 1 / (1 + 10 ** ((memberElo - mainElo) / 400));
}

export function pfspWeight(p: number, curve: League['pfsp']['curve'], power = 2): number {
  if (curve === 'even') return 1;
  if (curve === 'variance') return p * (1 - p);
  return (1 - p) ** power;
}

export function kindWeights(league: League, kind: string): { id: string; w: number }[] {
  const main = league.mainElo ?? 0;
  const members = league.members.filter((m) => m.kind === kind && m.active !== false);
  const ws = members.map((m) => ({ id: m.id, w: pfspWeight(winChance(main, m.elo ?? main), league.pfsp.curve, league.pfsp.power) }));
  const floor = 0.02 * Math.max(...ws.map((x) => x.w), 0);
  const total = ws.reduce((a, x) => a + Math.max(x.w, floor), 0);
  return ws.map((x) => ({ id: x.id, w: total > 0 ? Math.max(x.w, floor) / total : 1 / ws.length }));
}

function pick(ws: { id: string; w: number }[], r: number): string {
  let acc = 0;
  for (const x of ws) if ((acc += x.w) > r) return x.id;
  return ws[ws.length - 1].id;
}

export function sampleSeat(league: League, token: string, random: () => number): string {
  const kind = token === '@league' ? 'snapshot' : token.slice('@league:'.length);
  if (kind === 'snapshot') {
    const exploiters = kindWeights(league, 'exploiter');
    if (exploiters.length && random() < (league.exploiterShare ?? 0.15)) return pick(exploiters, random());
  }
  const ws = kindWeights(league, kind);
  if (!ws.length) throw new Error(`the league has no active member of kind "${kind}" for ${token}`);
  return pick(ws, random());
}

const hashLine = (s: string) => [...s].reduce((h, c) => mixSeed(h, c.charCodeAt(0)), 0x1ea9);

export function expandJobs(text: string, league: League, seed: number): string {
  const split = league.splitGames ?? 250;
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('@league')) {
      out.push(raw);
      continue;
    }
    const m = /^(\S+)\s+(\d+)\s+(\S+)(?:\s+(\d+))?(?:\s+(.*))?$/.exec(line);
    if (!m) throw new Error(`cannot read jobs line: ${line}`);
    const [, name, total, agents, start, options] = m;
    const seats = agents.split(',');
    const random = seededRandom(gameSeed(seed, hashLine(line)));
    out.push(`# ${line}`);
    for (let g = 0, k = 0; g < +total; g += split, k++) {
      const n = Math.min(split, +total - g);
      const filled = seats.map((s) => (s.startsWith('@league') ? sampleSeat(league, s, random) : s));
      out.push(`${name}-l${k} ${n} ${filled.join(',')} ${(+(start ?? 0)) + g}${options ? ` ${options}` : ''}`);
    }
  }
  return out.join('\n');
}

export function leagueMix(expanded: string, league: League): Record<string, number> {
  const ids = new Set(league.members.map((m) => m.id));
  const mix: Record<string, number> = {};
  for (const line of expanded.split(/\r?\n/)) {
    const m = /^(\S+)\s+(\d+)\s+(\S+)/.exec(line.trim());
    if (!m || line.trim().startsWith('#')) continue;
    for (const s of m[3].split(',')) if (ids.has(s)) mix[s] = (mix[s] ?? 0) + +m[2];
  }
  return mix;
}

export function withRatings(league: League, ratings: Record<string, { elo: number }>): League {
  const main = ratings[league.main]?.elo;
  if (main === undefined) throw new Error(`the scorecard has no rating for the league's main version ${league.main}`);
  return {
    ...league,
    mainElo: 0,
    members: league.members.map((m) => (ratings[m.id] ? { ...m, elo: ratings[m.id].elo - main } : m)),
  };
}
