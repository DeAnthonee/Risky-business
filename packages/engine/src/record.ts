import { applyAction, territoriesOf } from './engine.js';
import { RuleError } from './types.js';
import { getMap } from './maps.js';
import { boardFor, redactEvents, viewFor, type GameView } from './view.js';
import { stallOf } from './stall.js';
import type { Action, Card, GameEvent, GameOptions, GameState, Phase, PlayerId, TerritoryId, TerritoryState } from './types.js';

export const RECORD_FORMAT = 'risky-game-record';
export const RECORD_VERSION = 1;

export type Cell = [owner: number, armies: number];
export type Board = Cell[];
export type SeenBoard = (Cell | null)[];

export interface RecordPlayer {
  index: number;
  id: PlayerId;
  name: string;
  color: string;
  isBot: boolean;
  isNeutral: boolean;
  characterId: string | null;
}

export interface RecordHeader {
  format: typeof RECORD_FORMAT;
  version: typeof RECORD_VERSION;
  id: string;
  room: { id: string; name: string; tournamentId?: string; board?: 'training'; agents?: Record<PlayerId, string>; roster?: Record<PlayerId, { id: string; model: string }> };
  map: GameOptions['map'];
  fog: boolean;
  options: GameOptions;
  seed: number;
  startedAt: number;
  territories: TerritoryId[];
  players: RecordPlayer[];
  start: { state: GameState; events: GameEvent[] };
  scenarioOf?: ScenarioRef;
}

export interface ScenarioRef {
  recordId: string;
  step: number;
}

export interface RecordStep {
  i: number;
  at: number;
  turn: number;
  round: number;
  phase: Phase;
  player: PlayerId;
  action: Action;
  board: Board;
  seen?: SeenBoard;
  hand: Card[];
  events: GameEvent[];
  timeout?: true;
  note?: unknown;
}

export interface RecordTurn {
  turn: number;
  round: number;
  player: PlayerId;
  at: number;
  firstStep: number;
  lastStep: number;
  reinforcements: number;
  board: Board;
  seen?: Record<PlayerId, SeenBoard>;
}

export interface RecordElimination {
  player: PlayerId;
  by: PlayerId | null;
  turn: number;
  step: number;
}

export interface RecordDecision {
  standing: PlayerId[];
  rolls?: Record<PlayerId, number[]>;
}

export interface RecordOutcome {
  finished: boolean;
  endedBecause?: string;
  winner: PlayerId | null;
  reason: 'domination' | 'capitals' | 'standing' | 'stalemate' | 'aborted' | null;
  decided?: RecordDecision;
  aborted?: RecordDecision;
  eliminations: RecordElimination[];
  placings: PlayerId[];
  board: Board;
}

export interface RecordCoachNote {
  player: PlayerId;
  at: number;
  version: number;
  text: string;
}

export interface GameRecord extends RecordHeader {
  endedAt: number;
  steps: RecordStep[];
  turns: RecordTurn[];
  outcome: RecordOutcome;
  coach?: RecordCoachNote[];
}

export type RecordEntry = { kind: 'step'; step: Omit<RecordStep, 'i'> } | { kind: 'turn'; turn: Omit<RecordTurn, 'firstStep' | 'lastStep'> };

function cellsOf(territories: Record<TerritoryId, TerritoryState>, header: Pick<RecordHeader, 'territories' | 'players'>): SeenBoard {
  const index = new Map(header.players.map((p) => [p.id, p.index]));
  return header.territories.map((t) => {
    const ts = territories[t];
    if (!ts || ts.hidden) return null;
    return [ts.owner === null ? -1 : (index.get(ts.owner) ?? -1), ts.armies];
  });
}

export function boardOf(state: GameState, header: Pick<RecordHeader, 'territories' | 'players'>): Board {
  return cellsOf(state.territories, header) as Board;
}

export function seenBoardOf(state: GameState, viewer: PlayerId, header: Pick<RecordHeader, 'territories' | 'players'>): SeenBoard {
  return cellsOf(boardFor(state, viewer), header);
}

