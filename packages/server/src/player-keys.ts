import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { RuleError } from '@risk/engine';
import { ZERG_NAMES } from './bot.js';
import { RateLimiter } from './rate-limit.js';

export interface PlayerAccount {
  id: string;
  name: string;
  hash: string;
  createdAt: number;
  rotatedAt?: number;
  revokedAt?: number;
}

export interface PlayerInfo {
  playerId: string;
  name: string;
  createdAt: number;
  revoked?: true;
}

export interface PlayerKeyLimits {
  perIpPerDay: number;
  perDay: number;
}

export const DEFAULT_PLAYER_KEY_LIMITS: PlayerKeyLimits = { perIpPerDay: 3, perDay: 100 };
const DAY_MS = 24 * 3600_000;
export const PLAYER_KEY_HEADER = 'x-player-key';

export function playerKeyConfigFromEnv(env: NodeJS.ProcessEnv): { enabled: boolean; limits: PlayerKeyLimits } {
  const int = (key: string, fallback: number) => {
    const n = Number(env[key]);
    return env[key] !== undefined && env[key] !== '' && Number.isInteger(n) && n >= 0 ? n : fallback;
  };
  return {
    enabled: env.RISK_PLAYER_KEYS !== '0',
    limits: { perIpPerDay: int('RISK_PLAYER_KEYS_PER_IP_DAY', DEFAULT_PLAYER_KEY_LIMITS.perIpPerDay), perDay: int('RISK_PLAYER_KEYS_PER_DAY', DEFAULT_PLAYER_KEY_LIMITS.perDay) },
  };
}

export class PlayerKeyLimitError extends Error {
  constructor(
    message: string,
    readonly status: 403 | 429,
    readonly retryAfterSec?: number,
  ) {
    super(message);
  }
}

const digest = (key: string) => createHash('sha256').update(key).digest();
const newKey = () => `rk_${randomBytes(24).toString('base64url')}`;
const newPlayerId = () => `pk_${randomBytes(6).toString('base64url')}`;
const CONFUSABLES: Record<string, string> = {
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', ѕ: 's', і: 'i', ї: 'i', ј: 'j', ԁ: 'd', ԛ: 'q', ԝ: 'w',
  α: 'a', β: 'b', ε: 'e', η: 'n', ι: 'i', κ: 'k', μ: 'u', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ω: 'w',
  '0': 'o', '1': 'l', i: 'l', '|': 'l',
};

export function nameSkeleton(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/[^\s]/gu, (ch) => CONFUSABLES[ch] ?? ch)
    .replace(/\s+/g, ' ')
    .trim();
}

const normal = nameSkeleton;
const SERVER_WORDS = ['neutral', 'host', 'admin'].map(nameSkeleton);

export function builtInReservedName(name: string): string | null {
  const n = normal(name);
  if (n.includes('zerg') || ZERG_NAMES.some((z) => normal(z) === n)) return 'Zerg names belong to the house bots';
  if (/^(bot|player|agent)( [0-9ol]+)?$/.test(n) || SERVER_WORDS.includes(n)) return 'That name is used by the server';
  if (/^delove(\s|$)/.test(n)) return 'Delove names belong to the Delove seat pool';
  return null;
}

interface SavedFile {
  version: 1;
  players: PlayerAccount[];
  issued: { at: number; ip: string }[];
}

export class PlayerKeyStore {
  private players = new Map<string, PlayerAccount>();
  private byHash = new Map<string, PlayerAccount>();
  private byName = new Map<string, PlayerAccount>();
  private issued: { at: number; ip: string }[] = [];
  enabled = true;
  tryLimiter = new RateLimiter(10, 15 * 60_000);
  reserved: (name: string) => string | null = builtInReservedName;
  seatReserved: (name: string) => string | null = () => null;

  constructor(
    private file: string | null,
    public limits: PlayerKeyLimits = DEFAULT_PLAYER_KEY_LIMITS,
    private now: () => number = Date.now,
  ) {
    if (file && existsSync(file)) {
      try {
        const data = JSON.parse(readFileSync(file, 'utf8')) as SavedFile;
        for (const p of data.players ?? []) this.index(p);
        this.issued = (data.issued ?? []).filter((x) => this.now() - x.at < DAY_MS);
      } catch (err) {
        console.error('[player-keys] could not read the saved players:', (err as Error).message);
      }
    }
  }

