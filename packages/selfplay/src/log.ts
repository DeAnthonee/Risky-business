import { createWriteStream, mkdirSync, writeFileSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { createGzip, type Gzip } from 'node:zlib';
import { getMap, MAP_IDS, NEUTRAL_ID, reinforcementsFor, type CardKind, type GameOptions, type GameState, type Phase } from '@risk/engine';
import { CANDIDATE_KINDS, territoryIndex, type Candidate } from './actions.js';
import { TRAIT_KEYS } from './traits.js';

export const LOG_VERSION = 3;
export const READABLE_LOG_VERSIONS: readonly number[] = [2, 3];
export const OWNER_NONE = -1;
export const OWNER_NEUTRAL = -2;
export const PHASES: Phase[] = ['lobby', 'setup', 'capitals', 'reinforce', 'attack', 'fortify', 'finished'];
export const CARD_KINDS: CardKind[] = ['infantry', 'cavalry', 'artillery', 'wild'];
export const RULE_KEYS = ['capitals', 'fixedCards', 'adjacentFortify', 'fogOfWar', 'balancedBlitz', 'exponentialCards'] as const;

export function encodeRules(o: GameOptions): number[] {
  const flags: Record<(typeof RULE_KEYS)[number], boolean> = {
    capitals: o.capitals,
    fixedCards: o.cardValues === 'fixed',
    exponentialCards: o.cardValues === 'exponential',
    adjacentFortify: o.fortifyMode === 'adjacent',
    fogOfWar: o.fogOfWar,
    balancedBlitz: o.balancedBlitz,
  };
  return RULE_KEYS.map((k) => (flags[k] ? 1 : 0));
}

export interface EncodedState {
  owner: number[];
  armies: number[];
  seats: [number, number, number, number][];
  hand: [number, number, number][];
  tradeCount: number;
  personalTrades?: number[];
  pending: [number, number, number, number] | null;
  capitals: number[];
  blizzards: number[];
  conquered: boolean;
  fortified: boolean;
  order: number[];
  fortifyFrom: number;
}

export interface DecisionRecord {
  v: number;
  game: string;
  seed: number;
  map: string;
  players: number;
  i: number;
  turn: number;
  round: number;
  phase: number;
  seat: number;
  agent: string;
  traits: number[];
  rules: number[];
  state: EncodedState;
  cands: Candidate[];
  choice: number;
  action?: unknown;
  outcome: Outcome;
}

export interface Outcome {
  winner: number | null;
  z: number;
  turns: number;
  reason: 'domination' | 'capitals' | 'turn_limit';
  placement?: number;
  kills?: number;
  points?: number;
}

export function seatOf(seats: string[], id: string | null): number {
  if (id === null) return OWNER_NONE;
  if (id === NEUTRAL_ID) return OWNER_NEUTRAL;
  return seats.indexOf(id);
}

export function encodeState(state: GameState, seats: string[], me: string, fortifyFrom = -1): EncodedState {
  const map = getMap(state.options.map);
  const idx = territoryIndex(map);
  const ti = (t: string) => idx.get(t)!;
  const player = state.players.find((p) => p.id === me)!;
  const pc = state.pendingConquest;
  return {
    owner: map.territoryIds.map((t) => seatOf(seats, state.territories[t].owner)),
    armies: map.territoryIds.map((t) => state.territories[t].armies),
    seats: seats.map((id) => {
      const p = state.players.find((x) => x.id === id)!;
      return [p.alive ? 1 : 0, p.cards.length, p.armiesToPlace, p.alive ? reinforcementsFor(state, id).total : 0];
    }),
    hand: player.cards.map((c) => [c.id, CARD_KINDS.indexOf(c.kind), c.territory === null ? -1 : ti(c.territory)]),
    tradeCount: state.tradeCount,
    personalTrades: seats.map(id => state.players.find(p => p.id === id)?.tradesMade ?? 0),
    pending: pc ? [ti(pc.from), ti(pc.to), pc.minArmies, pc.maxArmies] : null,
    capitals: seats.map((id) => (state.capitals[id] ? ti(state.capitals[id]) : -1)),
    blizzards: state.blizzards.map(ti),
    conquered: player.conqueredThisTurn,
    fortified: state.fortifiedThisTurn,
    order: state.turnOrder.map((id) => seats.indexOf(id)),
    fortifyFrom,
  };
}

export function logMeta() {
  return {
    v: LOG_VERSION,
    traitKeys: TRAIT_KEYS,
    phases: PHASES,
    cardKinds: CARD_KINDS,
    ownerCodes: { none: OWNER_NONE, neutral: OWNER_NEUTRAL, seat: '0..N-1 in seating order' },
    candidateKinds: CANDIDATE_KINDS,
    ruleKeys: RULE_KEYS,
    maps: Object.fromEntries(
      MAP_IDS.map((id) => {
        const map = getMap(id);
        const idx = territoryIndex(map);
        return [
          id,
          {
            territoryIds: map.territoryIds,
            adjacency: map.territoryIds.map((t) => map.adjacency[t].map((n) => idx.get(n)!)),
            continents: map.continents.map((c) => ({ id: c.id, bonus: c.bonus, territories: c.territories.map((t) => idx.get(t)!) })),
          },
        ];
      }),
    ),
  };
}

export function writeLogMeta(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(logMeta(), null, 1) + '\n');
}

export class JsonlWriter {
  private file: WriteStream;
  private gzip: Gzip | null;

  constructor(path: string) {
    this.file = createWriteStream(path);
    this.gzip = path.endsWith('.gz') ? createGzip() : null;
    if (this.gzip) this.gzip.pipe(this.file);
  }

  async write(records: unknown[]): Promise<void> {
    if (records.length === 0) return;
    const chunk = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const target = this.gzip ?? this.file;
    if (!target.write(chunk)) await new Promise<void>((resolve) => target.once('drain', () => resolve()));
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.file.once('finish', () => resolve());
      this.file.once('error', reject);
      if (this.gzip) this.gzip.end();
      else this.file.end();
    });
  }
}
