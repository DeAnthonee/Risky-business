import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { sameSecret } from './season-key.js';
import { RiskHttpError } from '@risk/mcp';
import type { CreateTournamentSpec, TournamentManager } from './tournaments.js';

export type HostTier = 'admin' | 'limited' | 'open';

export interface TourneyAccessConfig {
  adminCode: string | null;
  limitedCode: string | null;
  strict: boolean;
  limitedPerDay: number;
  createsPerDay: number;
  maxActive: number;
  maxActiveLimited: number;
  seatsAdmin: number;
  seatsLimited: number;
  maxLiveSeats: number;
  deloveAdmin: number;
  deloveLimited: number;
  deloveAtOnce: number;
  deloveSearchAtOnce: number;
  lagBrakeMs: number;
  expireMs: number;
  scheduledExpireMs: number;
  attempts: { perIp: number; windowMs: number; lockMs: number; global: number; globalWindowMs: number };
}

const H = 3600_000;

export const DEFAULT_TOURNEY_ACCESS: TourneyAccessConfig = {
  adminCode: null,
  limitedCode: null,
  strict: true,
  limitedPerDay: 5,
  createsPerDay: 20,
  maxActive: 2,
  maxActiveLimited: 1,
  seatsAdmin: 128,
  seatsLimited: 64,
  maxLiveSeats: 200,
  deloveAdmin: 40,
  deloveLimited: 16,
  deloveAtOnce: 48,
  deloveSearchAtOnce: 20,
  lagBrakeMs: 100,
  expireMs: 24 * H,
  scheduledExpireMs: 2 * H,
  attempts: { perIp: 5, windowMs: 15 * 60_000, lockMs: H, global: 50, globalWindowMs: H },
};

export const TESTING_TOURNEY_ACCESS: TourneyAccessConfig = {
  ...DEFAULT_TOURNEY_ACCESS,
  strict: false,
  maxActive: 10,
  maxActiveLimited: 5,
  createsPerDay: 200,
  limitedPerDay: 50,
  maxLiveSeats: 1000,
  seatsAdmin: 256,
  seatsLimited: 256,
  deloveAdmin: 256,
  deloveLimited: 256,
  deloveAtOnce: 1000,
  attempts: { ...DEFAULT_TOURNEY_ACCESS.attempts, perIp: 0, global: 0 },
};

export const NO_TOURNEY_CAPS: Partial<TourneyAccessConfig> = {
  createsPerDay: 0,
  limitedPerDay: 0,
  maxActive: 0,
  maxActiveLimited: 0,
  seatsAdmin: 0,
  seatsLimited: 0,
  maxLiveSeats: 0,
  deloveAdmin: 0,
  deloveLimited: 0,
  deloveAtOnce: 0,
  deloveSearchAtOnce: 0,
  lagBrakeMs: 0,
  expireMs: 0,
  scheduledExpireMs: 0,
};

export const CANCEL_EXPIRED = 'expired: never started';

export function tourneyAccessFromEnv(env: NodeJS.ProcessEnv): TourneyAccessConfig {
  const strict = env.RISK_TOURNEY_STRICT === '1';
  const d = strict ? DEFAULT_TOURNEY_ACCESS : TESTING_TOURNEY_ACCESS;
  const int = (name: string, fallback: number) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const v = Number(raw);
    return Number.isInteger(v) && v >= 0 ? v : fallback;
  };
  return {
    ...d,
    adminCode: env.RISK_TOURNEY_ADMIN_CODE || null,
    limitedCode: env.RISK_TOURNEY_LIMITED_CODE || null,
    strict,
    limitedPerDay: int('RISK_TOURNEY_LIMITED_PER_DAY', d.limitedPerDay),
    createsPerDay: int('RISK_TOURNEY_CREATES_PER_DAY', d.createsPerDay),
    maxActive: int('RISK_TOURNEY_MAX_ACTIVE', d.maxActive),
    maxActiveLimited: int('RISK_TOURNEY_MAX_ACTIVE_LIMITED', d.maxActiveLimited),
    seatsAdmin: int('RISK_TOURNEY_SEATS_ADMIN', d.seatsAdmin),
    seatsLimited: int('RISK_TOURNEY_SEATS_LIMITED', d.seatsLimited),
    maxLiveSeats: int('RISK_TOURNEY_MAX_LIVE_SEATS', d.maxLiveSeats),
    deloveAdmin: int('RISK_TOURNEY_DELOVE_ADMIN', d.deloveAdmin),
    deloveLimited: int('RISK_TOURNEY_DELOVE_LIMITED', d.deloveLimited),
    deloveAtOnce: int('RISK_TOURNEY_DELOVE_AT_ONCE', d.deloveAtOnce),
    deloveSearchAtOnce: int('RISK_TOURNEY_DELOVE_SEARCH_AT_ONCE', d.deloveSearchAtOnce),
    lagBrakeMs: int('RISK_TOURNEY_LAG_BRAKE_MS', d.lagBrakeMs),
    expireMs: int('RISK_TOURNEY_EXPIRE_HOURS', d.expireMs / H) * H,
    scheduledExpireMs: int('RISK_TOURNEY_SCHEDULED_EXPIRE_HOURS', d.scheduledExpireMs / H) * H,
    attempts: { ...d.attempts, perIp: int('RISK_TOURNEY_ATTEMPTS_PER_IP', d.attempts.perIp), global: int('RISK_TOURNEY_ATTEMPTS_GLOBAL', d.attempts.global) },
  };
}

