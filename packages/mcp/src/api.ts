import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Action, GameEvent, GameOptions, GameView } from '@risk/engine';

export interface Identity {
  gameId: string;
  playerId: string;
  token: string;
  name: string;
}

export interface GameInfo {
  state: GameView;
  host: string;
  name: string;
  playerId: string | null;
}

export interface JoinResult {
  gameId: string;
  playerId: string;
  token: string;
  state: GameView;
}

export interface WaitResult {
  reason: string;
  yourTurn: boolean;
  state: GameView;
  events: { version: number; events: GameEvent[]; playerId: string | null }[];
}

export interface EventsResult {
  version: number;
  entries: { version: number; at: number; playerId: string | null; events: GameEvent[] }[];
}

export interface QuickPlayTicketInfo {
  ticket: string;
  status: 'waiting' | 'seated';
  name: string;
  map: string;
  seats: number;
  fog: boolean;
  waiting: number;
  startsAt: number | null;
  gameId?: string;
  playerId?: string;
  seatToken?: string;
}

export interface QuickPlaySpec {
  playerName?: string;
  agent?: string;
  map?: string;
  seats?: number;
  fog?: boolean;
}

export interface TournamentInfo {
  id: string;
  name: string;
  status: 'registering' | 'running' | 'finished';
  map: string;
  groupSize: number;
  maxEntrants: number;
  fillBots: boolean;
  entrants: { id: string; name: string; isBot: boolean; status: string }[];
  rounds: {
    round: number;
    deadline?: number;
    endedAt?: number;
    matches: { gameId: string | null; status: string; players: { entrantId: string; name: string }[]; winner: string | null; map?: string; node?: number; standing?: { order: string[]; rolls: Record<string, number[]> } }[];
  }[];
  champion: { entrantId: string; name: string } | null;
  version: number;
  format?: 'knockout' | 'nested';
  nested?: { finalMap: string | null; territoriesPerSeat: number; roundMinutes: number; finishShare: number; botDelayMs?: number | null; plan: number[][] | null; zergs: number };
  you?: { entrantId: string; name: string; status: string; match: { gameId: string; playerId: string; token: string; round: number } | null; checkedIn?: boolean };
  scheduled?: { startsAt: number; cancelled?: string; checkinMinutes?: number; checkedIn?: number; noShows?: number };
  aborted?: { at: number };
}

export type TournamentStyleName = 'classic' | '1v1' | 'survival' | 'mega';

export interface NextTournamentInfo {
  scheduled: boolean;
  next: { id: string | null; name: string; startsAt: number; opensAt: number; entrants: number; maxEntrants: number | null; minEntrants: number; style?: TournamentStyleName; label?: string; minTable?: number | null; zergs?: number } | null;
  running: { id: string; name: string; startsAt: number; round: number; style?: TournamentStyleName; label?: string } | null;
  cancelled: { id: string; name: string; startsAt: number; reason: string; style?: TournamentStyleName; label?: string } | null;
}

export interface TournamentSpec {
  name?: string;
  options?: Partial<GameOptions>;
  groupSize?: number;
  maxEntrants?: number;
  fillBots?: boolean;
  format?: 'knockout' | 'nested';
  style?: TournamentStyleName;
  minTable?: number;
  finalMap?: string;
  territoriesPerSeat?: number;
  roundMinutes?: number;
  finishShare?: number;
  botDelayMs?: number;
  zergs?: number;
  delove?: number;
  open?: number;
  code?: string;
}

export interface TournamentPreviewInfo {
  counts: { zergs: number; delove: number; open: number };
  seats: number;
  plannerZergs: number;
  rounds: number;
  tablesPerRound: number[];
  seatsPerRound: number[][];
  finalists: number;
  finalBoard: { map: string | null; name: string; generated: boolean; territories: number };
  firstRound: { seats: number; people: number; zergs: number }[];
  timer: { mode: string; seconds: number } | null;
  minutes: { low: number; high: number; perRound: number };
  delovePool?: { online: boolean; free: number; freeSearch: number } | null;
  warnings: string[];
}

export interface ChatResult {
  messages: { id: number; name: string; message: string; at: number; spectator?: boolean; to?: string; toName?: string }[];
}