  issue(rawName: unknown, ip: string): { player: PlayerInfo; key: string } {
    if (!this.enabled) throw new PlayerKeyLimitError('Player keys are switched off on this server', 403);
    const name = this.checkName(rawName);
    const now = this.now();
    this.issued = this.issued.filter((x) => now - x.at < DAY_MS);
    const retry = (list: { at: number }[]) => Math.max(1, Math.ceil((list[0].at + DAY_MS - now) / 1000));
    const mine = this.issued.filter((x) => x.ip === ip);
    if (mine.length >= this.limits.perIpPerDay) throw new PlayerKeyLimitError(`At most ${this.limits.perIpPerDay} player keys a day from one address`, 429, retry(mine));
    if (this.issued.length >= this.limits.perDay) throw new PlayerKeyLimitError('Too many player keys were issued today: try again tomorrow', 429, retry(this.issued));
    const key = newKey();
    let id = newPlayerId();
    while (this.players.has(id)) id = newPlayerId();
    const account: PlayerAccount = { id, name, hash: digest(key).toString('hex'), createdAt: now };
    this.index(account);
    this.issued.push({ at: now, ip });
    this.save();
    return { player: this.info(account), key };
  }

  verify(key: unknown): PlayerAccount | null {
    if (typeof key !== 'string' || !key.startsWith('rk_') || key.length > 100) return null;
    const d = digest(key);
    const p = this.byHash.get(d.toString('hex'));
    if (!p || p.revokedAt !== undefined) return null;
    return timingSafeEqual(Buffer.from(p.hash, 'hex'), d) ? p : null;
  }

  rotate(key: unknown): { player: PlayerInfo; key: string } | null {
    const p = this.verify(key);
    if (!p) return null;
    this.byHash.delete(p.hash);
    const fresh = newKey();
    p.hash = digest(fresh).toString('hex');
    p.rotatedAt = this.now();
    this.byHash.set(p.hash, p);
    this.save();
    return { player: this.info(p), key: fresh };
  }

  revoke(id: string): boolean {
    const p = this.players.get(id);
    if (!p) return false;
    if (p.revokedAt === undefined) {
      p.revokedAt = this.now();
      this.byHash.delete(p.hash);
      this.save();
    }
    return true;
  }

  get(id: string): PlayerAccount | null {
    return this.players.get(id) ?? null;
  }

  list(): PlayerInfo[] {
    return [...this.players.values()].map((p) => this.info(p));
  }

  isRegistered(name: string): boolean {
    return this.byName.has(normal(name));
  }

  seatName(rawName: string, account: PlayerAccount | null): string {
    if (account) return account.name;
    if (rawName.trim() && this.isRegistered(rawName)) throw new RuleError(`"${rawName.trim()}" is a registered player's name: join with that player's key, or pick another name`);
    const why = rawName.trim() ? this.seatReserved(rawName) : null;
    if (why) throw new RuleError(`"${rawName.trim()}" cannot be used: ${why}; pick another name`);
    return rawName;
  }

  info(p: PlayerAccount): PlayerInfo {
    return { playerId: p.id, name: p.name, createdAt: p.createdAt, ...(p.revokedAt !== undefined ? { revoked: true as const } : {}) };
  }

  private checkName(raw: unknown): string {
    const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    if (name.length < 2 || name.length > 24) throw new RuleError('A player name is 2-24 characters');
    if (!/^[\p{L}\p{N} ._'-]+$/u.test(name)) throw new RuleError('A player name uses letters, digits, spaces and . _ \' - only');
    const why = this.reserved(name) ?? builtInReservedName(name);
    if (why) throw new RuleError(`"${name}" cannot be registered: ${why}`);
    if (this.isRegistered(name)) throw new RuleError(`"${name}" is already registered`);
    return name;
  }

  private index(p: PlayerAccount) {
    this.players.set(p.id, p);
    this.byName.set(normal(p.name), p);
    if (p.revokedAt === undefined) this.byHash.set(p.hash, p);
  }

  private save() {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const data: SavedFile = { version: 1, players: [...this.players.values()], issued: this.issued };
      writeFileSync(this.file + '.tmp', JSON.stringify(data));
      renameSync(this.file + '.tmp', this.file);
    } catch (err) {
      console.error('[player-keys] could not save the players:', (err as Error).message);
    }
  }
}
