import { getMap, type MapDef } from './maps.js';
import { armiesOf, continentsOf, controlsContinent, isBlizzard, legalMoves, reinforcementsFor, territoriesOf, zonesOf, type LegalMoves } from './engine.js';
import type { Card, GameEvent, GameState, Player, PlayerId, ReinforcementBreakdown, TerritoryId, TerritoryState } from './types.js';
import type { AnyGameEvent } from './stall.js';

export function visibleTerritories(territories: Record<TerritoryId, { owner: PlayerId | null }>, playerId: PlayerId, map: MapDef): Set<TerritoryId> {
  const seen = new Set<TerritoryId>();
  for (const t of map.territoryIds) {
    if (territories[t]?.owner !== playerId) continue;
    seen.add(t);
    for (const n of map.adjacency[t]) seen.add(n);
  }
  return seen;
}

export function fogTerritories(territories: Record<TerritoryId, TerritoryState>, visible: Set<TerritoryId>): Record<TerritoryId, TerritoryState> {
  const out: Record<TerritoryId, TerritoryState> = {};
  for (const [t, ts] of Object.entries(territories)) out[t] = visible.has(t) ? ts : { owner: null, armies: 0, hidden: true };
  return out;
}

function eventTerritories(e: GameEvent): TerritoryId[] {
  switch (e.type) {
    case 'placed':
      return [e.territory];
    case 'battle':
    case 'conquered':
    case 'moved':
      return [e.from, e.to];
    case 'capital_captured':
    case 'capital_chosen':
      return [e.territory];
    default:
      return [];
  }
}

function eventPlayers(e: GameEvent): PlayerId[] {
  switch (e.type) {
    case 'placed':
    case 'traded':
    case 'card_drawn':
    case 'turn_ended':
    case 'conquered':
    case 'moved':
    case 'capital_captured':
    case 'capital_chosen':
      return [e.player];
    case 'battle':
      return [e.attacker, e.defender];
    case 'cards_taken':
      return [e.player, e.from];
    case 'eliminated':
      return e.by ? [e.player, e.by] : [e.player];
    default:
      return [];
  }
}

function foggedFor(state: GameState, viewer: PlayerId | null): boolean {
  if (!state.options.fogOfWar || state.fogLifted || !viewer || state.phase === 'finished') return false;
  const p = state.players.find((x) => x.id === viewer);
  return !!p && p.alive;
}

export function redactEvents(state: GameState, viewer: PlayerId | null, events: GameEvent[]): GameEvent[] {
  if (!foggedFor(state, viewer)) return events;
  viewer = viewer!;
  const map = getMap(state.options.map);
  const visible = visibleTerritories(state.territories, viewer, map);
  return events.map((e) => {
    if (e.type === 'turn_started' && e.player !== viewer && !territoriesOf(state, e.player).every((t) => visible.has(t))) {
      return {
        ...e,
        reinforcements: {
          territories: 0,
          fromTerritories: 0,
          continents: [],
          capitals: 0,
          fromCapitals: 0,
          ...(e.reinforcements.fromTurnOrder !== undefined ? { fromTurnOrder: e.reinforcements.fromTurnOrder } : {}),
          total: e.reinforcements.total,
          hidden: true,
        },
      };
    }
    const se = e as AnyGameEvent;
    if (se.type === 'storm') return { ...se, losses: Object.fromEntries(Object.entries(se.losses).filter(([t]) => visible.has(t))) } as unknown as GameEvent;
        if (e.type === 'capitals_assigned') return { type: 'capitals_assigned', capitals: Object.fromEntries(Object.entries(e.capitals).filter(([, t]) => visible.has(t))) };
    if (eventPlayers(e).includes(viewer)) return e;
    if (e.type === 'traded') return { type: 'fogged', kind: e.type };
    const ts = eventTerritories(e);
    if (ts.length === 0) return e;
    return ts.some((t) => visible.has(t)) ? e : { type: 'fogged', kind: e.type };
  });
}

export function boardFor(state: GameState, viewer: PlayerId | null): Record<TerritoryId, TerritoryState> {
  if (!foggedFor(state, viewer)) return state.territories;
  const territories = fogTerritories(state.territories, visibleTerritories(state.territories, viewer!, getMap(state.options.map)));
  for (const t of state.blizzards ?? []) territories[t] = { owner: null, armies: 0 };
  return territories;
}

