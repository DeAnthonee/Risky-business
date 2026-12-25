import { getMap, MAP_IDS, type GameOptions } from '@risk/engine';
import type { SeatSpec } from './setup.js';

export const DEFAULT_OPTIONS: Omit<GameOptions, 'map' | 'maxPlayers'> = {
  autoSetup: true,
  randomDeal: true,
  setupBatch: 1,
  cardValues: 'progressive',
  fogOfWar: true,
  blizzards: 8,
  neutrals: 0,
  neutralArmies: 2,
  spectatorChat: true,
  firstRoundBonus: true,
  balancedBlitz: true,
  capitals: true,
  chooseCapitals: true,
  fortifyMode: 'connected',
  turnTimer: 'off',
  turnTimerSeconds: 15,
};

export const RANDOM_MIN_PLAYERS = 5;
export const RANDOM_MAX_PLAYERS = 10;

export function mapMaxPlayers(id: string): number {
  return getMap(id).maxPlayers;
}

export function rotationMaps(seatCount: number): GameOptions['map'][] {
  return MAP_IDS.filter((id) => id !== 'skirmish' && mapMaxPlayers(id) >= seatCount);
}

export type MapChoice = 'rotate' | 'random' | GameOptions['map'];

export function pickMap(choice: MapChoice, seatCount: number, index: number, random: () => number = Math.random, exclude?: GameOptions['map']): GameOptions['map'] {
  if (choice !== 'rotate' && choice !== 'random') {
    if (!isKnownMap(choice)) throw new Error(`Unknown map "${choice}"`);
    return choice;
  }
  const pool = rotationMaps(seatCount);
  if (pool.length === 0) throw new Error(`No map fits ${seatCount} players`);
  if (choice === 'rotate') return pool[index % pool.length];
  const eligible = pool.length > 1 && exclude ? pool.filter((m) => m !== exclude) : pool;
  return eligible[Math.floor(random() * eligible.length) % eligible.length];
}

function isKnownMap(id: string): boolean {
  try {
    getMap(id);
    return true;
  } catch {
    return false;
  }
}

export interface RosterEntry {
  id: string;
  name: string;
}

export type PlayerCount = 'random' | number;

export function pickLineup(o: {
  map: MapChoice;
  players: PlayerCount;
  roster: readonly RosterEntry[];
  index: number;
  random?: () => number;
  excludeMap?: GameOptions['map'];
}): { map: GameOptions['map']; seats: SeatSpec[] } {
  const random = o.random ?? Math.random;
  const R = o.roster.length;
  if (R < 2) throw new Error(`Need at least 2 characters in the roster (found ${R})`);
  const fixed = o.players === 'random' ? null : o.players;
  if (fixed !== null && (!Number.isInteger(fixed) || fixed < 2 || fixed > R)) throw new Error(`--players must be 2 to ${R} (the roster has ${R} characters), got ${fixed}`);
  const lo = fixed ?? Math.min(RANDOM_MIN_PLAYERS, R);

  const map = pickMap(o.map, lo, o.index, random, o.excludeMap);
  const cap = mapMaxPlayers(map);
  if (fixed !== null && fixed > cap) throw new Error(`${map} seats at most ${cap} players, got ${fixed}`);
  const hi = Math.min(RANDOM_MAX_PLAYERS, R, cap);
  if (hi < lo) throw new Error(`${map} cannot seat ${lo} players`);
  const count = fixed ?? lo + Math.min(hi - lo, Math.floor(random() * (hi - lo + 1)));

  const used = new Set<string>();
  const seats = shuffled(o.roster, random)
    .slice(0, count)
    .map((c) => {
      let name = c.name.trim() || c.id.split('/').pop()!;
      for (let n = 2; used.has(name.toLowerCase()); n++) name = `${c.name} ${n}`;
      used.add(name.toLowerCase());
      return c.id ? { name, characterId: c.id } : { name };
    });
  return { map, seats };
}

export function gameOptions(seatCount: number, map: GameOptions['map'], overrides: Partial<GameOptions> = {}, random: () => number = Math.random, cardModes: readonly GameOptions['cardValues'][] = ['progressive', 'fixed', 'exponential']): Partial<GameOptions> {
  if (!cardModes.length) throw new Error('Server advertises no supported card mode');
  if (overrides.cardValues && !cardModes.includes(overrides.cardValues)) throw new Error(`Server does not support ${overrides.cardValues} cards yet`);
  const randomized: Partial<GameOptions> = {
    blizzards: random() < 0.5 ? 8 : 0,
    capitals: random() < 0.5,
    fogOfWar: random() < 0.5,
    cardValues: cardModes[Math.min(cardModes.length - 1, Math.floor(random() * cardModes.length))],
  };
  return { ...DEFAULT_OPTIONS, ...randomized, maxPlayers: Math.max(2, seatCount), ...overrides, map: overrides.map ?? map };
}

export function shuffled<T>(items: readonly T[], random: () => number = Math.random): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
