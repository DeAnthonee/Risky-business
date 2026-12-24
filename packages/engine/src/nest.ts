import { getMap, isMapId } from './maps.js';
import { defaultRegions, DEFAULT_TERRITORIES_PER_SEAT, genMapId, pickStartSpots } from './procgen.js';
import { RuleError } from './types.js';

export interface NestPlanOptions {
  minTable?: number;
  firstMinTable?: number;
  maxTable?: number;
  minFinal?: number;
  maxFinal?: number;
  prefer?: number;
  maxRounds?: number;
}

export interface NestTable {
  round: number;
  index: number;
  seats: number;
  zergs: number;
  parent: number | null;
  portal: number | null;
}

export interface NestPlan {
  players: number;
  zergs: number;
  finalSeats: number;
  rounds: NestTable[][];
}

function isBig(i: number, n: number, big: number): boolean {
  return Math.floor(((i + 1) * big) / n) > Math.floor((i * big) / n);
}

function seatPlan(seats: number, final: number, o: Required<NestPlanOptions>): { seats: number[]; cost: number } | null {
  if (seats === final) return { seats: [final], cost: 0 };
  let layer = new Map<number, { cost: number; path: number[] }>([[final, { cost: 0, path: [final] }]]);
  for (let round = 1; round < o.maxRounds; round++) {
    const next = new Map<number, { cost: number; path: number[] }>();
    for (const [above, v] of layer)
      for (let s = above * o.minTable; s <= Math.min(above * o.maxTable, seats); s++) {
        if (s === seats && s < above * o.firstMinTable) continue;
        const avg = s / above - o.prefer;
        const cost = v.cost + avg * avg;
        const old = next.get(s);
        if (!old || cost < old.cost) next.set(s, { cost, path: [...v.path, s] });
      }
    const hit = next.get(seats);
    if (hit) return { seats: hit.path.slice().reverse(), cost: hit.cost };
    if (!next.size) return null;
    layer = next;
  }
  return null;
}

export function planNest(players: number, options: NestPlanOptions = {}): NestPlan {
  const base = { minTable: 3, maxTable: 6, minFinal: 6, maxFinal: 10, prefer: 4, maxRounds: 8, ...options };
  const o: Required<NestPlanOptions> = { ...base, firstMinTable: options.firstMinTable ?? base.minTable };
  if (!Number.isInteger(players) || players < 2) throw new RuleError('A nested tournament needs at least 2 players');
  if (o.minTable < 2 || o.maxTable < o.minTable || o.minFinal < 2 || o.maxFinal < o.minFinal) throw new RuleError('Invalid table sizes');
  if (o.firstMinTable < o.minTable || o.firstMinTable > o.maxTable) throw new RuleError('Invalid first-round table size');
  for (let zergs = 0; zergs <= Math.max(o.minFinal, players * (o.maxTable - 1)); zergs++) {
    let best: { seats: number[]; cost: number; final: number } | null = null;
    for (let final = o.maxFinal; final >= o.minFinal; final--) {
      const p = seatPlan(players + zergs, final, o);
      if (p && (!best || p.seats.length < best.seats.length)) best = { ...p, final };
    }
    if (!best) continue;
    const S = best.seats;
    const rounds: NestTable[][] = S.map((seats, round) => {
      const rooms = round === S.length - 1 ? 1 : S[round + 1];
      const lo = Math.floor(seats / rooms);
      const big = seats - lo * rooms;
      return Array.from({ length: rooms }, (_, index) => ({ round, index, seats: lo + (isBig(index, rooms, big) ? 1 : 0), zergs: 0, parent: null, portal: null }));
    });
    for (let r = 0; r < rounds.length - 1; r++) {
      let child = 0;
      for (const parent of rounds[r + 1])
        for (let portal = 0; portal < parent.seats; portal++) {
          rounds[r][child].parent = parent.index;
          rounds[r][child].portal = portal;
          child++;
        }
    }
    const first = rounds[0];
    const each = Math.floor(zergs / first.length);
    const extra = zergs - each * first.length;
    first.forEach((t, i) => (t.zergs = each + (isBig(i, first.length, extra) ? 1 : 0)));
    return { players, zergs, finalSeats: best.final, rounds };
  }
  throw new RuleError(`Could not plan a nested tournament for ${players} players`);
}

export interface GenBoardOptions {
  territoriesPerSeat?: number;
  regions?: number;
  passes?: number;
}

export type NestBoard = { map: string; seats?: number } | { gen: GenBoardOptions & { seats: number } };

export interface NestNodeSpec {
  board: NestBoard;
  portals?: string[] | 'spots';
  inside?: NestChild | NestChild[];
}
export type NestChild = NestBoard | NestNodeSpec;

export interface NestSpec extends NestNodeSpec {
  v: 1;
  seed: number;
}

export interface NestNode {
  path: string;
  depth: number;
  map: string;
  seats: number;
  portals: string[];
  parent: number | null;
  portal: string | null;
}

