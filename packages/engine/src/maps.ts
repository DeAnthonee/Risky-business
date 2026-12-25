import classicJson from './generated/classic.json' with { type: 'json' };
import worldJson from './generated/world.json' with { type: 'json' };
import worldLargeJson from './generated/world_large.json' with { type: 'json' };
import europeJson from './generated/europe.json' with { type: 'json' };
import europeAdvancedJson from './generated/europe_advanced.json' with { type: 'json' };
import europeClassicJson from './generated/europe_classic.json' with { type: 'json' };
import greaterEuropeJson from './generated/greater_europe.json' with { type: 'json' };
import usaJson from './generated/usa.json' with { type: 'json' };
import asiaJson from './generated/asia.json' with { type: 'json' };
import fantasyJson from './generated/fantasy.json' with { type: 'json' };
import skirmishJson from './generated/skirmish.json' with { type: 'json' };
import bohemiaJson from './generated/bohemia.json' with { type: 'json' };
import nineRealmsJson from './generated/nine_realms.json' with { type: 'json' };
import hexworldJson from './generated/hexworld.json' with { type: 'json' };
import megaEarthJson from './generated/mega_earth.json' with { type: 'json' };
import { RuleError } from './types.js';
import { generateFromId, looksLikeGenId, parseGenId, type GenMapId } from './procgen.js';

export type MapId = 'classic' | 'world' | 'world_large' | 'europe' | 'europe_advanced' | 'greater_europe' | 'europe_classic' | 'usa' | 'asia' | 'fantasy' | 'skirmish' | 'bohemia' | 'nine_realms' | 'hexworld' | 'mega_earth';
export const MAP_IDS: MapId[] = ['classic', 'world', 'world_large', 'europe', 'greater_europe', 'europe_classic', 'usa', 'asia', 'fantasy', 'skirmish', 'bohemia', 'nine_realms', 'hexworld'];
export const LEGACY_MAP_IDS: MapId[] = ['europe_advanced'];
export const TOURNAMENT_MAP_IDS: MapId[] = ['mega_earth'];

export interface TerritoryDef {
  id: string;
  name: string;
  continent: string;
  x: number;
  y: number;
  path: string;
  bbox: [number, number, number, number];
}

export interface ContinentDef {
  id: string;
  name: string;
  bonus: number;
  territories: string[];
  outline: string;
  labelX?: number;
  labelY?: number;
}

export interface ZoneDef {
  id: string;
  name: string;
  tier: 'micro' | 'section' | 'continent';
  bonus: number;
  territories: string[];
  parent?: string;
  outline: string;
}

export interface SeaLink {
  a: string;
  b: string;
  wrap: boolean;
}

export interface MapDef {
  id: MapId | GenMapId;
  name: string;
  maxPlayers: number;
  viewBox: [number, number];
  territories: TerritoryDef[];
  territoryIds: string[];
  territoryById: Record<string, TerritoryDef>;
  continents: ContinentDef[];
  continentById: Record<string, ContinentDef>;
  zones: ZoneDef[];
  zoneById: Record<string, ZoneDef>;
  adjacency: Record<string, string[]>;
  edges: [string, string][];
  seaLinks: SeaLink[];
  poleRings?: { rings: number; territories: Record<string, number[]> };
  isAdjacent(a: string, b: string): boolean;
  isTerritory(id: string): boolean;
  startingArmies(players: number): number;
}

interface RawMap {
  id: string;
  name: string;
  maxPlayers: number;
  viewBox: number[];
  territories: TerritoryDef[];
  continents: ContinentDef[];
  zones?: ZoneDef[];
  edges: string[][];
  seaLinks: SeaLink[];
  poleRings?: { rings: number; territories: Record<string, number[]> };
}

export type StartingArmiesRule = { table: Record<number, number> } | { classicScaled: true } | { perTerritory: number; min: number; max: number };

export const CLASSIC_STARTING_ARMIES: Record<number, number> = { 2: 40, 3: 35, 4: 30, 5: 25, 6: 20 };

export const STARTING_ARMIES: Record<MapId, StartingArmiesRule> = {
  classic: { table: CLASSIC_STARTING_ARMIES },
  world: { classicScaled: true },
  world_large: { classicScaled: true },
  europe: { classicScaled: true },
  europe_advanced: { classicScaled: true },
  greater_europe: { classicScaled: true },
  europe_classic: { classicScaled: true },
  usa: { classicScaled: true },
  asia: { classicScaled: true },
  fantasy: { classicScaled: true },
  skirmish: { classicScaled: true },
  bohemia: { classicScaled: true },
  nine_realms: { classicScaled: true },
  hexworld: { classicScaled: true },
  mega_earth: { classicScaled: true },
};

export function classicScaledArmies(territoryCount: number, players: number): number {
  const scale = territoryCount / 42;
  const scaled = players <= 6 ? Math.round(CLASSIC_STARTING_ARMIES[players] * scale) : Math.round((120 * scale) / players);
  const dealt = Math.ceil(territoryCount / (players === 2 ? 3 : players));
  return Math.max(scaled, Math.ceil(dealt * 1.5));
}