export function describeTourneyAccess(c: Pick<TourneyAccessConfig, 'adminCode' | 'limitedCode' | 'strict'>): string {
  return `[tourney] codes: admin ${c.adminCode ? 'set' : 'unset'}, limited ${c.limitedCode ? 'set' : 'unset'}, strict ${c.strict ? 'on' : 'off'}`;
}

export function openModeFromEnv(env: NodeJS.ProcessEnv, config: Pick<TourneyAccessConfig, 'adminCode' | 'limitedCode'>): boolean {
  const raw = env.RISK_TOURNAMENTS_OPEN;
  if (raw === undefined || raw === '') return !(config.adminCode || config.limitedCode);
  return raw !== '0';
}

interface Saved {
  day: string;
  creates: number;
  limited: number;
  tiers: Record<string, HostTier>;
  byIp: Record<string, { fails: number[]; until: number }>;
  globalFails: number[];
}

export class TournamentAccess {
  readonly config: TourneyAccessConfig;
  private saved: Saved;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private tournaments: TournamentManager,
    config: Partial<TourneyAccessConfig> = {},
    private file: string | null = null,
    private lagMs: () => number = () => 0,
  ) {
    this.config = { ...DEFAULT_TOURNEY_ACCESS, ...config, attempts: { ...DEFAULT_TOURNEY_ACCESS.attempts, ...(config.attempts ?? {}) } };
    this.saved = { day: this.today(), creates: 0, limited: 0, tiers: {}, byIp: {}, globalFails: [] };
    if (file && existsSync(file)) {
      try {
        this.saved = { ...this.saved, ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<Saved>) };
      } catch (err) {
        console.error('[tourney] could not read the access file:', (err as Error).message);
      }
    }
    if (this.config.attempts.perIp === 0 && this.config.attempts.global === 0 && (Object.keys(this.saved.byIp).length || this.saved.globalFails.length)) {
      this.saved = { ...this.saved, byIp: {}, globalFails: [] };
      this.save();
    }
  }

  get codesSet(): boolean {
    return !!(this.config.adminCode || this.config.limitedCode);
  }

  private ignoredLogged = false;

  usable(code: unknown): boolean {
    const given = code !== undefined && code !== null && code !== '';
    if (!given) return false;
    if (this.codesSet) return true;
    if (!this.ignoredLogged) {
      this.ignoredLogged = true;
      console.info('[tourney] code given but no codes set; ignored');
    }
    return false;
  }

  openStart(open: boolean): boolean {
    return !this.codesSet && open;
  }

  private now() {
    return this.tournaments.clock.now();
  }

  private today() {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  private save() {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.saved));
      renameSync(tmp, this.file);
    } catch (err) {
      console.error('[tourney] could not save the access file:', (err as Error).message);
    }
  }

  private rollDay() {
    const day = this.today();
    if (this.saved.day !== day) this.saved = { ...this.saved, day, creates: 0, limited: 0 };
  }

  checkCode(ip: string, code: unknown): 'admin' | 'limited' {
    if (!this.codesSet) throw new RiskHttpError('No tournament codes are set on this server (RISK_TOURNEY_ADMIN_CODE / RISK_TOURNEY_LIMITED_CODE)', 400);
    const { attempts } = this.config;
    const t = this.now();
    this.saved.globalFails = this.saved.globalFails.filter((at) => t - at < attempts.globalWindowMs);
    for (const [k, e] of Object.entries(this.saved.byIp)) {
      e.fails = e.fails.filter((at) => t - at < attempts.windowMs);
      if (e.until <= t && e.fails.length === 0) delete this.saved.byIp[k];
    }
    const mine = this.saved.byIp[ip];
    if (attempts.perIp > 0 && mine && mine.until > t) throw this.locked(mine.until - t);
    if (attempts.global > 0 && this.saved.globalFails.length >= attempts.global) throw this.locked(attempts.globalWindowMs - (t - this.saved.globalFails[0]));
    const given = typeof code === 'string' && code.length > 0 && code.length <= 200 ? code : null;
    const admin = given !== null && !!this.config.adminCode && sameSecret(given, this.config.adminCode);
    const limited = given !== null && !!this.config.limitedCode && sameSecret(given, this.config.limitedCode);
    if (admin || limited) {
      if (this.saved.byIp[ip]) {
        delete this.saved.byIp[ip];
        this.save();
      }
      return admin ? 'admin' : 'limited';
    }
    console.warn(`[tourney] wrong tournament code from ${ip}`);
    if (attempts.perIp === 0 && attempts.global === 0) return this.wrong();
    const e = (this.saved.byIp[ip] ??= { fails: [], until: 0 });
    if (attempts.perIp > 0) e.fails.push(t);
    if (attempts.global > 0) this.saved.globalFails.push(t);
    if (attempts.perIp > 0 && e.fails.length >= attempts.perIp) {
      e.until = t + attempts.lockMs;
      e.fails = [];
    }
    this.save();
    if (e.until > t) throw this.locked(e.until - t);
    return this.wrong();
  }

  private wrong(): never {
    throw new RiskHttpError('Wrong tournament code', 403);
  }

  private locked(ms: number): RiskHttpError {
    const min = Math.max(1, Math.ceil(ms / 60_000));
    return new RiskHttpError(`Too many wrong tournament codes; try again in ${min} min`, 429);
  }

  hostTier(ip: string, code: unknown, open: boolean): HostTier {
    if (this.usable(code)) return this.checkCode(ip, code);
    if (open) return 'open';
    if (this.codesSet) throw new RiskHttpError('Creating a tournament needs a tournament code', 401);
    throw new RiskHttpError('Only the host can create tournaments: it needs the admin key', 403);
  }

  checkCreate(tier: HostTier, spec: CreateTournamentSpec): CreateTournamentSpec {
    const c = this.config;
    if (c.lagBrakeMs > 0 && this.lagMs() > c.lagBrakeMs)
      throw new RiskHttpError('The server is busy right now; new tournaments are paused until it catches up. Try again in a few minutes', 503);
    this.expire();
    this.rollDay();
    if (c.createsPerDay > 0 && this.saved.creates >= c.createsPerDay) throw new RiskHttpError(`The site has made its ${c.createsPerDay} tournaments for today (UTC); try again tomorrow`, 429);
    if (tier === 'limited' && c.limitedPerDay > 0 && this.saved.limited >= c.limitedPerDay) throw new RiskHttpError(`This code has made its ${c.limitedPerDay} tournaments for today (UTC); try again tomorrow`, 429);
    const active = [...this.tournaments.tournaments.values()].filter((t) => t.status !== 'finished');
    if (c.maxActive > 0 && active.length >= c.maxActive) throw new RiskHttpError(`${c.maxActive} tournaments are already registering or running; try again when one has finished`, 429);
    if (tier !== 'admin' && c.maxActiveLimited > 0 && active.filter((t) => this.saved.tiers[t.id] && this.saved.tiers[t.id] !== 'admin').length >= c.maxActiveLimited)
      throw new RiskHttpError(`A tournament made with this code is already registering or running (at most ${c.maxActiveLimited} at once)`, 429);
    const seats = (tier === 'admin' ? c.seatsAdmin : c.seatsLimited) || Infinity;
    const counted = (spec.zergs ?? 0) + (spec.delove ?? 0) + (spec.open ?? 0);
    const fallback = spec.format === 'nested' ? 128 : 64;
    const maxEntrants = spec.maxEntrants ?? (counted > 0 ? counted : Math.min(seats, fallback));
    if ((spec.maxEntrants !== undefined || counted > 0) && maxEntrants > seats) throw new RiskHttpError(`maxEntrants can be at most ${seats} with this code`, 400);
    const reserved = active.reduce((n, t) => n + t.maxEntrants, 0);
    if (c.maxLiveSeats > 0 && reserved + maxEntrants > c.maxLiveSeats)
      throw new RiskHttpError(`Only ${Math.max(0, c.maxLiveSeats - reserved)} tournament seats are free right now (of ${c.maxLiveSeats}); lower maxEntrants or try later`, 429);
    return { ...spec, maxEntrants };
  }

  recordCreate(tier: HostTier, tournamentId: string) {
    this.rollDay();
    this.saved.creates++;
    if (tier === 'limited') this.saved.limited++;
    this.saved.tiers[tournamentId] = tier;
    for (const id of Object.keys(this.saved.tiers)) if (!this.tournaments.get(id)) delete this.saved.tiers[id];
    this.save();
  }

  canStart(ip: string, code: unknown, id: string): boolean {
    const tier = this.checkCode(ip, code);
    if (tier === 'admin') return true;
    const made = this.saved.tiers[id.toUpperCase()];
    return made === undefined || made === 'limited' || made === 'open';
  }

  expire(): string[] {
    const t = this.now();
    const out: string[] = [];
    for (const x of this.tournaments.tournaments.values()) {
      if (x.status !== 'registering') continue;
      const late = x.scheduled
        ? this.config.scheduledExpireMs > 0 && t > x.scheduled.startsAt + this.config.scheduledExpireMs
        : this.config.expireMs > 0 && t > x.createdAt + this.config.expireMs;
      if (!late) continue;
      this.tournaments.cancel(x.id, CANCEL_EXPIRED);
      console.log(`[tourney] ${x.id} called off (${CANCEL_EXPIRED})`);
      out.push(x.id);
    }
    return out;
  }

  startSweeper(everyMs = 5 * 60_000) {
    this.stopSweeper();
    this.expire();
    this.sweepTimer = setInterval(() => this.expire(), everyMs);
    this.sweepTimer.unref();
  }

  stopSweeper() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}
