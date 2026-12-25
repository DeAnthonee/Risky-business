import { getMap, type GameView, type PlayerId, type TerritoryId } from '@risk/engine';

export interface SeatIntel {
  recentAttackers?: { id: PlayerId; round: number; territories: TerritoryId[]; brokeBonus: string | null }[];
  estimateArmies?: (pid: PlayerId) => number;
  lastSeen?: (pid: PlayerId) => { territory: TerritoryId; round: number; armies: number }[];
}

export interface NaturalEnemy {
  id: PlayerId;
  name: string;
  ours: number;
  total: number;
}

export function naturalEnemies(view: GameView, me: PlayerId): NaturalEnemy[] {
  const map = getMap(view.options.map);
  const blizzards = new Set(view.blizzards ?? []);
  const out: NaturalEnemy[] = [];
  for (const p of view.players) {
    if (!p.alive || p.isNeutral || p.id === me) continue;
    const theirs = map.territoryIds.filter((t) => !view.territories[t]?.hidden && view.territories[t]?.owner === p.id);
    if (theirs.length < 2) continue;
    const foreign = new Set<TerritoryId>();
    for (const t of theirs) for (const n of map.adjacency[t] ?? []) {
      const s = view.territories[n];
      if (!s || s.hidden || blizzards.has(n) || s.owner === p.id) continue;
      foreign.add(n);
    }
    const ours = [...foreign].filter((n) => view.territories[n]?.owner === me).length;
    if (ours >= 1 && foreign.size > 0 && ours / foreign.size >= 0.8) out.push({ id: p.id, name: p.name, ours, total: foreign.size });
  }
  return out;
}

export interface Sweep {
  owner: PlayerId;
  ownerName: string;
  continent: string;
  continentName: string;
  bonus: number;
  territories: TerritoryId[];
  thin: number;
  cost: number;
  capacity: number;
}

export function sweepOpportunities(view: GameView, me: PlayerId): Sweep[] {
  const map = getMap(view.options.map);
  const blizzards = new Set(view.blizzards ?? []);
  const income = view.players.find((p) => p.id === me)?.income?.total ?? 3;
  const out: Sweep[] = [];
  for (const c of map.continents) {
    const terrs = c.territories.filter((t) => !blizzards.has(t));
    if (terrs.length < 2) continue;
    const seen = terrs.filter((t) => !view.territories[t]?.hidden);
    if (seen.length < Math.ceil(terrs.length * 0.8)) continue;
    const owners = new Set(seen.map((t) => view.territories[t]?.owner));
    if (owners.size !== 1) continue;
    const owner = [...owners][0];
    if (!owner || owner === me) continue;
    const rival = view.players.find((p) => p.id === owner);
    if (!rival || !rival.alive || rival.isNeutral) continue;
    const thin = seen.filter((t) => (view.territories[t]?.armies ?? 0) <= 2).length;
    if (thin < Math.ceil(seen.length * 0.6)) continue;
    const launch = map.territoryIds.filter((t) => view.territories[t]?.owner === me && (map.adjacency[t] ?? []).some((n) => terrs.includes(n)));
    if (!launch.length) continue;
    const cost = Math.ceil(seen.reduce((s, t) => s + (view.territories[t]?.armies ?? 1) * 1.2 + 1, 0));
    const capacity = launch.reduce((s, t) => s + Math.max(0, (view.territories[t]?.armies ?? 1) - 1), 0) + income * 2;
    if (cost > capacity) continue;
    out.push({ owner, ownerName: rival.name, continent: c.id, continentName: c.name, bonus: c.bonus, territories: terrs, thin, cost, capacity });
  }
  return out.sort((a, b) => b.bonus - a.bonus || a.cost - b.cost);
}

export function likelyRegion(view: GameView, territories: TerritoryId[]): string | null {
  const map = getMap(view.options.map);
  const counts = new Map<string, number>();
  for (const t of territories) {
    const c = map.territoryById[t]?.continent;
    if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  let best: string | null = null;
  let n = 0;
  for (const [c, k] of counts) if (k > n) ((best = c), (n = k));
  return best;
}

export function otherFront(view: GameView, me: PlayerId, rival: PlayerId, plan: { target?: PlayerId | null; focus?: string | null }): string | null {
  if (naturalEnemies(view, me).some((e) => e.id === rival)) return null;
  const name = (id: PlayerId) => view.players.find((p) => p.id === id)?.name ?? id;
  if (plan.target && plan.target !== rival && view.players.some((p) => p.id === plan.target && p.alive)) return `the front with ${name(plan.target)}`;
  if (plan.focus) {
    const map = getMap(view.options.map);
    const terrs = map.continentById[plan.focus]?.territories ?? (map.isTerritory(plan.focus) ? [plan.focus] : []);
    const owners = terrs.map((t) => view.territories[t]).filter((s) => s && !s.hidden && s.owner && s.owner !== me).map((s) => s!.owner);
    if (terrs.length && owners.filter((o) => o === rival).length * 2 <= owners.length) {
      return `the ${map.continentById[plan.focus]?.name ?? map.territoryById[plan.focus]?.name ?? plan.focus} front`;
    }
  }
  return null;
}

export interface Pocket {
  owner: PlayerId;
  ownerName: string;
  territories: TerritoryId[];
  armies: number;
}

export function pockets(view: GameView, me: PlayerId): Pocket[] {
  const map = getMap(view.options.map);
  const blizzards = new Set(view.blizzards ?? []);
  const seen = new Set<TerritoryId>();
  const out: Pocket[] = [];
  for (const start of map.territoryIds) {
    const s = view.territories[start];
    if (seen.has(start) || !s || s.hidden || !s.owner || s.owner === me || blizzards.has(start)) continue;
    const owner = s.owner;
    const group: TerritoryId[] = [];
    const queue = [start];
    seen.add(start);
    let enclosed = true;
    while (queue.length) {
      const t = queue.pop()!;
      group.push(t);
      for (const n of map.adjacency[t] ?? []) {
        if (blizzards.has(n)) continue;
        const ns = view.territories[n];
        if (!ns || ns.hidden) { enclosed = false; continue; }
        if (ns.owner === me) continue;
        if (ns.owner === owner) {
          if (!seen.has(n)) { seen.add(n); queue.push(n); }
        } else enclosed = false;
      }
    }
    if (!enclosed || group.length > 4) continue;
    const rival = view.players.find((p) => p.id === owner);
    if (!rival || rival.isNeutral) continue;
    out.push({ owner, ownerName: rival.name, territories: group, armies: group.reduce((n, t) => n + (view.territories[t]?.armies ?? 0), 0) });
  }
  return out.sort((a, b) => a.armies - b.armies);
}
