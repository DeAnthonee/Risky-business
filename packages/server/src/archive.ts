import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  assembleRecord,
  recordHeader,
  recordStep,
  recordTurnStart,
  type Action,
  type GameEvent,
  type GameRecord,
  type GameState,
  type PlayerId,
  type RecordEntry,
  type RecordHeader,
  type ScenarioRef,
  type RecordDecision,
} from '@risk/engine';

export interface CommitInfo {
  before: GameState;
  next: GameState;
  events: GameEvent[];
  playerId: PlayerId | null;
  action: Action | { type: 'start' } | { type: 'system'; note: string };
  at: number;
  timeout?: true;
  note?: unknown;
}

export interface ArchivedRoom {
  id: string;
  name: string;
  tournamentId?: string;
  characterIds: Record<string, string>;
  agents: Record<string, string>;
  rosterIds?: Record<string, string>;
  state: GameState;
  recordId?: string;
  scenarioOf?: ScenarioRef;
  board?: 'training';
  coach?: { notes: import('@risk/engine').RecordCoachNote[] };
}

export interface ArchiveIndexEntry {
  id: string;
  file: string;
  room: string;
  name: string;
  map: string;
  fog: boolean;
  tournamentId?: string;
  scenarioOf?: ScenarioRef;
  board?: 'training';
  startedAt: number;
  endedAt: number;
  finished: boolean;
  endedBecause?: string;
  decided?: true;
  winner: { id: string; name: string } | null;
  aborted?: true;
  reason: 'domination' | 'capitals' | 'standing' | 'stalemate' | 'aborted' | null;
  turns: number;
  steps: number;
  players: { id: string; name: string; isBot: boolean; characterId: string | null; place: number | null; agent?: string }[];
}

export const DEFAULT_KEEP = 0;

const RECORD_ID = /^[A-Za-z0-9_-]{1,80}$/;
const RECORD_FILE = /^games\/\d{4}-\d{2}\/[A-Za-z0-9_-]{1,80}\.json(\.gz)?$/;

