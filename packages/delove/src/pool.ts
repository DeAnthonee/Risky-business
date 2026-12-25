import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { EntrantResult } from './tournament-seat.js';

export interface PoolRequest {
  id: string;
  kind: string;
  tournamentId: string;
  n: number;
  claimed: number;
  fog: boolean;
  searchAllowed: boolean;
  status: string;
  mode?: 'takeover';
  takeover?: { gameId: string; playerId: string; name: string };
}

export interface TakeoverClaim {
  requestId: string;
  mode: 'takeover';
  tournamentId: string;
  gameId: string;
  playerId: string;
  token: string;
  search: number;
}

export interface PoolClaim {
  requestId: string;
  tournamentId: string;
  n: number;
  search: number;
  labelPrefix: string;
  firstLabel: number;
  roster?: { rosterId: string; name: string; model: string }[];
}

export interface PoolEntrant {
  tournamentId: string;
  requestId: string;
  name: string;
  token: string;
  agentId: string;
  search: boolean;
  game?: { gameId: string; playerId: string };
  roster?: true;
}

export interface PoolOptions {
  server: string;
  key: string;
  model: string;
  modelFog: boolean;
  maxSeats: number;
  maxSearch: number;
  canPlay?: (model: string, fog: boolean) => boolean;
  play: (e: PoolEntrant) => Promise<EntrantResult>;
  stateFile?: string | null;
  log?: (line: string) => void;
  fetch?: typeof fetch;
}

export class PoolHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const key = (e: PoolEntrant) => `${e.tournamentId}/${e.name}`;

export class SeatPool {
  private readonly inPlay = new Map<string, PoolEntrant>();
  private stopping = false;
  private readonly skipped = new Set<string>();
  private readonly unplayable = new Set<string>();
  private readonly log: (line: string) => void;
  private readonly http: typeof fetch;
  lastError: PoolHttpError | Error | null = null;

  constructor(private readonly o: PoolOptions) {
    this.log = o.log ?? (() => {});
    this.http = o.fetch ?? fetch;
  }

  get seats(): PoolEntrant[] {
    return [...this.inPlay.values()];
  }

  get free(): { free: number; freeSearch: number } {
    const search = this.seats.filter((e) => e.search).length;
    return { free: Math.max(0, this.o.maxSeats - this.inPlay.size), freeSearch: Math.max(0, this.o.maxSearch - search) };
  }

  resume(): number {
    const f = this.o.stateFile;
    if (!f || !existsSync(f)) return 0;
    let saved: PoolEntrant[] = [];
    try {
      saved = (JSON.parse(readFileSync(f, 'utf8')) as { entrants?: PoolEntrant[] }).entrants ?? [];
    } catch (e) {
      this.log(`state file ${f} unreadable (${(e as Error).message}); starting empty`);
    }
    for (const e of saved) this.start(e);
    if (saved.length) this.log(`resumed ${saved.length} seat(s) from ${f}`);
    return saved.length;
  }

  async tick(): Promise<void> {
    if (this.stopping) return;
    const { free, freeSearch } = this.free;
    let list: { requests: PoolRequest[] };
    try {
      list = await this.call('GET', `/seat-requests?kind=delove&modes=takeover&free=${free}&freeSearch=${freeSearch}`);
      this.lastError = null;
    } catch (e) {
      this.lastError = e as Error;
      const s = (e as PoolHttpError).status;
      this.log(
        s === 404
          ? 'seat requests are off on this server (it needs RISK_SEAT_POOL_KEY) or the route is missing'
          : s === 401 || s === 403
            ? 'the server refused the pool key (RISK_SEAT_POOL_KEY)'
            : s === 429
              ? 'the server locked the pool key out for a while (too many wrong keys)'
              : `poll failed: ${(e as Error).message}`,
      );
      return;
    }
    let room = free;
    let searchRoom = freeSearch;
    for (const r of list.requests) {
      if (this.stopping || room <= 0) break;
      if (r.kind !== 'delove' || r.n - r.claimed <= 0 || (r.status !== 'open' && r.status !== 'claimed')) continue;
      if (r.fog && !this.o.modelFog) {
        if (!this.skipped.has(r.id)) this.log(`request ${r.id} (${r.tournamentId}) plays with fog: ${this.o.model} is not fog-trained, left for another pool`);
        this.skipped.add(r.id);
        continue;
      }
      const joined = r.mode === 'takeover' ? await this.takeOver(r, searchRoom) : await this.fill(r, Math.min(r.n - r.claimed, room), searchRoom);
      room -= joined.length;
      searchRoom -= joined.filter((e) => e.search).length;
    }
  }

