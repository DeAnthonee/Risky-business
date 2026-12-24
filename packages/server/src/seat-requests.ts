import { existsSync, readFileSync } from 'node:fs';
import { DebouncedFile } from './debounced-file.js';
import { RiskHttpError } from '@risk/mcp';
import type { GameOptions } from '@risk/engine';
import { nameSkeleton } from './player-keys.js';
import { SeasonKeyGuard } from './season-key.js';
import type { HostTier, TourneyAccessConfig } from './tournament-access.js';
import type { TournamentManager, TournamentSnapshot } from './tournaments.js';
import type { GameRoom } from './store.js';

export type SeatRequestStatus = 'open' | 'claimed' | 'done' | 'failed' | 'expired';

export interface SeatRequest {
  id: string;
  kind: 'delove';
  tournamentId: string;
  n: number;
  claimed: number;
  joined: number;
  bound?: string[];
  mode?: 'takeover';
  takeover?: { gameId: string; playerId: string; name: string };
  labelPrefix: string;
  roster?: string[];
  rosterClaimed?: string[];
  rosterJoined?: string[];
  fog: boolean;
  searchAllowed: boolean;
  search: number;
  createdAt: number;
  expiresAt: number | null;
  status: SeatRequestStatus;
  reason?: string;
}

export interface PoolStatus {
  online: boolean;
  free: number;
  freeSearch: number;
  at: number | null;
}

export const POOL_NAME = /^delove(\s|$)/;

export type SeatCaps = Pick<TourneyAccessConfig, 'deloveAdmin' | 'deloveLimited' | 'deloveAtOnce' | 'deloveSearchAtOnce'>;
export const NO_SEAT_CAPS: SeatCaps = { deloveAdmin: 0, deloveLimited: 0, deloveAtOnce: 0, deloveSearchAtOnce: 0 };

export const POOL_STALE_MS = 2 * 60_000;
export const POOL_HEARTBEAT_WRITE_MS = 60_000;

interface Saved {
  requests: SeatRequest[];
  pool: { free: number; freeSearch: number; at: number } | null;
}

export interface JoinClaim {
  requestId: string;
  tournamentId: string;
  n: number;
  search: number;
  labelPrefix: string;
  firstLabel: number;
  roster?: { rosterId: string; name: string; model: string }[];
  options: Partial<GameOptions>;
}

export interface TakeoverClaim {
  requestId: string;
  mode: 'takeover';
  tournamentId: string;
  gameId: string;
  playerId: string;
  token: string;
  n: 1;
  search: number;
  options: Partial<GameOptions>;
}

export class SeatRequests {
  private saved: Saved = { requests: [], pool: null };
  rooms: ((gameId: string) => GameRoom | undefined) | null = null;
  private guard: SeasonKeyGuard;