export interface PlayerView extends Omit<Player, 'cards'> {
  cards: Card[] | null;
  cardCount: number;
  territoryCount: number | null;
  armyCount: number | null;
  continents: string[];
  zones?: string[];
  income: ReinforcementBreakdown | null;
  agent?: string;
}

export interface GameView extends Omit<GameState, 'players' | 'deck' | 'discard' | 'rngState' | 'seed'> {
  players: PlayerView[];
  deckSize: number;
  discardSize: number;
  you: PlayerId | null;
  legal: LegalMoves | null;
  continentOwners: Record<string, PlayerId | null>;
}

export interface BoardStats {
  seats: Map<PlayerId, { territories: TerritoryId[]; armies: number; continents: { id: string; territories: TerritoryId[] }[]; zones: { id: string; territories: TerritoryId[] }[]; income: ReinforcementBreakdown | null }>;
  continentOwners: Record<string, PlayerId | null>;
}

export function boardStats(state: GameState): BoardStats {
  const seats: BoardStats['seats'] = new Map();
  const hasZones = getMap(state.options.map).zones.length > 0;
  for (const p of state.players) {
    seats.set(p.id, {
      territories: territoriesOf(state, p.id),
      armies: armiesOf(state, p.id),
      continents: continentsOf(state, p.id),
      zones: hasZones ? zonesOf(state, p.id) : [],
      income: p.isNeutral ? null : reinforcementsFor(state, p.id),
    });
  }
  const continentOwners: Record<string, PlayerId | null> = {};
  for (const c of getMap(state.options.map).continents) {
    const first = c.territories.find((t) => !isBlizzard(state, t));
    const owner = first ? state.territories[first].owner : null;
    continentOwners[c.id] = owner && controlsContinent(state, c.territories, owner) ? owner : null;
  }
  return { seats, continentOwners };
}

export function viewFor(state: GameState, viewer: PlayerId | null, stats: BoardStats = boardStats(state)): GameView {
  const map = getMap(state.options.map);
  const fogged = foggedFor(state, viewer);
  const visible = fogged ? visibleTerritories(state.territories, viewer!, map) : null;
  const seesAllOf = (pid: PlayerId) => !visible || pid === viewer || stats.seats.get(pid)!.territories.every((t) => visible.has(t));
  const continentVisible = (territories: TerritoryId[]) => !visible || territories.every((t) => isBlizzard(state, t) || visible.has(t));
  const players: PlayerView[] = state.players.map((p) => {
    const open = seesAllOf(p.id);
    const seat = stats.seats.get(p.id)!;
    const rawIncome = seat.income;
    return {
      ...p,
      tradesMade: p.tradesMade ?? 0,
      cards: viewer === null || p.id === viewer ? p.cards : null,
      cardCount: p.cards.length,
      territoryCount: open ? seat.territories.length : null,
      armyCount: open ? seat.armies : null,
      continents: seat.continents
        .filter((c) => open || continentVisible(c.territories))
        .map((c) => c.id),
      ...(map.zones.length ? { zones: seat.zones.filter((z) => open || continentVisible(z.territories)).map((z) => z.id) } : {}),
      income: !rawIncome
        ? null
        : open
          ? { ...rawIncome, continents: rawIncome.continents.map((c) => ({ ...c })) }
          : {
              territories: 0,
              fromTerritories: 0,
              continents: [],
              capitals: 0,
              fromCapitals: 0,
              total: rawIncome.total,
              hidden: true,
            },
      armiesToPlace: open ? p.armiesToPlace : 0,
    };
  });
  const continentOwners: Record<string, PlayerId | null> = {};
  for (const c of map.continents) continentOwners[c.id] = stats.continentOwners[c.id] && continentVisible(c.territories) ? stats.continentOwners[c.id] : null;
  const { deck, discard, rngState, seed, players: _p, ...rest } = state;
  const territories = boardFor(state, viewer);
  const capitals = fogged ? Object.fromEntries(Object.entries(state.capitals).filter(([, t]) => !territories[t].hidden)) : state.capitals;
  const pc = state.pendingConquest;
  const pendingConquest = fogged && pc && state.currentPlayer !== viewer && (territories[pc.from]?.hidden || territories[pc.to]?.hidden) ? null : pc;
  return {
    ...rest,
    pendingConquest,
    territories,
    capitals,
    players,
    deckSize: deck.length,
    discardSize: discard.length,
    you: viewer,
    legal: viewer ? legalMoves(state, viewer) : null,
    continentOwners,
  };
}