export function recordHeader(
  id: string,
  room: RecordHeader['room'],
  state: GameState,
  events: GameEvent[],
  characterIds: Record<PlayerId, string> = {},
  scenarioOf?: ScenarioRef,
): RecordHeader {
  if (state.phase === 'lobby' || state.startedAt === null) throw new Error('recordHeader: the game has not started');
  return {
    format: RECORD_FORMAT,
    version: RECORD_VERSION,
    id,
    room,
    map: state.options.map,
    fog: !!state.options.fogOfWar,
    options: state.options,
    seed: state.seed,
    startedAt: state.startedAt,
    territories: [...getMap(state.options.map).territoryIds],
    players: state.players.map((p, index) => ({
      index,
      id: p.id,
      name: p.name,
      color: p.color,
      isBot: p.isBot,
      isNeutral: p.isNeutral,
      characterId: characterIds[p.id] ?? null,
    })),
    start: { state, events },
    ...(scenarioOf ? { scenarioOf } : {}),
  };
}

export function recordStep(header: RecordHeader, before: GameState, player: PlayerId, action: Action, events: GameEvent[], at: number, extra: { note?: unknown; timeout?: boolean } = {}): RecordEntry {
  return {
    kind: 'step',
    step: {
      at,
      turn: before.turnNumber,
      round: before.round,
      phase: before.phase,
      player,
      action,
      board: boardOf(before, header),
      ...(header.fog ? { seen: seenBoardOf(before, player, header) } : {}),
      hand: before.players.find((p) => p.id === player)?.cards ?? [],
      events,
      ...(extra.timeout ? { timeout: true as const } : {}),
      ...(extra.note !== undefined ? { note: extra.note } : {}),
    },
  };
}

export function recordTurnStart(header: RecordHeader, state: GameState, events: GameEvent[], at: number): RecordEntry | null {
  const started = [...events].reverse().find((e): e is Extract<GameEvent, { type: 'turn_started' }> => e.type === 'turn_started');
  if (!started) return null;
  const seen: Record<PlayerId, SeenBoard> = {};
  if (header.fog) for (const p of state.players) if (p.alive && !p.isNeutral) seen[p.id] = seenBoardOf(state, p.id, header);
  return {
    kind: 'turn',
    turn: {
      turn: started.turnNumber,
      round: started.round,
      player: started.player,
      at,
      reinforcements: started.reinforcements.total,
      board: boardOf(state, header),
      ...(header.fog ? { seen } : {}),
    },
  };
}

export function assembleRecord(header: RecordHeader, entries: RecordEntry[], final: GameState, endedAt: number, endedBecause?: string, decided?: RecordDecision, aborted?: RecordDecision): GameRecord {
  const steps: RecordStep[] = [];
  const turns: RecordTurn[] = [];
  for (const e of entries) {
    if (e.kind === 'step') steps.push({ i: steps.length, ...e.step });
    else turns.push({ ...e.turn, firstStep: -1, lastStep: -1 });
  }
  for (const t of turns) {
    const own = steps.filter((s) => s.turn === t.turn);
    t.firstStep = own[0]?.i ?? -1;
    t.lastStep = own.at(-1)?.i ?? -1;
  }
  const eliminations: RecordElimination[] = [];
  let over: Extract<GameEvent, { type: 'game_over' }> | undefined;
  for (const s of steps) {
    for (const e of s.events) {
      if (e.type === 'eliminated') eliminations.push({ player: e.player, by: e.by, turn: s.turn, step: s.i });
      if (e.type === 'game_over') over = e;
    }
  }
  const out = new Set(eliminations.map((e) => e.player));
  const survivors = final.players
    .filter((p) => !p.isNeutral && !out.has(p.id))
    .sort((a, b) => Number(b.id === final.winner) - Number(a.id === final.winner) || territoriesOf(final, b.id).length - territoriesOf(final, a.id).length)
    .map((p) => p.id);
  const seats = new Set(final.players.filter((p) => !p.isNeutral).map((p) => p.id));
  const finished = final.phase === 'finished';
  const placings = [...survivors, ...eliminations.map((e) => e.player).reverse().filter((id) => seats.has(id))];
  const standing = !finished && decided ? decided.standing.filter((id) => seats.has(id)) : null;
  const ended = finished ? stallOf(final)?.stalemate : undefined;
  const stalemate = ended ? { order: ended.standing.filter((id) => seats.has(id)), rolls: ended.rolls } : null;
  const stopped = !finished && !standing && aborted ? aborted.standing.filter((id) => seats.has(id)) : null;
  if (stopped) {
    return {
      ...header,
      endedAt,
      steps,
      turns,
      outcome: {
        finished,
        endedBecause: endedBecause ?? 'its tournament was aborted',
        winner: null,
        reason: 'aborted',
        eliminations,
        placings: [...stopped, ...placings.filter((id) => !stopped.includes(id))],
        aborted: { standing: stopped, ...(aborted!.rolls && Object.keys(aborted!.rolls).length ? { rolls: aborted!.rolls } : {}) },
        board: boardOf(final, header),
      },
    };
  }
  return {
    ...header,
    endedAt,
    steps,
    turns,
    outcome: {
      finished,
      ...(finished ? {} : { endedBecause: endedBecause ?? (standing ? 'decided on standing' : 'closed before the end') }),
      winner: standing ? (standing[0] ?? null) : final.winner,
      reason: standing ? (standing.length ? 'standing' : null) : stalemate ? 'stalemate' : (over?.reason ?? (final.winner ? 'domination' : null)),
      eliminations,
      placings: standing ? [...standing, ...placings.filter((id) => !standing.includes(id))] : stalemate ? [...stalemate.order, ...placings.filter((id) => !stalemate.order.includes(id))] : placings,
      ...(standing ? { decided: { standing, ...(decided!.rolls && Object.keys(decided!.rolls).length ? { rolls: decided!.rolls } : {}) } } : {}),
      ...(stalemate ? { decided: { standing: stalemate.order, ...(Object.keys(stalemate.rolls).length ? { rolls: stalemate.rolls } : {}) } } : {}),
      board: boardOf(final, header),
    },
  };
}