function readRecordFile(file: string): GameRecord {
  const raw = readFileSync(file);
  return JSON.parse((file.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8')) as GameRecord;
}

function writeRecordFile(file: string, record: GameRecord): void {
  const json = JSON.stringify(record);
  writeFileSync(file + '.tmp', file.endsWith('.gz') ? gzipSync(json) : json);
  renameSync(file + '.tmp', file);
}

export class GameArchive {
  constructor(
    private dir: string | null,
    public keep = DEFAULT_KEEP,
  ) {}

  rosterModel: ((rosterId: string) => string | undefined) | null = null;

  get enabled(): boolean {
    return this.dir !== null;
  }

  describe(): string {
    return this.dir ?? 'disabled';
  }

  private journal(id: string): string {
    return join(this.dir!, 'live', `${id}.jsonl`);
  }

  onCommit(room: ArchivedRoom, c: CommitInfo) {
    if (!this.dir) return;
    try {
      if (c.action.type === 'start') return this.begin(room, c.next, c.events, c.at);
      if (room.recordId && c.next.phase === 'finished' && (c.action.type === 'system' || !c.playerId)) return this.finish(room);
      if (!room.recordId || c.action.type === 'system' || !c.playerId) return;
      const file = this.journal(room.recordId);
      if (!existsSync(file)) {
        room.recordId = undefined;
        return;
      }
      const header = this.header(room.recordId);
      const entries: RecordEntry[] = [recordStep(header, c.before, c.playerId, c.action, c.events, c.at, {
        ...(c.note === undefined ? {} : { note: c.note }),
        ...(c.timeout ? { timeout: true } : {}),
      })];
      const turn = recordTurnStart(header, c.next, c.events, c.at);
      if (turn) entries.push(turn);
      appendFileSync(file, entries.map((e) => JSON.stringify(e) + '\n').join(''));
      if (c.next.phase === 'finished') this.finish(room);
    } catch (err) {
      console.error(`[archive] ${room.id}: could not record a move:`, err);
    }
  }

  private headers = new Map<string, RecordHeader>();

  private header(id: string): RecordHeader {
    let h = this.headers.get(id);
    if (!h) {
      const first = readFileSync(this.journal(id), 'utf8').split('\n', 1)[0];
      h = (JSON.parse(first) as { kind: 'header'; header: RecordHeader }).header;
      this.headers.set(id, h);
    }
    return h;
  }

  begin(room: ArchivedRoom, state: GameState, events: GameEvent[], at: number) {
    if (!this.dir) return;
    const id = `${room.id}-${(state.startedAt ?? at).toString(36)}`;
    const header = recordHeader(id, { id: room.id, name: room.name, ...(room.tournamentId ? { tournamentId: room.tournamentId } : {}), ...(room.board ? { board: room.board } : {}) }, state, events, room.characterIds, room.scenarioOf);
    mkdirSync(join(this.dir, 'live'), { recursive: true });
    const lines = [JSON.stringify({ kind: 'header', header })];
    const turn = recordTurnStart(header, state, events, at);
    if (turn) lines.push(JSON.stringify(turn));
    writeFileSync(this.journal(id), lines.join('\n') + '\n');
    this.headers.set(id, header);
    room.recordId = id;
  }

  finish(room: ArchivedRoom, endedBecause?: string, decided?: RecordDecision, aborted?: RecordDecision) {
    const id = room.recordId;
    if (!this.dir || !id) return;
    room.recordId = undefined;
    try {
      const file = this.journal(id);
      if (!existsSync(file)) return;
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
      const header = (JSON.parse(lines[0]) as { header: RecordHeader }).header;
      if (room.board) header.room = { ...header.room, board: room.board };
      if (Object.keys(room.agents).length) header.room = { ...header.room, agents: { ...room.agents } };
      const roster = Object.entries(room.rosterIds ?? {}).map(([pid, id]) => [pid, { id, model: this.rosterModel?.(id) ?? 'unknown' }] as const);
      if (roster.length) header.room = { ...header.room, roster: Object.fromEntries(roster) };
      const entries = lines.slice(1).map((l) => JSON.parse(l) as RecordEntry);
      const record = assembleRecord(header, entries, room.state, Date.now(), endedBecause, decided, aborted);
      if (room.coach?.notes.length) record.coach = room.coach.notes.map((n) => ({ ...n }));
      const month = new Date(record.startedAt).toISOString().slice(0, 7);
      const rel = `games/${month}/${id}.json.gz`;
      mkdirSync(join(this.dir, 'games', month), { recursive: true });
      writeRecordFile(join(this.dir, rel), record);
      appendFileSync(join(this.dir, 'index.jsonl'), JSON.stringify(indexEntry(record, rel)) + '\n');
      unlinkSync(file);
      this.headers.delete(id);
    } catch (err) {
      console.error(`[archive] ${room.id}: could not save the record of ${id}:`, err);
    }
    this.prune();
  }

  prune(): number {
    if (!this.dir || this.keep <= 0) return 0;
    const index = join(this.dir, 'index.jsonl');
    try {
      if (!existsSync(index)) return 0;
      const lines = readFileSync(index, 'utf8').split('\n').filter(Boolean);
      if (lines.length <= this.keep) return 0;
      const drop = lines.slice(0, lines.length - this.keep);
      const kept = lines.slice(drop.length);
      const fileOf = (line: string): string | null => {
        try {
          const file = (JSON.parse(line) as ArchiveIndexEntry).file;
          return RECORD_FILE.test(file) ? file : null;
        } catch {
          return null;
        }
      };
      const keptFiles = new Set(kept.map(fileOf));
      writeFileSync(index + '.tmp', kept.join('\n') + '\n');
      renameSync(index + '.tmp', index);
      for (const rel of drop.map(fileOf)) {
        if (!rel || keptFiles.has(rel)) continue;
        const f = join(this.dir, rel);
        if (existsSync(f)) unlinkSync(f);
        const month = dirname(f);
        if (existsSync(month) && readdirSync(month).length === 0) rmdirSync(month);
      }
      return drop.length;
    } catch (err) {
      console.error('[archive] could not prune old records:', err);
      return 0;
    }
  }

  setBoard(roomId: string, board: 'training'): number {
    if (!this.dir) return 0;
    const index = join(this.dir, 'index.jsonl');
    if (!existsSync(index)) return 0;
    let changed = 0;
    try {
      const lines = readFileSync(index, 'utf8').split('\n').filter(Boolean);
      const out = lines.map((line) => {
        let entry: ArchiveIndexEntry;
        try {
          entry = JSON.parse(line);
        } catch {
          return line;
        }
        if (entry.room !== roomId || entry.board === board || !RECORD_FILE.test(entry.file)) return line;
        const file = join(this.dir!, entry.file);
        if (existsSync(file)) {
          const record = readRecordFile(file);
          record.room = { ...record.room, board };
          writeRecordFile(file, record);
        }
        changed++;
        return JSON.stringify({ ...entry, board });
      });
      if (changed) {
        writeFileSync(index + '.tmp', out.join('\n') + '\n');
        renameSync(index + '.tmp', index);
      }
    } catch (err) {
      console.error(`[archive] could not mark the records of ${roomId} as ${board}:`, err);
    }
    return changed;
  }

  list(limit = 100): ArchiveIndexEntry[] {
    if (!this.dir) return [];
    const file = join(this.dir, 'index.jsonl');
    if (!existsSync(file)) return [];
    const out: ArchiveIndexEntry[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean).reverse()) {
      try {
        out.push(JSON.parse(line));
      } catch {}
      if (out.length >= limit) break;
    }
    return out;
  }

  read(entry: ArchiveIndexEntry): GameRecord | null {
    if (!this.dir) return null;
    const file = join(this.dir, entry.file);
    return existsSync(file) ? readRecordFile(file) : null;
  }

  get(id: string): GameRecord | null {
    if (!this.dir || !RECORD_ID.test(id)) return null;
    const entry = this.list(Infinity).find((e) => e.id === id);
    if (!entry) return null;
    const file = join(this.dir, entry.file);
    return existsSync(file) ? readRecordFile(file) : null;
  }
}

function indexEntry(r: GameRecord, file: string): ArchiveIndexEntry {
  const place = new Map(r.outcome.placings.map((id, i) => [id, i + 1]));
  const winner = r.players.find((p) => p.id === r.outcome.winner);
  return {
    id: r.id,
    file,
    room: r.room.id,
    name: r.room.name,
    map: r.map,
    fog: r.fog,
    ...(r.room.tournamentId ? { tournamentId: r.room.tournamentId } : {}),
    ...(r.room.board ? { board: r.room.board } : {}),
    ...(r.scenarioOf ? { scenarioOf: r.scenarioOf } : {}),
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    finished: r.outcome.finished,
    ...(r.outcome.endedBecause ? { endedBecause: r.outcome.endedBecause } : {}),
    ...(r.outcome.decided ? { decided: true as const } : {}),
    ...(r.outcome.aborted ? { aborted: true as const } : {}),
    winner: winner ? { id: winner.id, name: winner.name } : null,
    reason: r.outcome.reason,
    turns: r.turns.length,
    steps: r.steps.length,
    players: r.players
      .filter((p) => !p.isNeutral)
      .map((p) => ({ id: p.id, name: p.name, isBot: p.isBot, characterId: p.characterId, place: place.get(p.id) ?? null, ...(r.room.agents?.[p.id] ? { agent: r.room.agents[p.id] } : {}) })),
  };
}