export function nestSeed(rootSeed: number, path: string): number {
  let h = 0x811c9dc5 ^ (rootSeed >>> 0);
  h = Math.imul(h, 0x01000193) >>> 0;
  for (let i = 0; i < path.length; i++) {
    h ^= path.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const isNode = (c: NestChild): c is NestNodeSpec => 'board' in c;

export function resolveNest(spec: NestSpec): NestNode[] {
  if (spec.v !== 1) throw new RuleError(`Unknown nest version ${String(spec.v)}`);
  if (!Number.isInteger(spec.seed) || spec.seed < 0 || spec.seed > 0xffffffff) throw new RuleError('seed must be an integer 0-4294967295');
  const nodes: NestNode[] = [];
  const queue: Array<{ node: NestNodeSpec; path: string; depth: number; parent: number | null; portal: string | null }> = [{ node: spec, path: '', depth: 0, parent: null, portal: null }];
  for (let q = 0; q < queue.length; q++) {
    const { node, path, depth, parent, portal } = queue[q];
    if (depth > 6) throw new RuleError('Nested boards go at most 6 levels deep');
    const inside = node.inside;
    const children: NestChild[] | null = inside === undefined ? null : Array.isArray(inside) ? inside : null;
    const single = inside !== undefined && !Array.isArray(inside) ? inside : null;
    const map = boardId(node.board, nestSeed(spec.seed, path), inside !== undefined);
    const def = getMap(map);
    let portals: string[] = [];
    if (inside !== undefined) {
      const listed = Array.isArray(node.portals) ? node.portals.length : null;
      const wanted = children ? children.length : (listed ?? ('gen' in node.board ? node.board.gen.seats : (node.board.seats ?? def.maxPlayers)));
      if (node.portals === undefined || node.portals === 'spots') portals = pickStartSpots(def, wanted, nestSeed(spec.seed, `${path}#spots`));
      else {
        portals = node.portals;
        if (new Set(portals).size !== portals.length) throw new RuleError(`${map}: portals repeat`);
        for (const t of portals) if (!def.isTerritory(t)) throw new RuleError(`${map}: "${t}" is not a territory`);
      }
      if (portals.length !== wanted) throw new RuleError(`${map}: ${portals.length} portals for ${wanted} children`);
      if (portals.length < 2 || portals.length > def.maxPlayers) throw new RuleError(`${map}: a board with children seats 2-${def.maxPlayers}, not ${portals.length}`);
    }
    const seats = inside !== undefined ? portals.length : 'gen' in node.board ? node.board.gen.seats : (node.board.seats ?? def.maxPlayers);
    const index = nodes.length;
    nodes.push({ path, depth, map, seats, portals, parent, portal });
    portals.forEach((t, i) => {
      const child = children ? children[i] : single!;
      queue.push({ node: isNode(child) ? child : { board: child }, path: path ? `${path}/${t}` : t, depth: depth + 1, parent: index, portal: t });
    });
  }
  return nodes;
}

function boardId(board: NestBoard, seed: number, hasChildren: boolean): string {
  if ('map' in board) {
    if (!isMapId(board.map)) throw new RuleError(`Unknown map "${board.map}"`);
    return board.map;
  }
  const { seats, territoriesPerSeat = DEFAULT_TERRITORIES_PER_SEAT, regions, passes } = board.gen;
  const territories = seats * territoriesPerSeat;
  const r = regions ?? (hasChildren ? Math.max(defaultRegions(territories), seats) : undefined);
  return genMapId({ seed, seats, territoriesPerSeat, regions: r, passes });
}

export function planToNest(
  plan: NestPlan,
  opts: { seed: number; final?: { map: string }; boards?: GenBoardOptions },
): { spec: NestSpec; nodes: NestNode[]; boards: NestNode[][]; index: number[][] } {
  const R = plan.rounds.length;
  const gen = (seats: number): NestBoard => ({ gen: { ...opts.boards, seats } });
  const build = (round: number, index: number): NestNodeSpec => {
    const t = plan.rounds[round][index];
    const board: NestBoard = round === R - 1 && opts.final ? { map: opts.final.map, seats: t.seats } : gen(t.seats);
    if (round === 0) return { board };
    const children = plan.rounds[round - 1].filter((c) => c.parent === index).sort((a, b) => a.portal! - b.portal!);
    return { board, inside: children.map((c) => build(round - 1, c.index)) };
  };
  const spec: NestSpec = { v: 1, seed: opts.seed, ...build(R - 1, 0) };
  const nodes = resolveNest(spec);
  const boards: NestNode[][] = plan.rounds.map((r) => new Array<NestNode>(r.length));
  const index: number[][] = plan.rounds.map((r) => new Array<number>(r.length));
  const order: Array<[number, number]> = [[R - 1, 0]];
  for (let q = 0; q < order.length; q++) {
    const [round, at] = order[q];
    boards[round][at] = nodes[q];
    index[round][at] = q;
    if (round > 0)
      for (const c of plan.rounds[round - 1].filter((c) => c.parent === at).sort((a, b) => a.portal! - b.portal!)) order.push([round - 1, c.index]);
  }
  return { spec, nodes, boards, index };
}