export interface CharacterSummary {
  id: string;
  universe: string;
  name: string;
  version: number;
  updatedAt: string | null;
  source: 'repo' | 'saved';
}

export interface CharacterProfile extends CharacterSummary {
  markdown: string;
}

export interface CharacterVersion {
  version: number;
  at: string | null;
  note?: string;
}

export interface CharacterUpdate {
  markdown?: string;
  section?: string;
  content?: string;
  expectedVersion?: number;
  note?: string;
}

export interface ModelInfoDoc {
  file: string;
  markdown: string;
}

export const GAME_OUTCOMES = ['won', 'lost', 'eliminated', 'surrendered', 'abandoned'] as const;
export type GameOutcome = (typeof GAME_OUTCOMES)[number];

export interface DiaryInput {
  title: string;
  text: string;
  gameId?: string;
  outcome?: GameOutcome;
  map?: string;
  opponents?: string[];
  strategy?: string;
  winner?: string;
}

export interface DiaryEntry extends DiaryInput {
  n: number;
  at: string | null;
  source: 'repo' | 'saved';
}

export interface RelationshipNote {
  at: string | null;
  gameId?: string;
  change: number;
  note: string;
}

export interface Relationship {
  with: string;
  rapport: number;
  notes: RelationshipNote[];
}

export interface RelationshipInput {
  with: string;
  change?: number;
  rapport?: number;
  note: string;
  gameId?: string;
}

export interface RecordLine {
  games: number;
  won: number;
}

export interface CharacterMemory {
  id: string;
  record: RecordLine & { byStrategy: Record<string, RecordLine>; byMap: Record<string, RecordLine>; vsOpponent: Record<string, RecordLine> };
  relationships: Relationship[];
  diaryEntries: number;
  recentDiary: { n: number; at: string | null; title: string; outcome?: GameOutcome }[];
}

export interface TournamentRowInfo {
  key: string;
  name: string;
  model?: string;
  rank: number;
  points: number;
  tournaments: number;
  championships: number;
  finals: number;
  tablesWon: number;
  kills: number;
  bestFinish: string;
}

export interface RankingSeasonInfo { id: string; season: number; current: boolean; games: number }

export interface RiskApi {
  rules(): Promise<{ rules: string }>;
  cardModes?(): Promise<GameOptions['cardValues'][]>;
  map(mapId?: string): Promise<unknown>;
  listGames(): Promise<{ games: unknown[] }>;
  setCharacter(gameId: string, token: string, characterId: string, key?: string): Promise<unknown>;
  rankings(season?: string, board?: 'training'): Promise<{ board?: 'training'; season?: string; current?: boolean; rankings: import('@risk/engine').RankingRow[] }>;
  tournamentRankings(style?: TournamentStyleName): Promise<{ board: 'tournament'; style?: TournamentStyleName; label?: string; current: true; rankings: TournamentRowInfo[] }>;
  tournamentProfile(key: string): Promise<{ stats: TournamentRowInfo & { results: { tournamentId: string; name: string; finish: string; points: number }[] }; profile: string | null }>;
  rankingSeasons(): Promise<{ current: number; seasons: RankingSeasonInfo[] }>;
  rankedProfile(key: string, board?: 'training'): Promise<{ stats: import('@risk/engine').RankingRow; profile: string | null }>;
  createGame(playerName: string, gameName: string | undefined, options: Partial<GameOptions> | undefined, board?: 'training', key?: string, agent?: string): Promise<JoinResult>;
  joinGame(gameId: string, playerName: string, agent?: string): Promise<JoinResult>;
  addBot(gameId: string, token: string, name?: string, kind?: 'bot' | 'zerg', count?: number): Promise<{ playerId: string; name?: string; added?: { playerId: string; name: string }[] }>;
  setOptions(gameId: string, token: string, options: Partial<GameOptions>): Promise<{ state: GameView }>;
  start(gameId: string, token: string): Promise<{ state: GameView }>;
  getGame(gameId: string, token?: string): Promise<GameInfo>;
  act(gameId: string, token: string, action: Action, note?: unknown): Promise<{ events: GameEvent[]; state: GameView }>;
  wait(gameId: string, token: string | undefined, since: number | undefined, timeoutMs: number): Promise<WaitResult>;
  events(gameId: string, since: number, token?: string): Promise<EventsResult>;
  chat(gameId: string, since: number, token?: string): Promise<ChatResult>;
  sendChat(gameId: string, token: string, message: string, to?: string): Promise<unknown>;
  leave(gameId: string, token: string): Promise<unknown>;
  closeGame(gameId: string, token: string): Promise<unknown>;
  listCharacters(): Promise<{ characters: CharacterSummary[] }>;
  getCharacter(id: string, version?: number): Promise<CharacterProfile>;
  characterHistory(id: string): Promise<{ id: string; versions: CharacterVersion[] }>;
  updateCharacter(id: string, update: CharacterUpdate, key?: string): Promise<CharacterProfile>;
  modelInfo(): Promise<{ docs: ModelInfoDoc[] }>;
  characterMemory(id: string): Promise<CharacterMemory>;
  readDiary(id: string, limit?: number, gameId?: string): Promise<{ id: string; total: number; entries: DiaryEntry[] }>;
  addDiaryEntry(id: string, entry: DiaryInput, key?: string): Promise<DiaryEntry>;
  updateRelationship(id: string, update: RelationshipInput, key?: string): Promise<Relationship>;

