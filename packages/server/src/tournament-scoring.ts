import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const ROUND_POINTS = 3;
export const FINAL_PLACE_POINTS = 2;
export const CHAMPION_BONUS = 6;
export const TABLE_WIN_POINTS = 2;
export const DECIDED_WIN_POINTS = 1;
export const KILL_POINTS = 1;

export interface ScoredBracket {
  id: string;
  name: string;
  format?: string;
  nested?: { style?: string };
  entrants: { id: string; name: string; isBot: boolean; kind?: string; playerKey?: string; rosterId?: string; model?: string }[];
  rounds: {
    matches: {
      entrants: string[];
      winner: string | null;
      status: 'playing' | 'finished' | 'bye' | 'abandoned' | 'decided';
      decided?: boolean;
      order?: string[];
      kills?: Record<string, number>;
      stats?: Record<string, { lost: number; destroyed: number; conquests: number; peak: number; turns: number }>;
    }[];
  }[];
  champion: string | null;
}

export interface TournamentEntrantResult {
  key: string;
  name: string;
  bot: boolean;
  kind?: 'zerg' | 'bot';
  round: number;
  final: { place: number; of: number } | null;
  champion: boolean;
  tablesWon: number;
  kills: number;
  placementPoints: number;
  tablePoints: number;
  points: number;
  fun?: FunStats;
  model?: string;
}

export interface FunStats {
  tables: number;
  lost: number;
  destroyed: number;
  conquests: number;
  peak: number;
  worstLoss: number;
  longest: number;
  rounds: number;
}

export interface TournamentResult {
  tournamentId: string;
  name: string;
  format: string;
  style?: string;
  rounds: number;
  finishedAt: number;
  entrants: TournamentEntrantResult[];
}

export interface TournamentRow {
  key: string;
  name: string;
  rank: number;
  points: number;
  tournaments: number;
  championships: number;
  finals: number;
  tablesWon: number;
  kills: number;
  bestFinish: string;
  model?: string;
}

export function placementPoints(rounds: number, round: number, final: { place: number; of: number } | null, champion: boolean): number {
  if (!final || round < rounds) return ROUND_POINTS * (round - 1);
  return ROUND_POINTS * (rounds - 1) + FINAL_PLACE_POINTS * (final.of - final.place) + (champion ? CHAMPION_BONUS : 0);
}

export function entrantKey(e: { name: string; isBot: boolean; playerKey?: string; rosterId?: string }): string {
  if (e.rosterId && !e.isBot) return `roster:${e.rosterId}`;
  if (e.playerKey && !e.isBot) return `key:${e.playerKey}`;
  return `${e.isBot ? 'bot' : 'player'}:${e.name.trim().toLowerCase()}`;
}

export function scoreTournament(t: ScoredBracket, finishedAt = Date.now()): TournamentResult | null {
  const L = t.rounds.length;
  if (!L) return null;
  const entrants: TournamentEntrantResult[] = t.entrants.map((e) => {
    let round = 0;
    let final: TournamentEntrantResult['final'] = null;
    let tablesWon = 0;
    let tablePoints = 0;
    let kills = 0;
    const fun: FunStats = { tables: 0, lost: 0, destroyed: 0, conquests: 0, peak: 0, worstLoss: 0, longest: 0, rounds: 0 };
    t.rounds.forEach((r, i) => {
      const m = r.matches.find((x) => x.entrants.includes(e.id));
      if (!m) return;
      round = i + 1;
      kills += m.kills?.[e.id] ?? 0;
      const st = m.stats?.[e.id];
      if (m.status !== 'bye') fun.tables++;
      if (st) {
        fun.lost += st.lost;
        fun.destroyed += st.destroyed;
        fun.conquests += st.conquests;
        fun.peak = Math.max(fun.peak, st.peak);
        fun.worstLoss = Math.max(fun.worstLoss, st.lost);
        fun.longest = Math.max(fun.longest, st.turns);
      }
      if ((m.status === 'finished' || m.status === 'decided') && m.winner === e.id) {
        tablesWon++;
        tablePoints += m.status === 'decided' || m.decided ? DECIDED_WIN_POINTS : TABLE_WIN_POINTS;
      }
      if (i === L - 1) {
        const order = m.order ?? (m.winner ? [m.winner, ...m.entrants.filter((x) => x !== m.winner)] : m.entrants);
        const at = order.indexOf(e.id);
        final = { place: at < 0 ? m.entrants.length : at + 1, of: m.entrants.length };
      }
    });
    const champion = t.champion === e.id;
    fun.rounds = champion ? L : Math.max(0, round - 1);
    const place = placementPoints(L, round, final, champion);
    return {
      key: entrantKey(e),
      name: e.name,
      bot: e.isBot,
      ...(e.isBot ? { kind: e.kind === 'zerg' ? ('zerg' as const) : ('bot' as const) } : {}),
      round,
      final,
      champion,
      tablesWon,
      kills,
      placementPoints: place,
      tablePoints,
      points: place + tablePoints + kills * KILL_POINTS,
      fun,
      ...(e.model ? { model: e.model } : {}),
    };
  });
  const style = t.nested?.style ?? 'classic';
  return { tournamentId: t.id, name: t.name, format: t.format ?? 'knockout', style, rounds: L, finishedAt, entrants };
}