  private async fill(r: PoolRequest, n: number, searchRoom: number): Promise<PoolEntrant[]> {
    let c: PoolClaim;
    try {
      c = await this.call('POST', `/seat-requests/${r.id}/claim`, { n });
    } catch (e) {
      this.log(`claim of request ${r.id} failed: ${(e as Error).message}`);
      return [];
    }
    const roster = c.roster ?? [];
    const searchSeats = r.fog ? 0 : Math.max(0, Math.min(c.search, searchRoom, c.n - roster.length));
    const canPlay = this.o.canPlay ?? ((m: string, fog: boolean) => m === this.o.model && (!fog || this.o.modelFog));
    const joined: PoolEntrant[] = [];
    let reason = '';
    for (let k = 0; k < c.n; k++) {
      if (this.stopping) {
        reason = 'the pool is stopping';
        break;
      }
      const entry = roster[k];
      const search = !entry && k - roster.length < searchSeats;
      if (entry && !canPlay(entry.model, r.fog)) {
        reason = `${entry.name} plays ${entry.model}, which this pool cannot play${r.fog ? ' at a fog table' : ''}`;
        if (!this.unplayable.has(entry.model)) this.log(`roster model ${entry.model} cannot be played here: copy it into the models folder, or ask the admin to retire it`);
        this.unplayable.add(entry.model);
        continue;
      }
      const name = entry ? entry.name : `${c.labelPrefix} ${c.firstLabel + k - roster.length}`;
      const model = entry ? entry.model : this.o.model;
      const agentId = search ? `${model}+search` : model;
      try {
        const res = await this.call<{ token: string }>(
          'POST',
          `/tournaments/${c.tournamentId}/join`,
          entry ? { seatRequestId: c.requestId, rosterId: entry.rosterId } : { playerName: name, agent: search ? `${model} + search` : model, seatRequestId: c.requestId },
        );
        const e: PoolEntrant = { tournamentId: c.tournamentId, requestId: c.requestId, name, token: res.token, agentId, search, ...(entry ? { roster: true as const } : {}) };
        joined.push(e);
        this.start(e);
      } catch (err) {
        reason = `${name}: ${(err as Error).message}`;
        break;
      }
    }
    try {
      if (joined.length === c.n) await this.call('POST', `/seat-requests/${c.requestId}/done`, { joined: joined.length });
      else await this.call('POST', `/seat-requests/${c.requestId}/failed`, { joined: joined.length, reason });
    } catch (e) {
      this.log(`report for request ${c.requestId} failed: ${(e as Error).message}`);
    }
    this.log(`request ${c.requestId} (${c.tournamentId}): ${joined.length}/${c.n} seats joined${searchSeats ? `, ${Math.min(searchSeats, joined.length)} with search` : ''}${reason ? ` (stopped: ${reason})` : ''}`);
    return joined;
  }

  private async takeOver(r: PoolRequest, searchRoom: number): Promise<PoolEntrant[]> {
    let c: TakeoverClaim;
    try {
      c = await this.call('POST', `/seat-requests/${r.id}/claim`, { n: 1 });
    } catch (e) {
      this.log(`claim of takeover ${r.id} failed: ${(e as Error).message}`);
      return [];
    }
    const search = !r.fog && c.search > 0 && searchRoom > 0;
    const e: PoolEntrant = {
      tournamentId: c.tournamentId,
      requestId: c.requestId,
      name: `${r.takeover?.name ?? c.playerId}-Delove`,
      token: c.token,
      agentId: search ? `${this.o.model}+search` : this.o.model,
      search,
      game: { gameId: c.gameId, playerId: c.playerId },
    };
    let reason = '';
    try {
      const res = await this.http(`${this.base}/api/games/${encodeURIComponent(c.gameId)}`, { headers: { authorization: `Bearer ${c.token}` } });
      if (!res.ok) reason = `the seat token was refused (${res.status})`;
    } catch (err) {
      reason = `the game did not answer (${(err as Error).message})`;
    }
    if (!reason && this.stopping) reason = 'the pool is stopping';
    try {
      if (reason) await this.call('POST', `/seat-requests/${c.requestId}/failed`, { joined: 0, reason });
      else await this.call('POST', `/seat-requests/${c.requestId}/done`, { joined: 1 });
    } catch (err) {
      this.log(`report for takeover ${c.requestId} failed: ${(err as Error).message}`);
    }
    if (reason) {
      this.log(`takeover ${c.requestId} (${c.tournamentId}, game ${c.gameId}): not taken (${reason}); the house bot keeps it`);
      return [];
    }
    this.log(`takeover ${c.requestId} (${c.tournamentId}, game ${c.gameId}): ${e.name} plays the seat${search ? ' with search' : ''}`);
    this.start(e);
    return [e];
  }

  private get base() {
    return this.o.server.replace(/\/+$/, '');
  }