  listTournaments(): Promise<{ tournaments: unknown[] }>;
  nextTournament(): Promise<NextTournamentInfo>;
  getTournament(tournamentId: string, token?: string): Promise<{ tournament: TournamentInfo }>;
  joinTournament(tournamentId: string, playerName: string, agent?: string): Promise<{ entrantId: string; token: string; tournament: TournamentInfo }>;
  waitTournament(tournamentId: string, token: string | undefined, since: number | undefined, timeoutMs: number): Promise<{ reason: string; tournament: TournamentInfo }>;
  createTournament(adminKey: string | undefined, spec: TournamentSpec): Promise<{ hostToken: string; tournament: TournamentInfo }>;
  startTournament(key: string | undefined, tournamentId: string, code?: string): Promise<{ tournament: TournamentInfo }>;
  abortTournament(key: string | undefined, tournamentId: string): Promise<{ tournament: TournamentInfo }>;
  previewTournament(spec: TournamentSpec): Promise<{ preview: TournamentPreviewInfo }>;

  quickPlayJoin(spec: QuickPlaySpec): Promise<{ token: string; ticket: QuickPlayTicketInfo }>;
  quickPlayWait(ticket: string, token: string, timeoutMs: number): Promise<{ ticket: QuickPlayTicketInfo }>;
  quickPlayLeave(ticket: string, token: string): Promise<unknown>;
  usePlayerKey(key: string): Promise<{ playerId: string; name: string }>;
  addTournamentBots(key: string | undefined, tournamentId: string, kind: 'bot' | 'zerg', count: number): Promise<{ added: { entrantId: string; name: string }[]; tournament: TournamentInfo }>;
}

export interface IdentityStore {
  seats(gameId: string): Identity[];
  find(gameId: string, nameOrToken: string): Identity | undefined;
  set(id: Identity): void;
  forget(gameId: string, token?: string): void;
  gameIds(): string[];
  all(): Identity[];
}

export class RiskHttpError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = 'RiskHttpError';
  }
}

export class MemoryIdentityStore implements IdentityStore {
  private byGame = new Map<string, Identity[]>();
  seats(gameId: string) {
    return this.byGame.get(gameId.toUpperCase()) ?? [];
  }
  find(gameId: string, nameOrToken: string) {
    const key = nameOrToken.trim().toLowerCase();
    return this.seats(gameId).find((s) => s.token === nameOrToken || s.name.toLowerCase() === key || s.playerId === nameOrToken);
  }
  set(id: Identity) {
    const g = id.gameId.toUpperCase();
    const list = (this.byGame.get(g) ?? []).filter((s) => s.token !== id.token && s.playerId !== id.playerId);
    list.push({ ...id, gameId: g });
    this.byGame.set(g, list);
  }
  forget(gameId: string, token?: string) {
    const g = gameId.toUpperCase();
    if (!token) {
      this.byGame.delete(g);
      return;
    }
    const left = this.seats(g).filter((s) => s.token !== token);
    if (left.length) this.byGame.set(g, left);
    else this.byGame.delete(g);
  }
  gameIds() {
    return [...this.byGame.keys()];
  }
  all() {
    return [...this.byGame.values()].flat();
  }
}