  constructor(
    private tournaments: TournamentManager,
    private caps: SeatCaps,
    private key: string | null = null,
    file: string | null = null,
    guardFile: string | null = null,
  ) {
    this.out = new DebouncedFile(file, undefined, undefined, 'the seat requests');
    this.guard = new SeasonKeyGuard(key, { perIp: 5, global: 50, lockMs: 3600_000 }, () => this.now(), guardFile, 'seat-pool');
    if (file && existsSync(file)) {
      try {
        this.saved = { ...this.saved, ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<Saved>) };
      } catch (err) {
        console.error('[seat-pool] could not read the requests file:', (err as Error).message);
      }
    }
  }

  get enabled(): boolean {
    return !!this.key;
  }

  private now() {
    return this.tournaments.clock.now();
  }

  private out: DebouncedFile;

  private serialize(): string {
    return JSON.stringify(this.saved);
  }

  private save() {
    this.out.flush(() => this.serialize());
  }

  private saveSoon() {
    this.out.request(() => this.serialize(), POOL_HEARTBEAT_WRITE_MS);
  }

  flush() {
    if (this.out.dirty) this.save();
  }

  authorize(ip: string, key: unknown) {
    if (!this.key) throw new RiskHttpError('Delove seats on request are off (RISK_SEAT_POOL_KEY is not set)', 404);
    if (key === undefined || key === null || key === '') throw new RiskHttpError('The seat pool key is required (x-seat-pool-key)', 401);
    const check = this.guard.check(ip, key);
    if (!check.ok) throw new RiskHttpError(check.status === 403 ? 'Wrong seat pool key' : check.error, check.status);
  }

  private live(): SeatRequest[] {
    return this.saved.requests.filter((r) => r.status === 'open' || r.status === 'claimed');
  }

  private seatsAtOnce(): number {
    return this.live()
      .filter((r) => !this.isRoster(r))
      .reduce((n, r) => n + r.n, 0);
  }

  private isRoster(r: SeatRequest): boolean {
    return !r.mode && !!this.tournaments.get(r.tournamentId)?.scheduled;
  }

  roomFor(tournamentId: string): (() => void) | null {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'registering' || !t.scheduled || t.entrants.length < t.maxEntrants) return null;
    const r = this.requestOf(t.id);
    if (!r || !this.isRoster(r)) return null;
    const seat = [...(r.bound ?? [])].reverse().find((id) => t.entrants.some((e) => e.id === id));
    if (!seat) return null;
    return () => {
      this.tournaments.removeEntrant(t.id, seat);
      r.bound = (r.bound ?? []).filter((id) => id !== seat);
      r.n = Math.max(0, r.n - 1);
      r.claimed = Math.max(0, r.claimed - 1);
      r.joined = Math.min(Math.max(0, r.joined - 1), r.claimed);
      r.search = Math.min(r.search, r.claimed);
      if (r.status === 'open' && r.claimed >= r.n) r.status = r.joined >= r.n ? 'done' : 'claimed';
      this.save();
    };
  }

  checkCreate(tier: HostTier | 'key', delove: number | undefined) {
    if (!delove) return;
    const per = tier === 'admin' || tier === 'key' ? this.caps.deloveAdmin : this.caps.deloveLimited;
    if (per > 0 && delove > per) throw new RiskHttpError(`At most ${per} Delove seats per tournament with this code`, 400);
    const used = this.seatsAtOnce();
    if (this.caps.deloveAtOnce > 0 && used + delove > this.caps.deloveAtOnce)
      throw new RiskHttpError(`Only ${Math.max(0, this.caps.deloveAtOnce - used)} Delove seats are free right now (of ${this.caps.deloveAtOnce}); ask for fewer or try later`, 429);
  }

  openFor(t: TournamentSnapshot, roster?: readonly string[]): SeatRequest | null {
    const n = t.requested?.delove ?? 0;
    if (!n) return null;
    const fog = !!t.options.fogOfWar;
    const r: SeatRequest = {
      id: `SR${t.id}`,
      kind: 'delove',
      tournamentId: t.id,
      n,
      claimed: 0,
      joined: 0,
      labelPrefix: 'Delove',
      fog,
      searchAllowed: !fog,
      search: 0,
      createdAt: this.now(),
      expiresAt: t.scheduled?.startsAt ?? null,
      status: 'open',
      ...(roster?.length ? { roster: [...roster], rosterClaimed: [], rosterJoined: [] } : {}),
    };
    this.saved.requests = [...this.saved.requests.filter((x) => x.id !== r.id), r];
    this.prune();
    this.save();
    return r;
  }

  private requestOf(tournamentId: string): SeatRequest | undefined {
    return this.saved.requests.find((r) => !r.mode && r.tournamentId === tournamentId.toUpperCase() && (r.status === 'open' || r.status === 'claimed' || r.status === 'done'));
  }

  openTakeover(tournamentId: string, gameId: string, playerId: string, name: string, fog: boolean): SeatRequest | null {
    if (!this.key) return null;
    if (this.caps.deloveAtOnce > 0 && this.seatsAtOnce() + 1 > this.caps.deloveAtOnce) return null;
    const r: SeatRequest = {
      id: `TK${gameId}${this.now().toString(36)}`.toUpperCase(),
      kind: 'delove',
      mode: 'takeover',
      takeover: { gameId, playerId, name },
      tournamentId,
      n: 1,
      claimed: 0,
      joined: 0,
      labelPrefix: 'Delove',
      fog,
      searchAllowed: !fog,
      search: 0,
      createdAt: this.now(),
      expiresAt: null,
      status: 'open',
    };
    this.saved.requests = [...this.saved.requests, r];
    this.prune();
    this.save();
    return r;
  }

  checkJoinName(tournamentId: string, name: string) {
    if (POOL_NAME.test(nameSkeleton(name)) && this.requestOf(tournamentId))
      throw new RiskHttpError('Names starting with "Delove" are kept for the Delove seat pool in this tournament', 400);
  }

  checkBind(requestId: unknown, tournamentId: string, rosterId?: string): SeatRequest {
    const r = this.require(String(requestId ?? ''));
    if (r.tournamentId !== tournamentId.toUpperCase()) throw new RiskHttpError('That seat request is for another tournament', 400);
    if (r.status !== 'claimed' && r.status !== 'open') throw new RiskHttpError(`This request is ${r.status}`, 409);
    if ((r.bound ?? []).length >= r.claimed) throw new RiskHttpError('Every claimed seat of this request has joined: claim more first', 409);
    if (rosterId !== undefined) {
      if (!(r.rosterClaimed ?? []).includes(rosterId)) throw new RiskHttpError('That roster name was not handed out by a claim of this request', 409);
      if ((r.rosterJoined ?? []).includes(rosterId)) throw new RiskHttpError('That roster name has already joined', 409);
    }
    return r;
  }

  rosterEntry: ((id: string) => { id: string; name: string; model: string } | undefined) | null = null;

  boundEntrants(tournamentId: string): Set<string> {
    const id = tournamentId.toUpperCase();
    return new Set(this.saved.requests.filter((r) => r.tournamentId === id).flatMap((r) => r.bound ?? []));
  }

  bind(r: SeatRequest, entrantId: string, rosterId?: string) {
    r.bound = [...(r.bound ?? []), entrantId];
    if (rosterId !== undefined) r.rosterJoined = [...(r.rosterJoined ?? []), rosterId];
    this.save();
  }

  list(kind: string | undefined, modes?: string): SeatRequest[] {
    if (kind !== undefined && kind !== 'delove') throw new RiskHttpError('kind must be "delove"', 400);
    const takeovers = (modes ?? '').split(',').map((m) => m.trim()).includes('takeover');
    this.closeGone();
    return this.saved.requests.filter((r) => (r.mode === 'takeover' ? takeovers : true) && (r.status === 'open' || (r.status === 'claimed' && r.claimed < r.n)));
  }

  report(free: unknown, freeSearch: unknown) {
    const n = (v: unknown, k: string) => {
      if (v === undefined) return 0;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 10_000) throw new RiskHttpError(`${k} must be a whole number from 0 to 10000`, 400);
      return v;
    };
    this.saved.pool = { free: n(free, 'free'), freeSearch: n(freeSearch, 'freeSearch'), at: this.now() };
    this.saveSoon();
  }

  pool(): PoolStatus {
    const p = this.saved.pool;
    if (!p) return { online: false, free: 0, freeSearch: 0, at: null };
    return { online: this.now() - p.at < POOL_STALE_MS, free: p.free, freeSearch: p.freeSearch, at: p.at };
  }

  private require(id: string): SeatRequest {
    const r = this.saved.requests.find((x) => x.id === id.toUpperCase());
    if (!r) throw new RiskHttpError('Seat request not found', 404);
    return r;
  }

  claim(id: string, rawN: unknown): JoinClaim | TakeoverClaim {
    this.closeGone();
    const r = this.require(id);
    if (r.status !== 'open' && r.status !== 'claimed') throw new RiskHttpError(`This request is ${r.status}`, 409);
    if (r.mode === 'takeover') return this.claimTakeover(r);
    const left = r.n - r.claimed;
    const n = rawN === undefined ? left : rawN;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) throw new RiskHttpError('n must be a whole number of at least 1', 400);
    if (n > left) throw new RiskHttpError(`Only ${left} seats of this request are left to claim`, 409);
    const t = this.tournaments.get(r.tournamentId)!;
    const searchUsed = this.live().reduce((k, x) => k + x.search, 0);
    const search = r.searchAllowed ? Math.max(0, Math.min(n, (this.caps.deloveSearchAtOnce || Infinity) - searchUsed)) : 0;
    const handed = r.rosterClaimed ?? [];
    const rosterIds = (r.roster ?? []).filter((x) => !handed.includes(x)).slice(0, n);
    const firstLabel = r.claimed - handed.length + 1;
    if (r.roster) r.rosterClaimed = [...handed, ...rosterIds];
    r.claimed += n;
    r.search += search;
    r.status = 'claimed';
    this.save();
    const roster = rosterIds.map((x) => {
      const e = this.rosterEntry?.(x);
      return { rosterId: x, name: e?.name ?? x, model: e?.model ?? 'unknown' };
    });
    return { requestId: r.id, tournamentId: r.tournamentId, n, search, labelPrefix: r.labelPrefix, firstLabel, ...(r.roster ? { roster } : {}), options: { ...t.options } };
  }

  private claimTakeover(r: SeatRequest): TakeoverClaim {
    const room = this.rooms?.(r.takeover!.gameId);
    if (r.status !== 'open' || !room) throw new RiskHttpError('That seat is no longer waiting for a takeover', 409);
    let token: string;
    try {
      token = room.grantStandIn(r.takeover!.playerId, 'delove');
    } catch (err) {
      r.status = 'expired';
      r.reason = (err as Error).message;
      this.save();
      throw new RiskHttpError('That seat is no longer in play', 409);
    }
    const searchUsed = this.live().reduce((k, x) => k + x.search, 0);
    const search = r.searchAllowed && searchUsed < (this.caps.deloveSearchAtOnce || Infinity) ? 1 : 0;
    r.claimed = 1;
    r.search = search;
    r.status = 'claimed';
    this.save();
    return { requestId: r.id, mode: 'takeover', tournamentId: r.tournamentId, gameId: r.takeover!.gameId, playerId: r.takeover!.playerId, token, n: 1, search, options: { ...room.state.options } };
  }

  finish(id: string, outcome: 'done' | 'failed', joined: unknown, reason: unknown) {
    const r = this.require(id);
    if (r.mode === 'takeover') {
      if (r.status !== 'claimed' && r.status !== 'done') throw new RiskHttpError(`This request is ${r.status}`, 409);
      if (outcome === 'failed') {
        r.status = 'failed';
        r.reason = String(reason ?? '').slice(0, 200) || 'the Delove takeover failed';
        this.rooms?.(r.takeover!.gameId)?.handBackToBot(r.takeover!.playerId, r.reason);
      } else {
        r.joined = 1;
        r.status = 'done';
      }
      this.save();
      return r;
    }
    if (r.status !== 'claimed' && r.status !== 'done') throw new RiskHttpError(`This request is ${r.status}`, 409);
    const j = joined === undefined ? 0 : joined;
    if (typeof j !== 'number' || !Number.isInteger(j) || j < 0 || j > r.claimed) throw new RiskHttpError(`joined must be a whole number from 0 to ${r.claimed}`, 400);
    if (outcome === 'failed') {
      r.joined = Math.min(r.claimed, r.joined + j);
      r.claimed = r.joined;
      r.search = Math.min(r.search, r.joined);
      if (r.roster) r.rosterClaimed = [...(r.rosterJoined ?? [])];
      r.status = r.joined >= r.n ? 'done' : 'open';
      r.reason = String(reason ?? '').slice(0, 200) || undefined;
    } else {
      r.joined = Math.min(r.claimed, r.joined + j);
      r.status = r.joined >= r.n ? 'done' : r.claimed >= r.n ? 'claimed' : 'open';
    }
    this.save();
    return r;
  }

  onStart(t: TournamentSnapshot) {
    const r = this.requestOf(t.id);
    if (!r) return;
    const filled = (r.bound ?? []).filter((id) => t.entrants.some((e) => e.id === id)).length;
    const missing = Math.max(0, Math.min(r.n - filled, t.maxEntrants - t.entrants.length));
    if (missing > 0) this.tournaments.addBots(t.id, 'zerg', missing);
    r.joined = Math.max(r.joined, Math.min(filled, r.n));
    r.status = r.joined >= r.n ? 'done' : 'expired';
    if (missing > 0) r.reason = `${missing} Delove seat${missing === 1 ? '' : 's'} not filled by the start: Zergs took them`;
    this.save();
  }

  private closeGone() {
    let changed = false;
    for (const r of this.live()) {
      if (r.mode === 'takeover') {
        const room = this.rooms?.(r.takeover!.gameId);
        if (!room || room.closed || room.decidedAt !== null || room.state.phase === 'finished') {
          r.status = r.status === 'claimed' ? 'done' : 'expired';
          if (r.status === 'expired') r.reason ??= 'the table ended';
          changed = true;
        }
        continue;
      }
      const t = this.tournaments.get(r.tournamentId);
      if (!t || t.status !== 'registering') {
        r.status = 'expired';
        r.reason ??= 'the tournament is no longer registering';
        changed = true;
      }
    }
    if (changed) this.save();
  }

  private prune() {
    const closed = this.saved.requests.filter((r) => r.status !== 'open' && r.status !== 'claimed');
    if (closed.length <= 200) return;
    const drop = new Set(closed.sort((a, b) => a.createdAt - b.createdAt).slice(0, closed.length - 200).map((r) => r.id));
    this.saved.requests = this.saved.requests.filter((r) => !drop.has(r.id));
  }

  get(id: string): SeatRequest | undefined {
    return this.saved.requests.find((x) => x.id === id.toUpperCase());
  }
}