function finishText(r: TournamentEntrantResult): string {
  if (r.champion) return 'champion';
  if (r.final) return `${ordinal(r.final.place)} in the final`;
  return `out in round ${r.round}`;
}

function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${s}`;
}

function finishRank(r: TournamentEntrantResult): number {
  if (r.champion) return 1_000_000;
  if (r.final) return 10_000 - r.final.place;
  return r.round;
}

export function isBotResult(e: Pick<TournamentEntrantResult, 'key'> & { bot?: boolean }): boolean {
  return e.bot ?? e.key.startsWith('bot:');
}

export function styleOfResult(t: Pick<TournamentResult, 'style'>): string {
  return t.style ?? 'classic';
}

export function rankTournaments(results: readonly TournamentResult[], style?: string): TournamentRow[] {
  const rows = new Map<string, TournamentRow & { best: number }>();
  for (const t of results) {
    if (style !== undefined && styleOfResult(t) !== style) continue;
    for (const e of t.entrants) {
      if (isBotResult(e)) continue;
      const row = rows.get(e.key) ?? { key: e.key, name: e.name, rank: 0, points: 0, tournaments: 0, championships: 0, finals: 0, tablesWon: 0, kills: 0, bestFinish: '', best: -1 };
      row.name = e.name;
      if (e.model) row.model = e.model;
      row.points += e.points;
      row.tournaments++;
      row.championships += Number(e.champion);
      row.finals += Number(!!e.final);
      row.tablesWon += e.tablesWon;
      row.kills += e.kills;
      if (finishRank(e) > row.best) {
        row.best = finishRank(e);
        row.bestFinish = finishText(e);
      }
      rows.set(e.key, row);
    }
  }
  return [...rows.values()]
    .sort((a, b) => b.points - a.points || b.championships - a.championships || b.finals - a.finals || b.kills - a.kills || a.key.localeCompare(b.key))
    .map(({ best: _best, ...row }, i) => ({ ...row, rank: i + 1 }));
}

export class TournamentRankings {
  private results: TournamentResult[] = [];
  private ids = new Set<string>();

  constructor(private file: string | null) {
    if (!file || !existsSync(file)) return;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!Array.isArray(data)) throw new Error('not a list of tournaments');
      for (const r of data) {
        if (r && typeof r.tournamentId === 'string' && Array.isArray(r.entrants) && !this.ids.has(r.tournamentId)) {
          this.results.push(r);
          this.ids.add(r.tournamentId);
        }
      }
    } catch (e) {
      console.error(`tournament rankings: could not read ${file} (${(e as Error).message}); moved to ${file}.corrupt`);
      try { renameSync(file, `${file}.corrupt`); } catch {}
    }
  }

  record(bracket: ScoredBracket, finishedAt = Date.now()): boolean {
    if (this.ids.has(bracket.id)) return false;
    const result = scoreTournament(bracket, finishedAt);
    if (!result || result.entrants.length < 2) return false;
    this.results.push(result);
    this.ids.add(result.tournamentId);
    this.save();
    return true;
  }

  has(tournamentId: string): boolean { return this.ids.has(tournamentId); }
  result(tournamentId: string): TournamentResult | null { return this.results.find((r) => r.tournamentId === tournamentId) ?? null; }
  rows(style?: string): TournamentRow[] { return rankTournaments(this.results, style); }
  modelOf(key: string): string | undefined {
    for (let i = this.results.length - 1; i >= 0; i--) {
      const e = this.results[i].entrants.find((x) => x.key === key && x.model);
      if (e) return e.model;
    }
    return undefined;
  }
  houseBots(): HouseBots { return houseBotStats(this.results); }

  profile(key: string, name: string): TournamentRow & { results: { tournamentId: string; name: string; finish: string; points: number }[] } {
    const row = this.rows().find((r) => r.key === key) ?? { key, name, rank: 0, points: 0, tournaments: 0, championships: 0, finals: 0, tablesWon: 0, kills: 0, bestFinish: '' };
    const results = this.results.flatMap((t) => t.entrants.filter((e) => e.key === key && !isBotResult(e)).map((e) => ({ tournamentId: t.tournamentId, name: t.name, finish: finishText(e), points: e.points })));
    return { ...row, results };
  }

  private save() {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.results), 'utf8');
      renameSync(`${this.file}.tmp`, this.file);
    } catch (e) {
      console.error(`tournament rankings: could not save ${this.file}: ${(e as Error).message}`);
    }
  }
}

export interface HouseRecord {
  name: string;
  value: number;
  tournament: string;
}

export interface HouseGroup {
  bots: number;
  entries: number;
  tables: number;
  tablesWon: number;
  kills: number;
  knockedOut: number;
  championships: number;
  finals: number;
  armiesLost: number;
  armiesDestroyed: number;
  conquests: number;
  roundsSurvived: number;
  best: { name: string; finish: string; tournament: string } | null;
  records: {
    mostKills: HouseRecord | null;
    deepestRun: HouseRecord | null;
    mostArmiesLost: HouseRecord | null;
    longestSurvival: HouseRecord | null;
    biggestArmy: HouseRecord | null;
    mostConquests: HouseRecord | null;
  };
}

export interface HouseBots {
  bots: HouseGroup;
  zergs: HouseGroup;
}

function emptyGroup(): HouseGroup {
  return {
    bots: 0, entries: 0, tables: 0, tablesWon: 0, kills: 0, knockedOut: 0, championships: 0, finals: 0,
    armiesLost: 0, armiesDestroyed: 0, conquests: 0, roundsSurvived: 0, best: null,
    records: { mostKills: null, deepestRun: null, mostArmiesLost: null, longestSurvival: null, biggestArmy: null, mostConquests: null },
  };
}

export function houseBotStats(results: readonly TournamentResult[]): HouseBots {
  const out: HouseBots = { bots: emptyGroup(), zergs: emptyGroup() };
  const names = { bots: new Set<string>(), zergs: new Set<string>() };
  const best = { bots: -1, zergs: -1 };
  const keep = (g: HouseGroup, k: keyof HouseGroup['records'], name: string, value: number, tournament: string) => {
    const r = g.records[k];
    if (value > 0 && (!r || value > r.value)) g.records[k] = { name, value, tournament };
  };
  for (const t of results) {
    for (const e of t.entrants) {
      if (!isBotResult(e)) continue;
      const which = e.kind === 'zerg' ? 'zergs' : 'bots';
      const g = out[which];
      names[which].add(e.key);
      g.entries++;
      g.tablesWon += e.tablesWon;
      g.kills += e.kills;
      g.knockedOut += Number(!e.champion);
      g.championships += Number(e.champion);
      g.finals += Number(!!e.final);
      if (e.fun) {
        g.tables += e.fun.tables;
        g.armiesLost += e.fun.lost;
        g.armiesDestroyed += e.fun.destroyed;
        g.conquests += e.fun.conquests;
        g.roundsSurvived += e.fun.rounds ?? 0;
        keep(g, 'deepestRun', e.name, e.fun.rounds ?? 0, t.name);
        keep(g, 'mostArmiesLost', e.name, e.fun.worstLoss, t.name);
        keep(g, 'longestSurvival', e.name, e.fun.longest, t.name);
        keep(g, 'biggestArmy', e.name, e.fun.peak, t.name);
        keep(g, 'mostConquests', e.name, e.fun.conquests, t.name);
      }
      keep(g, 'mostKills', e.name, e.kills, t.name);
      if (finishRank(e) > best[which]) {
        best[which] = finishRank(e);
        g.best = { name: e.name, finish: finishText(e), tournament: t.name };
      }
    }
  }
  out.bots.bots = names.bots.size;
  out.zergs.bots = names.zergs.size;
  return out;
}