export class FileIdentityStore extends MemoryIdentityStore {
  constructor(
    private scope: string,
    private file: string | null,
  ) {
    super();
    this.load();
  }
  private load() {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, Identity[] | Record<string, Identity>>;
      const mine = data[this.scope];
      const list = Array.isArray(mine) ? mine : Object.values(mine ?? {});
      for (const id of list) super.set(id);
    } catch {
    }
  }
  private save() {
    if (!this.file) return;
    try {
      let data: Record<string, unknown> = {};
      if (existsSync(this.file)) data = JSON.parse(readFileSync(this.file, 'utf8'));
      data[this.scope] = this.all();
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(data, null, 2));
    } catch {
    }
  }
  override set(id: Identity) {
    super.set(id);
    this.save();
  }
  override forget(gameId: string, token?: string) {
    super.forget(gameId, token);
    this.save();
  }
}

export function defaultSessionFile(): string {
  return process.env.RISK_MCP_SESSION_FILE ?? join(homedir(), '.risk-mcp', 'sessions.json');
}

export class HttpRiskApi implements RiskApi {
  constructor(
    public baseUrl: string,
    private charactersKey?: string,
    private playerKey?: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async request<T>(path: string, init: RequestInit = {}, token?: string, charactersKey?: string): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (charactersKey) headers['x-characters-key'] = charactersKey;
    if (this.playerKey) headers['x-player-key'] = this.playerKey;
    const res = await fetch(`${this.baseUrl}/api${path}`, { ...init, headers });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      throw new RiskHttpError(`Non-JSON response from server (${res.status}): ${text.slice(0, 200)}`, res.status);
    }
    if (!res.ok) throw new RiskHttpError(String(body.error ?? `HTTP ${res.status}`), res.status);
    return withoutAgents(body) as T;
  }

  rules() {
    return this.request<{ rules: string }>('/rules');
  }
  map(mapId?: string) {
    return this.request<unknown>(`/map${mapId ? `?map=${encodeURIComponent(mapId)}` : ''}`);
  }
  async cardModes(): Promise<GameOptions['cardValues'][]> {
    const catalogue = await this.request<{ options: { key: string; values?: string[] }[] }>('/options', { signal: AbortSignal.timeout(10000) });
    const values = catalogue.options.find(o => o.key === 'cardValues')?.values ?? [];
    return (['progressive', 'fixed', 'exponential'] as const).filter(v => values.includes(v));
  }
  listGames() {
    return this.request<{ games: unknown[] }>('/games');
  }
  createGame(playerName: string, gameName: string | undefined, options: Partial<GameOptions> | undefined, board?: 'training', key?: string, agent?: string) {
    return this.request<JoinResult>('/games', { method: 'POST', body: JSON.stringify({ playerName, gameName, options, ...(board ? { board } : {}), ...(agent ? { agent } : {}) }) }, undefined, board ? key ?? this.charactersKey : undefined);
  }
  joinGame(gameId: string, playerName: string, agent?: string) {
    return this.request<JoinResult>(`/games/${gameId}/join`, { method: 'POST', body: JSON.stringify({ playerName, ...(agent ? { agent } : {}) }) });
  }
  addBot(gameId: string, token: string, name?: string, kind?: 'bot' | 'zerg', count?: number) {
    return this.request<{ playerId: string; name?: string; added?: { playerId: string; name: string }[] }>(`/games/${gameId}/bots`, { method: 'POST', body: JSON.stringify({ name, ...(kind ? { kind } : {}), ...(count !== undefined ? { count } : {}) }) }, token);
  }
  setOptions(gameId: string, token: string, options: Partial<GameOptions>) {
    return this.request<{ state: GameView }>(`/games/${gameId}/options`, { method: 'POST', body: JSON.stringify({ options }) }, token);
  }
  start(gameId: string, token: string) {
    return this.request<{ state: GameView }>(`/games/${gameId}/start`, { method: 'POST', body: '{}' }, token);
  }
  getGame(gameId: string, token?: string) {
    return this.request<GameInfo>(`/games/${gameId}`, {}, token);
  }
  act(gameId: string, token: string, action: Action, note?: unknown) {
    return this.request<{ events: GameEvent[]; state: GameView }>(`/games/${gameId}/actions`, { method: 'POST', body: JSON.stringify({ action, ...(note !== undefined ? { note } : {}) }) }, token);
  }
  wait(gameId: string, token: string | undefined, since: number | undefined, timeoutMs: number) {
    const q = new URLSearchParams({ timeoutMs: String(timeoutMs) });
    if (since !== undefined) q.set('since', String(since));
    return this.request<WaitResult>(`/games/${gameId}/wait?${q}`, {}, token);
  }
  events(gameId: string, since: number, token?: string) {
    return this.request<EventsResult>(`/games/${gameId}/events?since=${since}`, {}, token);
  }
  chat(gameId: string, since: number, token?: string) {
    return this.request<ChatResult>(`/games/${gameId}/chat?since=${since}`, {}, token);
  }
  sendChat(gameId: string, token: string, message: string, to?: string) {
    return this.request(`/games/${gameId}/chat`, { method: 'POST', body: JSON.stringify({ message, to }) }, token);
  }
  leave(gameId: string, token: string) {
    return this.request(`/games/${gameId}/leave`, { method: 'POST', body: '{}' }, token);
  }
  quickPlayJoin(spec: QuickPlaySpec) {
    return this.request<{ token: string; ticket: QuickPlayTicketInfo }>('/queue', { method: 'POST', body: JSON.stringify(spec) });
  }
  quickPlayWait(ticket: string, token: string, timeoutMs: number) {
    return this.request<{ ticket: QuickPlayTicketInfo }>(`/queue/${encodeURIComponent(ticket)}?timeoutMs=${Math.max(0, Math.round(timeoutMs))}`, {}, token);
  }
  async usePlayerKey(key: string) {
    const previous = this.playerKey;
    this.playerKey = key;
    try {
      const me = await this.request<{ playerId: string; name: string }>('/players/me');
      return { playerId: me.playerId, name: me.name };
    } catch (e) {
      this.playerKey = previous;
      throw e;
    }
  }
  quickPlayLeave(ticket: string, token: string) {
    return this.request(`/queue/${encodeURIComponent(ticket)}`, { method: 'DELETE' }, token);
  }
  closeGame(gameId: string, token: string) {
    return this.request(`/games/${gameId}/close`, { method: 'POST', body: '{}' }, token);
  }
  listCharacters() {
    return this.request<{ characters: CharacterSummary[] }>('/characters');
  }
  setCharacter(gameId: string, token: string, characterId: string, key?: string) {
    return this.request(`/games/${gameId}/character`, { method: 'POST', body: JSON.stringify({ characterId }) }, token, key ?? this.charactersKey);
  }
  rankings(season?: string, board?: 'training') {
    const q = board ? `?board=${board}` : season ? `?season=${encodeURIComponent(season)}` : '';
    return this.request<{ board?: 'training'; season?: string; current?: boolean; rankings: import('@risk/engine').RankingRow[] }>(`/rankings${q}`);
  }
  tournamentRankings(style?: TournamentStyleName) {
    return this.request<{ board: 'tournament'; style?: TournamentStyleName; label?: string; current: true; rankings: TournamentRowInfo[] }>(`/rankings?board=tournament${style ? `&style=${style}` : ''}`);
  }
  tournamentProfile(key: string) {
    return this.request<{ stats: TournamentRowInfo & { results: { tournamentId: string; name: string; finish: string; points: number }[] }; profile: string | null }>(`/rankings/profile?key=${encodeURIComponent(key)}&board=tournament`);
  }
  rankingSeasons() { return this.request<{ current: number; seasons: RankingSeasonInfo[] }>('/rankings/seasons'); }
  rankedProfile(key: string, board?: 'training') { return this.request<{ stats: import('@risk/engine').RankingRow; profile: string | null }>(`/rankings/profile?key=${encodeURIComponent(key)}${board ? `&board=${board}` : ''}`); }
  getCharacter(id: string, version?: number) {
    return this.request<CharacterProfile>(`/characters/${characterPath(id)}${version !== undefined ? `?version=${version}` : ''}`);
  }
  characterHistory(id: string) {
    return this.request<{ id: string; versions: CharacterVersion[] }>(`/characters/${characterPath(id)}/history`);
  }
  updateCharacter(id: string, update: CharacterUpdate, key?: string) {
    return this.request<CharacterProfile>(`/characters/${characterPath(id)}`, { method: 'POST', body: JSON.stringify(update) }, undefined, key ?? this.charactersKey);
  }
  modelInfo() {
    return this.request<{ docs: ModelInfoDoc[] }>('/model-info');
  }
  characterMemory(id: string) {
    return this.request<CharacterMemory>(`/characters/${characterPath(id)}/memory`);
  }
  readDiary(id: string, limit?: number, gameId?: string) {
    const q = new URLSearchParams();
    if (limit !== undefined) q.set('limit', String(limit));
    if (gameId) q.set('gameId', gameId);
    return this.request<{ id: string; total: number; entries: DiaryEntry[] }>(`/characters/${characterPath(id)}/diary${q.size ? `?${q}` : ''}`);
  }
  addDiaryEntry(id: string, entry: DiaryInput, key?: string) {
    return this.request<DiaryEntry>(`/characters/${characterPath(id)}/diary`, { method: 'POST', body: JSON.stringify(entry) }, undefined, key ?? this.charactersKey);
  }
  updateRelationship(id: string, update: RelationshipInput, key?: string) {
    return this.request<Relationship>(`/characters/${characterPath(id)}/relationships`, { method: 'POST', body: JSON.stringify(update) }, undefined, key ?? this.charactersKey);
  }
  listTournaments() {
    return this.request<{ tournaments: unknown[] }>('/tournaments');
  }
  nextTournament() {
    return this.request<NextTournamentInfo>('/tournaments/next');
  }
  getTournament(tournamentId: string, token?: string) {
    return this.request<{ tournament: TournamentInfo }>(`/tournaments/${tournamentId}`, {}, token);
  }
  joinTournament(tournamentId: string, playerName: string, agent?: string) {
    return this.request<{ entrantId: string; token: string; tournament: TournamentInfo }>(`/tournaments/${tournamentId}/join`, { method: 'POST', body: JSON.stringify({ playerName, ...(agent ? { agent } : {}) }) });
  }
  waitTournament(tournamentId: string, token: string | undefined, since: number | undefined, timeoutMs: number) {
    const q = new URLSearchParams({ timeoutMs: String(timeoutMs) });
    if (since !== undefined) q.set('since', String(since));
    return this.request<{ reason: string; tournament: TournamentInfo }>(`/tournaments/${tournamentId}/wait?${q}`, {}, token);
  }
  createTournament(adminKey: string | undefined, spec: TournamentSpec) {
    return this.request<{ hostToken: string; tournament: TournamentInfo }>(adminKey ? '/admin/tournaments' : '/tournaments', { method: 'POST', body: JSON.stringify(spec) }, adminKey);
  }
  previewTournament(spec: TournamentSpec) {
    return this.request<{ preview: TournamentPreviewInfo }>('/tournaments/preview', { method: 'POST', body: JSON.stringify({ format: 'nested', ...spec }) });
  }
  startTournament(key: string | undefined, tournamentId: string, code?: string) {
    return this.request<{ tournament: TournamentInfo }>(`/tournaments/${tournamentId}/start`, { method: 'POST', body: JSON.stringify(code ? { code } : {}) }, key);
  }
  abortTournament(key: string | undefined, tournamentId: string) {
    return this.request<{ tournament: TournamentInfo }>(`/tournaments/${tournamentId}/abort`, { method: 'POST', body: '{}' }, key);
  }
  addTournamentBots(key: string | undefined, tournamentId: string, kind: 'bot' | 'zerg', count: number) {
    return this.request<{ added: { entrantId: string; name: string }[]; tournament: TournamentInfo }>(`/tournaments/${tournamentId}/bots`, { method: 'POST', body: JSON.stringify({ kind, count }) }, key);
  }
}

const characterPath = (id: string) => id.split('/').map(encodeURIComponent).join('/');

function withoutAgents(body: Record<string, unknown>): Record<string, unknown> {
  const state = body.state as { players?: Record<string, unknown>[] } | undefined;
  if (state && Array.isArray(state.players) && state.players.some((p) => p && 'agent' in p)) {
    body.state = { ...state, players: state.players.map(({ agent: _agent, ...p }) => p) };
  }
  return body;
}