export function stateAtStep(record: Pick<GameRecord, 'start' | 'steps'>, step: number): GameState {
  if (!Number.isInteger(step) || step < 0 || step > record.steps.length) throw new RangeError(`step must be 0..${record.steps.length}`);
  let state = structuredClone(record.start.state);
  for (const s of record.steps.slice(0, step)) state = applyAction(state, s.player, s.action).state;
  return state;
}

export function verifyRecord(record: GameRecord): { step: number; reason: string } | null {
  let state = structuredClone(record.start.state);
  for (const s of record.steps) {
    if (JSON.stringify(boardOf(state, record)) !== JSON.stringify(s.board)) return { step: s.i, reason: 'board before the step differs' };
    try {
      state = applyAction(state, s.player, s.action).state;
    } catch (err) {
      return { step: s.i, reason: `action rejected on replay: ${(err as Error).message}` };
    }
  }
  if (JSON.stringify(boardOf(state, record)) !== JSON.stringify(record.outcome.board)) return { step: record.steps.length, reason: 'final board differs' };
  return null;
}

export function observeStep(record: GameRecord, step: number, viewer: PlayerId | null): { view: GameView; events: GameEvent[] } {
  const before = stateAtStep(record, step);
  const s = record.steps[step];
  if (!s) return { view: viewFor(before, viewer), events: [] };
  const after = applyAction(before, s.player, s.action).state;
  return { view: viewFor(before, viewer), events: redactEvents(after, viewer, s.events) };
}

export type ScenarioSeat = 'bot' | 'open';

export interface ScenarioOptions {
  id: string;
  at: number;
  seed?: number;
  seats?: Record<PlayerId, ScenarioSeat>;
}

export function scenarioState(record: Pick<GameRecord, 'start' | 'steps'>, step: number, opts: ScenarioOptions): GameState {
  const state = stateAtStep(record, step);
  if (state.phase === 'finished' || state.phase === 'lobby') throw new RuleError('That moment is after the game was decided: pick an earlier step');
  const seats = opts.seats ?? {};
  for (const [id, seat] of Object.entries(seats)) {
    const p = state.players.find((x) => x.id === id);
    if (!p || p.isNeutral) throw new RuleError(`${id} is not a player in that game`);
    if (seat !== 'bot' && seat !== 'open') throw new RuleError(`A seat is "bot" or "open", not ${JSON.stringify(seat)}`);
  }
  return {
    ...state,
    id: opts.id,
    players: state.players.map((p) => (p.isNeutral ? p : { ...p, isBot: (seats[p.id] ?? 'bot') === 'bot' })),
    ...(opts.seed !== undefined ? { seed: opts.seed >>> 0, rngState: opts.seed >>> 0 } : {}),
    createdAt: opts.at,
    startedAt: opts.at,
    finishedAt: null,
  };
}