function startingArmiesFor(rule: StartingArmiesRule, territoryCount: number, maxPlayers: number) {
  return (players: number): number => {
    if (!Number.isInteger(players) || players < 2 || players > maxPlayers) throw new RuleError(`This map supports 2-${maxPlayers} players`);
    if ('table' in rule) {
      const n = rule.table[players];
      if (!n) throw new RuleError(`No starting armies defined for ${players} players on this map`);
      return n;
    }
    if ('classicScaled' in rule) return classicScaledArmies(territoryCount, players);
    return Math.max(rule.min, Math.min(rule.max, Math.round((territoryCount * rule.perTerritory) / players)));
  };
}

function wrap(raw: RawMap, rule: StartingArmiesRule = STARTING_ARMIES[raw.id as MapId]): MapDef {
  const territoryIds = raw.territories.map((t) => t.id);
  const territoryById = Object.fromEntries(raw.territories.map((t) => [t.id, t]));
  const adjacency: Record<string, string[]> = Object.fromEntries(territoryIds.map((t) => [t, [] as string[]]));
  const edges = raw.edges as [string, string][];
  for (const [a, b] of edges) {
    if (!adjacency[a] || !adjacency[b]) throw new Error(`Map ${raw.id}: bad edge ${a}-${b}`);
    adjacency[a].push(b);
    adjacency[b].push(a);
  }
  return {
    id: raw.id as MapId | GenMapId,
    name: raw.name,
    maxPlayers: raw.maxPlayers,
    viewBox: [raw.viewBox[0], raw.viewBox[1]],
    territories: raw.territories,
    territoryIds,
    territoryById,
    continents: raw.continents,
    continentById: Object.fromEntries(raw.continents.map((c) => [c.id, c])),
    zones: raw.zones ?? [],
    zoneById: Object.fromEntries((raw.zones ?? []).map((z) => [z.id, z])),
    adjacency,
    edges,
    seaLinks: raw.seaLinks,
    ...(raw.poleRings ? { poleRings: raw.poleRings } : {}),
    isAdjacent: (a, b) => adjacency[a]?.includes(b) ?? false,
    isTerritory: (t) => t in territoryById,
    startingArmies: startingArmiesFor(rule, territoryIds.length, raw.maxPlayers),
  };
}

export const MAPS: Record<MapId, MapDef> = {
  classic: wrap(classicJson as RawMap),
  world: wrap(worldJson as RawMap),
  world_large: wrap(worldLargeJson as RawMap),
  europe: wrap(europeJson as RawMap),
  europe_advanced: wrap(europeAdvancedJson as RawMap),
  greater_europe: wrap(greaterEuropeJson as RawMap),
  europe_classic: wrap(europeClassicJson as RawMap),
  usa: wrap(usaJson as RawMap),
  asia: wrap(asiaJson as RawMap),
  fantasy: wrap(fantasyJson as RawMap),
  skirmish: wrap(skirmishJson as RawMap),
  bohemia: wrap(bohemiaJson as RawMap),
  nine_realms: wrap(nineRealmsJson as RawMap),
  hexworld: wrap(hexworldJson as RawMap),
  mega_earth: wrap(megaEarthJson as unknown as RawMap),
};

const GENERATED = new Map<string, MapDef>();
const GENERATED_CACHE = 64;

export function getMap(id: string | undefined): MapDef {
  const m = MAPS[(id ?? 'classic') as MapId];
  if (m) return m;
  if (looksLikeGenId(id)) {
    let g = GENERATED.get(id);
    if (g) GENERATED.delete(id);
    else g = wrap(generateFromId(id), { classicScaled: true });
    GENERATED.set(id, g);
    if (GENERATED.size > GENERATED_CACHE) GENERATED.delete(GENERATED.keys().next().value!);
    return g;
  }
  throw new RuleError(`Unknown map "${id}"`);
}

export function isMapId(id: unknown): id is MapId | GenMapId {
  if (typeof id !== 'string') return false;
  if (id in MAPS) return true;
  if (!looksLikeGenId(id)) return false;
  try {
    parseGenId(id);
    return true;
  } catch {
    return false;
  }
}

export const CLASSIC = MAPS.classic;
export const TERRITORIES = CLASSIC.territories;
export const TERRITORY_IDS = CLASSIC.territoryIds;
export const TERRITORY_BY_ID = CLASSIC.territoryById;
export const CONTINENTS = CLASSIC.continents;
export const CONTINENT_BY_ID = CLASSIC.continentById;
export const ADJACENCY = CLASSIC.adjacency;
export const EDGE_LIST: ReadonlyArray<readonly [string, string]> = CLASSIC.edges;
export const isAdjacent = CLASSIC.isAdjacent;
export const isTerritory = CLASSIC.isTerritory;