  private start(e: PoolEntrant) {
    this.inPlay.set(key(e), e);
    this.save();
    this.o
      .play(e)
      .then((r) => this.log(`${e.name} (${e.tournamentId}): ${r.status} after ${r.tables} table(s)`))
      .catch((err) => this.log(`${e.name} (${e.tournamentId}) stopped: ${(err as Error).message}`))
      .finally(() => {
        if (this.stopping) return;
        this.inPlay.delete(key(e));
        this.save();
      });
  }

  stop(): void {
    this.stopping = true;
    this.save();
  }

  private save() {
    const f = this.o.stateFile;
    if (!f) return;
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(`${f}.tmp`, JSON.stringify({ entrants: this.seats }, null, 1), { mode: 0o600 });
    renameSync(`${f}.tmp`, f);
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.http(`${this.base}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-seat-pool-key': this.o.key },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) throw new PoolHttpError(`${res.status} ${(json as { error?: string } | null)?.error ?? res.statusText}`, res.status);
    return json as T;
  }
}

export interface ChildLike {
  pid?: number;
  send(message: unknown): unknown;
  on(event: 'message', fn: (m: unknown) => void): unknown;
  on(event: 'exit', fn: (code: number | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type ToChild = { type: 'play'; entrant: PoolEntrant; server: string; pace: number };
export type FromChild = { type: 'end'; key: string; result: EntrantResult } | { type: 'error'; key: string; message: string };

type ChildSlot = { child: ChildLike; seats: Map<string, PoolEntrant>; idle?: NodeJS.Timeout };

export class ChildPool {
  private readonly children: ChildSlot[] = [];
  private readonly waiting = new Map<string, { resolve: (r: EntrantResult) => void; reject: (e: Error) => void }>();
  private stopped = false;

  constructor(
    private readonly procs: number,
    private readonly forkChild: () => ChildLike,
    private readonly server: string,
    private readonly pace: number,
    private readonly log: (line: string) => void = () => {},
    private readonly opts: { perChild?: number; idleMs?: number } = {},
  ) {}

  play(e: PoolEntrant): Promise<EntrantResult> {
    return new Promise((resolve, reject) => {
      this.waiting.set(key(e), { resolve, reject });
      this.assign(e);
    });
  }

  get size(): number {
    return this.children.length;
  }

  private assign(e: PoolEntrant) {
    const slot = this.pick();
    if (slot.idle) clearTimeout(slot.idle);
    slot.idle = undefined;
    slot.seats.set(key(e), e);
    slot.child.send({ type: 'play', entrant: e, server: this.server, pace: this.pace } satisfies ToChild);
  }

  private pick() {
    const load = (s: { seats: Map<string, PoolEntrant> }) => [...s.seats.values()].reduce((a, x) => a + (x.search ? 4 : 1), 0);
    const best = this.children.length ? this.children.reduce((b, s) => (load(s) < load(b) ? s : b)) : null;
    if (!best || (load(best) >= (this.opts.perChild ?? 1) && this.children.length < this.procs)) return this.spawn();
    return best;
  }

  private idleLater(slot: ChildSlot) {
    const ms = this.opts.idleMs ?? 0;
    if (this.stopped || ms <= 0 || slot.seats.size > 0 || slot.idle) return;
    slot.idle = setTimeout(() => {
      slot.idle = undefined;
      if (this.stopped || slot.seats.size > 0) return;
      const i = this.children.indexOf(slot);
      if (i < 0) return;
      this.children.splice(i, 1);
      this.log(`child ${slot.child.pid ?? '?'} idle ${Math.round(ms / 60_000)} min: exits (${this.children.length} left)`);
      slot.child.kill('SIGTERM');
    }, ms);
    slot.idle.unref?.();
  }

  private spawn() {
    const slot: ChildSlot = { child: this.forkChild(), seats: new Map<string, PoolEntrant>() };
    this.children.push(slot);
    slot.child.on('message', (m) => {
      const msg = m as FromChild;
      const w = this.waiting.get(msg.key);
      slot.seats.delete(msg.key);
      this.waiting.delete(msg.key);
      this.idleLater(slot);
      if (!w) return;
      if (msg.type === 'end') w.resolve(msg.result);
      else w.reject(new Error(msg.message));
    });
    slot.child.on('exit', (code) => {
      const i = this.children.indexOf(slot);
      if (i >= 0) this.children.splice(i, 1);
      if (slot.idle) clearTimeout(slot.idle);
      if (this.stopped || slot.seats.size === 0) return;
      this.log(`child ${slot.child.pid ?? '?'} exited (${code}); its ${slot.seats.size} seat(s) go to a new one`);
      for (const e of slot.seats.values()) this.assign(e);
    });
    return slot;
  }

  stop(): void {
    this.stopped = true;
    for (const s of this.children) {
      if (s.idle) clearTimeout(s.idle);
      s.child.kill('SIGTERM');
    }
  }
}
