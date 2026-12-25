import { blitzOdds, commitForOdds, getMap, type Action, type GameView, type MapDef, type PlayerId, type TerritoryId } from '@risk/engine';
import { chooseMove } from './view-state.js';
import { planElimination, type KillPlan } from './eliminations.js';
import { planConquest, findCapRun, type Campaign, type CampaignOptions } from './campaigns.js';
import { isModelName, isZergName } from './pings.js';
import { naturalEnemies, pockets, sweepOpportunities, type SeatIntel } from './strategy.js';

export type WinPath = 'diplomacy' | 'bonuses' | 'cards' | 'capitals' | 'kills' | 'hopeless';
export const WIN_PATHS: readonly WinPath[] = ['diplomacy', 'bonuses', 'cards', 'capitals', 'kills', 'hopeless'];

export interface Plan {
  focus?: string | null;
  target?: PlayerId | null;
  avoid?: PlayerId[];
  noAttack?: TerritoryId[];
  aggression?: number;
  riskTolerance?: number;
  capitalGarrison?: number;
  moveCapitalStack?: boolean;
  capital?: string | null;
  purposeMin?: number;
  borderGuard?: number;
  fortify?: boolean;
  stallPressure?: boolean;
  cardChance?: number;
  skipCard?: boolean;
  skipCardReason?: string;
  winPath?: WinPath | null;
  winPlan?: string;
  commitArmies?: number;
  placeOn?: TerritoryId[] | TerritoryId;
  route?: TerritoryId[];
  fortifyTo?: TerritoryId | null;
  stopAfterBonus?: boolean;
  stopAfterRoute?: boolean;
}

interface CleanPlan {
  focusTerritory: TerritoryId | null;
  focusContinent: string | null;
  target: PlayerId | null;
  avoid: Set<PlayerId>;
  noAttack: Set<TerritoryId>;
  aggression: number;
  riskTolerance: number;
  capitalGarrison: number | null;
  moveCapitalStack: boolean;
  capital: TerritoryId | null;
  purposeMin: number;
  borderGuard: number;
  fortify: boolean;
  stallPressure: boolean;
  cardChance: number;
  skipCard: boolean;
  winPath: WinPath | null;
  commitArmies: number;
  placeOn: TerritoryId[];
  route: TerritoryId[];
  fortifyTo: TerritoryId | null;
  stopAfterBonus: boolean;
  stopAfterRoute: boolean;
}

const DEFAULT_AGGRESSION = 0.5;
const DEFAULT_CAPITAL_GARRISON = 4;
const SOFT_CAPITAL_FEW = 3;
const DEFAULT_PURPOSE_MIN = 0.5;
const CARD_CHANCE = 0.8;
const PROGRESSIVE_CARD_CHANCE = 0.6;
const MIN_THRESHOLD = 0.5;
const MIN_COMMIT = 4;
const DIP_BASE = 0.5;
const DIP_PURPOSE = 3;

export function cleanPlan(plan: Plan | null | undefined, view: GameView, me: PlayerId): CleanPlan {
  const map = getMap(view.options.map);
  const players = new Set(view.players.filter((p) => p.alive && p.id !== me).map((p) => p.id));
  const raw = (plan ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const num = (v: unknown, lo: number, hi: number): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null);
  const flag = (v: unknown, dflt: boolean) => (typeof v === 'boolean' ? v : dflt);
  const focus = str(raw.focus);
  const target = str(raw.target);
  const capital = str(raw.capital);
  const path = WIN_PATHS.find((w) => w === raw.winPath) ?? null;
  const cleanTarget = target && players.has(target) ? target : null;
  const avoidList = (Array.isArray(raw.avoid) ? raw.avoid : []).filter((x): x is string => typeof x === 'string' && players.has(x));

  const livingZergs = view.players.filter((p) => p.alive && !p.isNeutral && isZergName(p.name));
  const hasZergSwarm = livingZergs.length >= 2;
  if (hasZergSwarm) {
    const fellowLLMs = view.players.filter((p) => p.alive && !p.isNeutral && p.id !== me && !isModelName(p.name));
    for (const llm of fellowLLMs) {
      if (!avoidList.includes(llm.id)) avoidList.push(llm.id);
    }
  }

  const avoidFiltered = avoidList.filter((id) => {
    const p = view.players.find((x) => x.id === id);
    return p && !isModelName(p.name);
  });

  const avoidSet = new Set(avoidFiltered);
  if (cleanTarget) avoidSet.delete(cleanTarget);

  const winPath = path === 'hopeless' && !cleanTarget ? null : path;
  const quiet = winPath === 'cards' || winPath === 'diplomacy';
  const aggression = num(raw.aggression, 0, 1) ?? (quiet ? 0.3 : winPath === 'hopeless' ? 1 : DEFAULT_AGGRESSION);
  const garrison = num(raw.capitalGarrison, 1, 200);
  const reason = typeof raw.skipCardReason === 'string' ? raw.skipCardReason.trim() : '';
  return {
    focusTerritory: focus && map.isTerritory(focus) ? focus : null,
    focusContinent: focus && map.continentById[focus] ? focus : null,
    target: cleanTarget,
    avoid: avoidSet,
    noAttack: new Set((Array.isArray(raw.noAttack) ? raw.noAttack : []).filter((x): x is string => typeof x === 'string' && map.isTerritory(x))),
    aggression,
    riskTolerance: num(raw.riskTolerance, 0, 1) ?? aggression,
    capitalGarrison: garrison === null ? null : Math.round(garrison),
    moveCapitalStack: raw.moveCapitalStack === true,
    capital: capital && map.isTerritory(capital) ? capital : null,
    purposeMin: num(raw.purposeMin, 0, 10) ?? (quiet ? 1.5 : DEFAULT_PURPOSE_MIN),
    borderGuard: num(raw.borderGuard, 0, 2) ?? 1,
    fortify: flag(raw.fortify, true),
    stallPressure: flag(raw.stallPressure, true),
    cardChance: num(raw.cardChance, 0.3, 0.95) ?? PROGRESSIVE_CARD_CHANCE,
    skipCard: raw.skipCard === true && reason.length > 0,
    winPath,
    commitArmies: Math.round(num(raw.commitArmies, 1, 500) ?? 0),
    placeOn: [...new Set((Array.isArray(raw.placeOn) ? raw.placeOn : typeof raw.placeOn === 'string' ? [raw.placeOn] : []).filter((x): x is string => typeof x === 'string' && map.isTerritory(x)))],
    route: [...new Set((Array.isArray(raw.route) ? raw.route : typeof raw.route === 'string' ? [raw.route] : []).filter((x): x is string => typeof x === 'string' && map.isTerritory(x)))],
    fortifyTo: typeof raw.fortifyTo === 'string' && map.isTerritory(raw.fortifyTo) ? raw.fortifyTo : null,
    stopAfterBonus: flag(raw.stopAfterBonus, winPath === 'bonuses' || winPath === 'cards' || winPath === 'diplomacy'),
    stopAfterRoute: flag(raw.stopAfterRoute, true),
  };
}

export class StallTracker {
  stall = 0;
  private turn = -1;
  private conquered = false;
  observe(view: GameView, me: PlayerId) {
    if (view.currentPlayer !== me || view.phase === 'finished') return;
    if (view.turnNumber !== this.turn) {
      if (this.turn >= 0) this.stall = this.conquered ? 0 : this.stall + 1;
      this.turn = view.turnNumber;
      this.conquered = false;
    }
    if (view.players.find((p) => p.id === me)?.conqueredThisTurn) this.conquered = true;
  }
}

export function isLegalAction(view: GameView, action: Action): boolean {
  const lm = view.legal;
  if (!lm || !lm.yourTurn) return false;
  const whole = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1;
  switch (action.type) {
    case 'occupy':
      return !!lm.pendingConquest && whole(action.armies) && action.armies >= lm.pendingConquest.minArmies && action.armies <= lm.pendingConquest.maxArmies;
    case 'choose_capital':
      return lm.capitalChoices.includes(action.territory);
    case 'trade':
      return lm.tradeableSets.some((s) => s.length === action.cardIds.length && s.every((id) => action.cardIds.includes(id)));
    case 'place': {
      if (lm.pendingConquest) return false;
      let sum = 0;
      for (const [t, n] of Object.entries(action.placements)) {
        if (!whole(n) || !lm.canPlaceOn.includes(t)) return false;
        sum += n;
      }
      return sum >= 1 && sum <= lm.placeLimit;
    }
    case 'attack': {
      const a = lm.attacks.find((x) => x.from === action.from && x.to === action.to);
      if (!a) return false;
      if (action.stopAt !== undefined && !(whole(action.stopAt) && action.stopAt <= (view.territories[action.from]?.armies ?? 0) - 1)) return false;
      return true;
    }
    case 'end_attack':
      return lm.canEndAttack;
    case 'fortify':
      return whole(action.armies) && lm.fortifies.some((f) => f.from === action.from && f.to === action.to && action.armies <= f.maxArmies);
    case 'end_turn':
      return lm.canEndTurn;
    default:
      return false;
  }
}

export function choosePlannedAction(view: GameView, me: PlayerId, plan: Plan | null, random: () => number = Math.random, stall = 0, ctx: ChooserContext = {}): Action | null {
  return choosePlannedActionWithReason(view, me, plan, random, stall, ctx).action;
}

export interface ChooserContext {
  intel?: SeatIntel;
}

export function choosePlannedActionWithReason(view: GameView, me: PlayerId, plan: Plan | null, random: () => number = Math.random, stall = 0, ctx: ChooserContext = {}): { action: Action | null; reason: string } {
  if (!view.legal?.yourTurn) return { action: null, reason: '' };
  try {
    const chooser = new Chooser(view, me, cleanPlan(plan, view, me), random, stall, ctx);
    const action = chooser.choose();
    if (action && isLegalAction(view, action)) return { action, reason: chooser.reason };
  } catch {
  }
  return { action: chooseMove(view, me, random), reason: 'engine bot fallback' };
}

const oddsCache = new Map<string, number>();

export function winChance(commit: number, defenders: number, limit: number, balancedOn: boolean): number {
  if (defenders <= 0) return 1;
  if (commit < 1) return 0;
  let a = commit;
  let d = defenders;
  const big = Math.max(a, d);
  if (big > 80) {
    const k = big / 80;
    a = Math.max(1, Math.round(a / k));
    d = Math.max(1, Math.round(d / k));
  }
  const key = `${a}:${d}:${limit}:${balancedOn ? 1 : 0}`;
  let p = oddsCache.get(key);
  if (p === undefined) {
    const o = blitzOdds(a + 1, d, limit, 1);
    p = balancedOn ? o.balancedWin : o.win;
    if (oddsCache.size > 20000) oddsCache.clear();
    oddsCache.set(key, p);
  }
  return p;
}

interface Scored {
  from: TerritoryId;
  to: TerritoryId;
  score: number;
  why?: string;
  purpose: number;
  p: number;
  keep: number;
}

class Chooser {
  private map: MapDef;
  private blizzards: Set<TerritoryId>;
  private capitalOf = new Map<TerritoryId, PlayerId>();
  private myCapitals = new Set<TerritoryId>();
  private lm: NonNullable<GameView['legal']>;
  private conquered: boolean;
  private balanced: boolean;
  private leader: PlayerId | null = null;
  reason = '';
  private natural = new Set<PlayerId>();
  private sweepOf = new Map<string, PlayerId>();
  private pocketOf = new Set<TerritoryId>();
  private attackers = new Map<PlayerId, string>();

  constructor(
    private view: GameView,
    private me: PlayerId,
    private plan: CleanPlan,
    private random: () => number,
    private stall = 0,
    ctx: ChooserContext = {},
  ) {
    this.map = getMap(view.options.map);
    for (const e of naturalEnemies(view, me)) this.natural.add(e.id);
    for (const pk of pockets(view, me)) for (const t of pk.territories) this.pocketOf.add(t);
    for (const sw of sweepOpportunities(view, me)) if (!this.sweepOf.has(sw.continent)) this.sweepOf.set(sw.continent, sw.owner);
    for (const a of ctx.intel?.recentAttackers ?? []) if (a.brokeBonus && !this.attackers.has(a.id)) this.attackers.set(a.id, a.brokeBonus);
    this.lm = view.legal!;
    this.blizzards = new Set(view.blizzards ?? []);
    if (view.options.capitals) {
      for (const [pid, t] of Object.entries(view.capitals ?? {})) {
        this.capitalOf.set(t, pid);
        if (view.territories[t]?.owner === me) this.myCapitals.add(t);
      }
    }
    this.conquered = view.players.find((p) => p.id === me)?.conqueredThisTurn ?? false;
    this.balanced = !!view.options.balancedBlitz;
    const borderArmies = new Map<PlayerId, number>();
    for (const t of this.map.territoryIds) {
      if (view.territories[t]?.owner !== me) continue;
      for (const n of this.map.adjacency[t]) {
        const ts = view.territories[n];
        if (!ts || ts.hidden || !ts.owner || ts.owner === me || this.blizzards.has(n)) continue;
        borderArmies.set(ts.owner, (borderArmies.get(ts.owner) ?? 0) + ts.armies);
      }
    }
    const rivals = view.players.filter((p) => p.alive && !p.isNeutral && p.id !== me);
    if (rivals.length > 0 && rivals.every((p) => p.territoryCount !== null)) {
      let best = -1;
      for (const p of rivals) {
        const score = (p.territoryCount ?? 0) * 1000 + (p.income?.total ?? 0) * 20 + (p.armyCount ?? 0);
        if (score > best) ((best = score), (this.leader = p.id));
      }
    } else if (rivals.length > 0) {
      let best = -1;
      for (const p of rivals) {
        const score = (p.income?.total ?? 0) * 100 + (borderArmies.get(p.id) ?? 0);
        if (score > best) ((best = score), (this.leader = p.id));
      }
    }
  }

  private owner(t: TerritoryId): PlayerId | null {
    return this.view.territories[t]?.owner ?? null;
  }
  private armies(t: TerritoryId): number {
    return this.view.territories[t]?.armies ?? 0;
  }
  private hostile(t: TerritoryId): boolean {
    const s = this.view.territories[t];
    return !!s && !s.hidden && s.owner !== null && s.owner !== this.me && !this.blizzards.has(t);
  }
  private hostileNeighbours(t: TerritoryId): TerritoryId[] {
    return this.map.adjacency[t].filter((n) => this.hostile(n));
  }
  private threat(t: TerritoryId): number {
    return this.hostileNeighbours(t).reduce((n, e) => n + this.armies(e), 0);
  }
  private mine(): TerritoryId[] {
    return this.map.territoryIds.filter((t) => this.owner(t) === this.me);
  }
  private chance(commit: number, to: TerritoryId): number {
    return winChance(commit, this.armies(to), this.limitFor(to), this.balanced);
  }
  private limitFor(t: TerritoryId): number {
    return this.capitalOf.has(t) ? 3 : 2;
  }
  private hopeless(): boolean {
    return this.plan.winPath === 'hopeless';
  }
  private step(): number {
    return this.plan.stallPressure ? Math.max(0, this.stall - 1) : 0;
  }
  private threshold(): number {
    return Math.max(MIN_THRESHOLD, 0.85 - 0.15 * this.plan.aggression - 0.15 * this.plan.riskTolerance - 0.05 * this.step());
  }
  private capitalMargin(): number {
    return 3.4 - 1.2 * this.plan.riskTolerance;
  }
  private cardMin(): number {
    return Math.max(0.55, CARD_CHANCE - 0.04 * this.step());
  }
  private dipFraction(): number {
    return this.plan.capitalGarrison !== null ? 0 : Math.min(0.9, DIP_BASE + 0.1 * this.step());
  }
  private floorThreat(list: TerritoryId[]): number {
    let max = 0;
    let sum = 0;
    for (const e of list) {
      const a = this.armies(e);
      sum += a;
      if (a > max) max = a;
    }
    return max * 0.6 + (sum - max) * 0.2;
  }
  private capFloor(t: TerritoryId): number {
    const have = this.armies(t);
    if (this.hopeless()) return 1;
    if (this.plan.capitalGarrison !== null) return Math.max(1, Math.min(have, this.plan.capitalGarrison));
    return Math.max(1, Math.min(have, Math.max(SOFT_CAPITAL_FEW, Math.ceil(this.floorThreat(this.hostileNeighbours(t)) * 0.75) + 1)));
  }
  private guardFor(t: TerritoryId, share = 0.7): number {
    return this.plan.borderGuard <= 0 ? 0 : Math.ceil(this.threat(t) * share * this.plan.borderGuard) + 1;
  }
  private capitalPositionScore(t: TerritoryId): number {
    let score = 0;
    const hostiles = this.hostileNeighbours(t);
    if (hostiles.length === 1) score += 8;
    else if (hostiles.length === 2) score += 4;
    else if (hostiles.length >= 4) score -= 4;

    if (this.isBonusBorder(t)) score += 10;
    else {
      const cont = this.map.territoryById[t]?.continent;
      if (cont && this.continentShare(cont).mine > 0) score += 3;
    }

    if (this.inFocus(t) > 0) score += 4;
    return score;
  }

  private capWanted(t: TerritoryId): number {
    const pos = this.capitalPositionScore(t);
    const base = Math.max(this.plan.capitalGarrison ?? DEFAULT_CAPITAL_GARRISON, Math.ceil(this.floorThreat(this.hostileNeighbours(t)) * 1.1) + 1);
    return Math.max(1, base + (pos > 0 ? Math.min(6, Math.floor(pos * 0.5)) : 0));
  }
  private inFocus(t: TerritoryId): number {
    if (this.plan.focusTerritory === t) return 2;
    const c = this.plan.focusContinent;
    if (c && this.map.territoryById[t]?.continent === c) return 1;
    return 0;
  }
  private nearFocus(t: TerritoryId): boolean {
    const adj = this.map.adjacency[t];
    if (this.plan.focusTerritory) return adj.includes(this.plan.focusTerritory);
    const c = this.plan.focusContinent;
    return !!c && adj.some((n) => this.map.territoryById[n].continent === c);
  }
  private continentShare(contId: string): { total: number; mine: number; missing: TerritoryId[] } {
    const cont = this.map.continentById[contId];
    const ts = cont.territories.filter((t) => !this.blizzards.has(t));
    const missing = ts.filter((t) => this.owner(t) !== this.me);
    return { total: ts.length, mine: ts.length - missing.length, missing };
  }
  private isBonusBorder(t: TerritoryId): boolean {
    const cont = this.map.territoryById[t].continent;
    return this.view.continentOwners[cont] === this.me && this.hostileNeighbours(t).length > 0;
  }

  private is1v1(): boolean {
    return this.view.players.filter((p) => p.alive && !p.isNeutral).length <= 2;
  }

  private hasSubstantialSurplus(): boolean {
    const borders = this.mine().filter((t) => this.isBonusBorder(t));
    if (borders.some((t) => this.armies(t) >= this.guardFor(t) + 6)) return true;
    const myArmies = this.mine().reduce((n, t) => n + this.armies(t), 0);
    const enemies = this.view.players.filter((p) => p.alive && !p.isNeutral && p.id !== this.me);
    const maxEnemy = Math.max(0, ...enemies.map((p) => p.armyCount ?? this.map.territoryIds.filter((t) => !this.view.territories[t]?.hidden && this.owner(t) === p.id).reduce((n, t) => n + this.armies(t), 0)));
    if (maxEnemy > 0 && myArmies >= maxEnemy * 1.3) return true;
    return false;
  }

  private hasHighValueBonusBreak(): boolean {
    const minBonus = this.plan.aggression >= 0.6 ? 2 : 3;
    return this.lm.attacks.some((a) => {
      const cont = this.map.territoryById[a.to]?.continent;
      if (!cont) return false;
      const holder = this.view.continentOwners[cont];
      const bonus = this.map.continentById[cont]?.bonus ?? 0;
      return holder && holder !== this.me && bonus >= minBonus && this.chance(this.armies(a.from) - 1, a.to) >= 0.8;
    });
  }

  private tags(to: TerritoryId): { retake: boolean; deny: boolean; sweep: boolean; natural: boolean; pocket: boolean } {
    const owner = this.owner(to);
    if (!owner || owner === this.me) return { retake: false, deny: false, sweep: false, natural: false, pocket: false };
    const cont = this.map.territoryById[to].continent;
    const broken = this.attackers.get(owner);
    const attacker = broken !== undefined;
    const retake = attacker && cont === broken;
    const terrs = this.map.continentById[cont].territories.filter((t) => !this.blizzards.has(t));
    const theirShare = terrs.filter((t) => this.owner(t) === owner).length / Math.max(1, terrs.length);
    const deny = attacker && !retake && (this.view.continentOwners[cont] === owner || theirShare >= 0.7);
    return { retake, deny, sweep: this.sweepOf.get(cont) === owner, natural: this.natural.has(owner), pocket: this.pocketOf.has(to) };
  }

  private describe(from: TerritoryId, to: TerritoryId, wins: boolean, p: number): string {
    const owner = this.owner(to)!;
    const who = this.view.players.find((x) => x.id === owner)?.name ?? owner;
    const cont = this.map.territoryById[to].continent;
    const cName = this.map.continentById[cont].name;
    const share = this.continentShare(cont);
    const t = this.tags(to);
    const bits: string[] = [];
    if (wins) bits.push('wins the game');
    if (this.capitalOf.has(to)) bits.push(`takes ${who}'s capital`);
    if (t.retake) bits.push(`retakes ${cName} from ${who} (retaliation)`);
    if (t.deny) bits.push(`pushes into ${who}'s ${cName} (deny their bonus)`);
    if (t.sweep) bits.push(`sweeps ${who}'s thin ${cName}`);
    if (t.pocket) bits.push(`clears ${who}'s pocket inside our land`);
    if (share.missing.length === 1 && share.missing[0] === to) bits.push(`completes ${cName}`);
    else if (this.view.continentOwners[cont] === owner) bits.push(`breaks ${who}'s ${cName}`);
    if (t.natural) bits.push(`natural enemy ${who}`);
    if (this.plan.target === owner) bits.push('plan target');
    if (this.plan.route.includes(to)) bits.push('plan route');
    else if (this.inFocus(to) > 0) bits.push('plan focus');
    if (!bits.length) bits.push(this.conquered ? `attack on ${who}` : `card attack on ${who}`);
    return `${bits.join('; ')} [${from} -> ${to}, ${Math.round(p * 100)}%]`;
  }

  private diceStop(from: TerritoryId, keep: number): number | undefined {
    const have = this.armies(from);
    let stop = keep;
    if (this.balanced) {
      const hard = this.myCapitals.has(from) && this.plan.capitalGarrison !== null ? this.plan.capitalGarrison : 1;
      stop = Math.max(hard, Math.min(keep, have - MIN_COMMIT));
    }
    return stop > 1 && stop < have ? stop : undefined;
  }

  private hasFeedbackAttack(): boolean {
    return this.lm.attacks.some((a) => {
      if (this.owner(a.from) !== this.me || !this.hostile(a.to)) return false;
      const t = this.tags(a.to);
      return (t.retake || t.deny || t.sweep || t.pocket) && this.chance(this.armies(a.from) - 1, a.to) >= 0.7;
    });
  }

  choose(): Action | null {
    const lm = this.lm;
    if (lm.pendingConquest) { this.reason = 'occupy after conquest'; return { type: 'occupy', armies: this.occupyCount(lm.pendingConquest) }; }
    if (lm.capitalChoices.length > 0) { this.reason = 'capital choice'; return { type: 'choose_capital', territory: this.chooseCapital(lm.capitalChoices) }; }
    if (lm.tradeableSets.length > 0 && (lm.mustTrade || this.view.phase === 'reinforce')) {
      this.reason = lm.mustTrade ? 'forced card trade' : 'card trade';
      return { type: 'trade', cardIds: this.chooseSet(lm.tradeableSets) };
    }
    if (lm.canPlaceOn.length > 0 && lm.placeLimit > 0) { this.reason = 'placements'; return { type: 'place', placements: this.placements(lm.canPlaceOn, lm.placeLimit) }; }

    if (this.view.phase === 'attack') {
      const capRun = this.capRun();
      if (capRun) {
        const route = capRun.attacks.find((a) => this.lm.attacks.some((l) => l.from === a.from && l.to === a.to));
        if (route) {
          this.reason = `capital run to win [${route.from} -> ${route.to}]`;
          return { type: 'attack', from: route.from, to: route.to, blitz: true, stopAt: route.keep };
        }
      }

      const kill = this.elimination();
      const is1v1 = this.is1v1();
      const hasRouteTargets = this.plan.route.length > 0;
      const hasRemainingRouteAttacks = this.plan.route.some((r) => this.lm.attacks.some((l) => l.to === r));

      if (!is1v1 && hasRouteTargets && !hasRemainingRouteAttacks && this.plan.stopAfterRoute && !kill && !this.lm.attacks.some((a) => this.winsGame(a.to))) {
      } else {
        const objective = kill ?? (hasRemainingRouteAttacks ? null : this.bonusCampaign());
        const route = objective?.attacks.find((a) => this.lm.attacks.some((l) => l.from === a.from && l.to === a.to));
        if (route && !this.lm.attacks.some((a) => this.winsGame(a.to) && this.chance(this.armies(a.from) - 1, a.to) >= 0.9)) {
          const victim = this.view.players.find((x) => x.id === this.owner(route.to))?.name ?? '?';
          const detail = this.describe(route.from, route.to, false, this.chance(this.armies(route.from) - (route.keep ?? 1), route.to));
          this.reason = kill ? `elimination of ${victim}: ${detail}` : `bonus campaign: ${detail}`;
          return { type: 'attack', from: route.from, to: route.to, blitz: true, stopAt: route.keep };
        }

        const holdsBonus = Object.entries(this.view.continentOwners).some(([c, owner]) => owner === this.me && (!this.plan.focusContinent || c === this.plan.focusContinent));
        const hasLethal = this.lm.attacks.some((a) => this.winsGame(a.to));
        const isKillHunt = this.plan.winPath === 'kills' || kill !== null;
        const shouldStopForBonus =
          !is1v1 &&
          this.plan.stopAfterBonus &&
          holdsBonus &&
          this.conquered &&
          !hasLethal &&
          !isKillHunt &&
          !this.hasSubstantialSurplus() &&
          !this.hasHighValueBonusBreak() &&
          !this.hasFeedbackAttack();

        if (!shouldStopForBonus) {
          const attack = this.bestAttack();
          if (attack) {
            const action: Action = { type: 'attack', from: attack.from, to: attack.to, blitz: true };
            const stop = this.diceStop(attack.from, attack.keep);
            if (stop !== undefined) action.stopAt = stop;
            this.reason = attack.why ?? 'best attack';
            return action;
          }
          const card = this.cardAttack();
          if (card) {
            this.reason = `card attack [${card.from} -> ${card.to}, ${Math.round(card.p * 100)}%]`;
            const action: Action = { type: 'attack', from: card.from, to: card.to, blitz: true };
            const cardStop = this.diceStop(card.from, card.keep);
            if (cardStop !== undefined) action.stopAt = cardStop;
            return action;
          }
        }
      }
    }
    if (this.view.phase === 'attack' || this.view.phase === 'fortify') {
      const f = this.bestFortify();
      if (f) { this.reason = `fortify ${f.armies} ${f.from} -> ${f.to}`; return { type: 'fortify', ...f }; }
      this.reason = 'end turn';
      return { type: 'end_turn' };
    }
    return null;
  }

  private campaignOptions(reinforcements = 0, transfer?: CampaignOptions['transfer']): CampaignOptions {
    return {
      avoid: this.plan.avoid, noAttack: this.plan.noAttack,
      floor: t => this.myCapitals.has(t) ? (this.plan.moveCapitalStack || this.plan.route.includes(t) ? (this.plan.capitalGarrison ?? 1) : this.capFloor(t)) : 1,
      reinforcements, transfer,
    };
  }

  private capRun(reinforcements = 0, transfer?: CampaignOptions['transfer']): Campaign | null {
    if (!this.view.options.capitals) return null;
    const opts = this.campaignOptions(reinforcements, transfer);
    return findCapRun(this.view, this.me, { ...opts, avoid: new Set() });
  }

  private elimination(reinforcements = 0, transfer?: CampaignOptions['transfer']): KillPlan | null {
    const opts = this.campaignOptions(reinforcements, transfer);
    const hasZergs = this.view.players.some((p) => p.alive && !p.isNeutral && isZergName(p.name));
    const avoid = new Set([...opts.avoid].filter((id) => {
      const p = this.view.players.find((x) => x.id === id);
      if (hasZergs && p && !isZergName(p.name)) return true;
      return p && p.cardCount < 3 && (p.territoryCount ?? 99) > 2;
    }));
    return planElimination(this.view, this.me, { ...opts, avoid, targetOnly: this.hopeless() ? this.plan.target : null });
  }

  private bonusCampaign(reinforcements = 0, transfer?: CampaignOptions['transfer']): (Campaign & { score: number }) | null {
    if (this.hopeless()) return null;
    let best: (Campaign & { score: number }) | null = null;
    for (const c of this.map.continents) {
      const share = this.continentShare(c.id);
      if (!share.missing.length || share.missing.length > 5) continue;
      const campaign = planConquest(this.view, this.me, share.missing, this.campaignOptions(reinforcements, transfer));
      if (!campaign) continue;
      const focused = this.plan.focusContinent === c.id || (!!this.plan.focusTerritory && c.territories.includes(this.plan.focusTerritory));
      const score = c.bonus * (this.plan.winPath === 'bonuses' ? 4 : 3) + share.mine * 1.5 + (focused ? 12 : 0) - campaign.cost * 0.25 - campaign.deficit * 0.25;
      if (score > 0 && (!best || score > best.score)) best = { ...campaign, score };
    }
    return best;
  }

  private occupyCount(pc: { from: TerritoryId; to: TerritoryId; minArmies: number; maxArmies: number }): number {
    const { from, to, minArmies: min, maxArmies: max } = pc;
    const clamp = (n: number) => Math.max(min, Math.min(max, n));
    const have = this.armies(from);
    const cap = this.myCapitals.has(from) ? (this.plan.moveCapitalStack || this.plan.route.includes(from) ? (this.plan.capitalGarrison ?? 1) : this.capFloor(from)) : 1;
    const ceiling = clamp(have - cap);
    const fromHostile = this.hostileNeighbours(from).filter((n) => n !== to);
    const toHostile = this.hostileNeighbours(to);
    if (fromHostile.length > 0 && toHostile.length === 0 && !this.capitalOf.has(to) && this.plan.fortifyTo !== to) return min;
    if (this.plan.route.includes(to) && this.plan.route.slice(this.plan.route.indexOf(to) + 1).some((r) => this.hostile(r))) return ceiling;
    const capRun = this.capRun(0, { from, to, min, max: Math.min(max, have - cap) });
    if (capRun?.occupy !== undefined) return capRun.occupy;
    const kill = this.elimination(0, { from, to, min, max: Math.min(max, have - cap) });
    if (kill?.occupy !== undefined) return kill.occupy;
    const bonus = this.bonusCampaign(0, { from, to, min, max: Math.min(max, have - cap) });
    if (bonus?.occupy !== undefined) return bonus.occupy;
    if (fromHostile.length === 0) return ceiling;
    const touchesWeakVictim = toHostile.some((n) => {
      const o = this.owner(n);
      const vp = o ? this.view.players.find((p) => p.id === o) : null;
      return vp && (vp.territoryCount ?? 99) <= 3 && vp.cardCount >= 3;
    });
    if (touchesWeakVictim) return ceiling;
    const carry = Math.max(0, ceiling);
    const isScalingCards = this.view.options.cardValues === 'progressive' || this.view.options.cardValues === 'exponential';
    const myCards = this.view.players.find((p) => p.id === this.me)?.cardCount ?? 0;
    const hasHighEVBounty = this.view.players.some((p) => {
      if (!p.alive || p.isNeutral || p.id === this.me) return false;
      const sets = (myCards + p.cardCount) >= 5;
      return p.cardCount >= 3 || (sets && isScalingCards);
    });
    const isTargetBlockedByAvoid = (t: TerritoryId) => {
      if (hasHighEVBounty) return false;
      const o = this.owner(t);
      return o ? this.plan.avoid.has(o) : false;
    };

    const continues = toHostile.some((e) => this.chance(Math.max(1, carry), e) >= this.threshold() && !isTargetBlockedByAvoid(e) && !this.plan.noAttack.has(e));
    if (this.plan.route.includes(to) && this.plan.route.slice(this.plan.route.indexOf(to) + 1).some((r) => this.hostile(r))) return ceiling;
    if (continues) {
      const fromContinues = fromHostile.some((e) => this.chance(Math.max(1, Math.floor(have * 0.5)), e) >= this.threshold() && !isTargetBlockedByAvoid(e) && !this.plan.noAttack.has(e));
      if (fromContinues && have >= 10 && !this.is1v1()) {
        const maxToDef = Math.max(...toHostile.map((e) => this.armies(e)), 1);
        const maxFromDef = Math.max(...fromHostile.map((e) => this.armies(e)), 1);
        const toNeed = Math.min(ceiling, Math.max(min, Math.ceil(maxToDef * 1.5) + 3));
        const fromNeed = Math.max(1, Math.ceil(maxFromDef * 1.5) + 3);
        if (have >= toNeed + fromNeed) {
          const surplus = have - toNeed - fromNeed;
          return clamp(toNeed + Math.floor(surplus * 0.5));
        }
        return clamp(Math.floor(have * 0.5));
      }
      return ceiling;
    }
    if (toHostile.length === 0 && !this.capitalOf.has(to) && this.plan.fortifyTo !== to) return min;
    const guard = Math.max(cap, this.plan.borderGuard <= 0 ? 1 : Math.ceil(this.floorThreat(fromHostile) * 0.75 * this.plan.borderGuard) + 1);
    let n = clamp(have - guard);
    if (this.capitalOf.has(to)) n = clamp(Math.max(n, Math.min(ceiling, this.plan.capitalGarrison ?? DEFAULT_CAPITAL_GARRISON + 2)));
    return Math.min(n, ceiling);
  }

  private bestAttack(): Scored | null {
    const thr = this.threshold();
    const late = this.view.round >= 18 && this.plan.stallPressure;
    const hopeless = this.hopeless();
    const hardGarrison = this.plan.capitalGarrison !== null;
    let best: Scored | null = null;
    for (const a of this.lm.attacks) {
      if (!this.hostile(a.to) || this.owner(a.from) !== this.me) continue;
      const have = this.armies(a.from);
      const d = this.armies(a.to);
      const wins = this.winsGame(a.to);
      const fromCapital = this.myCapitals.has(a.from);
      const isBorder = this.isBonusBorder(a.from);
      const borderFloor = isBorder && !this.is1v1() && !wins && !hopeless && !this.plan.route.includes(a.to)
        ? Math.max(1, this.guardFor(a.from))
        : 1;
      const floor = fromCapital ? this.capFloor(a.from) : borderFloor;
      const toOwner = this.owner(a.to)!;
      const victim = this.view.players.find((p) => p.id === toOwner);
      const victimTerrs = victim?.territoryCount ?? 99;
      const isElimination = victimTerrs === 1;
      const isNearElimination = victimTerrs <= 3;
      const isScalingCards = this.view.options.cardValues === 'progressive' || this.view.options.cardValues === 'exponential';
      const myCardCount = this.view.players.find((p) => p.id === this.me)?.cardCount ?? 0;
      const victimCardCount = victim?.cardCount ?? 0;
      const setsMe = (myCardCount + victimCardCount) >= 5;
      const hasZergs = this.view.players.some((p) => p.alive && !p.isNeutral && isZergName(p.name));
      const victimIsZerg = victim && isZergName(victim.name);
      const isHighValueKill = (isElimination || isNearElimination) && (victimCardCount >= 3 || (setsMe && isScalingCards));
      if ((this.plan.avoid.has(toOwner) || this.plan.noAttack.has(a.to)) && !wins && !(victimIsZerg && (isElimination || isHighValueKill))) continue;
      if (hopeless && toOwner !== this.plan.target && !wins) continue;

      if (this.conquered && !this.is1v1() && !wins && !hopeless) {
        const isFromBonusBorder = this.isBonusBorder(a.from);
        const hasSurplusFromBorder = isFromBonusBorder && have >= this.guardFor(a.from) + 6;
        const cont = this.map.territoryById[a.to].continent;
        const share = this.continentShare(cont);
        const holder = this.view.continentOwners[cont];
        const isFocus = this.inFocus(a.to) > 0 || this.nearFocus(a.to) || this.inFocus(a.from) > 0 || this.nearFocus(a.from) || this.plan.route.includes(a.to);
        const isBonusConquest = share.missing.includes(a.to) && share.missing.length <= 3 && share.mine * 2 >= share.total;
        const steppingBreak = this.steppingStoneBonus(a.to);
        const breaksOpponentBonus = !!(holder && holder !== this.me) || steppingBreak !== null;
        const capturesCapital = this.capitalOf.has(a.to);
        const eliminatesPlayer = isElimination || isHighValueKill;
        const fb = this.tags(a.to);
        const isFeedback = fb.retake || fb.deny || fb.sweep || fb.pocket;
        const isStrategic = hasSurplusFromBorder || isFocus || isBonusConquest || breaksOpponentBonus || capturesCapital || eliminatesPlayer || isFeedback;
        if (!isStrategic) continue;

        const completesBonus = share.missing.length === 1 && share.missing[0] === a.to;
        const expectedRemaining = have - d - 1;
        if (expectedRemaining < 4 && !completesBonus && !breaksOpponentBonus && !capturesCapital && !eliminatesPlayer && !isFeedback && !this.plan.route.includes(a.to)) {
          continue;
        }
      }

      if (!wins && !hopeless && !isElimination && !this.is1v1()) {
        const opensBigDormantStack = this.map.adjacency[a.to].some((adj) => {
          if (adj === a.from) return false;
          const adjOwner = this.owner(adj);
          if (!adjOwner || adjOwner === this.me) return false;
          const adjArmies = this.armies(adj);
          if (adjArmies < 5) return false;
          const currentlyBordersUs = this.map.adjacency[adj].some((t) => this.owner(t) === this.me);
          if (currentlyBordersUs) return false;
          const expectedRemaining = Math.max(1, have - d - 1);
          return adjArmies >= expectedRemaining + 3;
        });
        if (opensBigDormantStack) {
          const cont = this.map.territoryById[a.to].continent;
          const holder = this.view.continentOwners[cont];
          const breaksBonus = !!(holder && holder !== this.me);
          if (!breaksBonus && !this.plan.route.includes(a.to) && this.inFocus(a.to) <= 0) {
            continue;
          }
        }
      }
      const isCap = this.capitalOf.has(a.to);
      const purpose = this.purpose(a.from, a.to, wins);
      const bar = this.plan.winPath === 'diplomacy' && this.plan.target && toOwner !== this.plan.target ? thr + 0.1 : thr;
      const accept = (commit: number, p: number): boolean => {
        if (commit < 1) return false;
        if (isCap && !wins && !hopeless && commit < this.capitalMargin() * d && p < 0.93) return false;
        if (p < bar && !wins && !(isHighValueKill && p >= 0.35)) return false;
        const cardAttack = !this.conquered && !this.plan.skipCard && p >= Math.max(bar, this.cardMin());
        const lateAttack = late && p >= bar + 0.1;
        return wins || hopeless || isHighValueKill || purpose >= this.plan.purposeMin || cardAttack || lateAttack;
      };

      let commit = have - floor;
      let p = commit >= 1 ? this.chance(commit, a.to) : 0;
      let ok = accept(commit, p);

      const overwhelming = have - floor >= Math.max(20, d * 4);
      if (fromCapital && !wins && !hopeless && !overwhelming && !this.plan.moveCapitalStack && !this.plan.route.includes(a.to)) {
        const dips = !hardGarrison && ((!this.conquered && !this.plan.skipCard) || purpose >= DIP_PURPOSE);
        const keepMin = dips ? Math.max(1, Math.ceil(floor * (1 - this.dipFraction()))) : floor;
        const most = have - keepMin;
        if (most >= 1) {
          const target = this.conquered || this.plan.skipCard ? bar : Math.max(bar, this.cardMin());
          let c = commitForOdds(have, d, this.limitFor(a.to), target, this.balanced);
          if (c !== null && isCap) c = Math.max(c, Math.ceil(this.capitalMargin() * d));
          if (c !== null && c <= most && (!ok || c < commit)) {
            const mp = this.chance(c, a.to);
            if (accept(c, mp)) {
              commit = c;
              p = mp;
              ok = true;
            }
          }
        }
      }
      if (this.plan.commitArmies > 0 && toOwner === this.plan.target) {
        const reserve = fromCapital ? (hardGarrison ? floor : Math.max(1, Math.min(SOFT_CAPITAL_FEW, have - 1))) : 1;
        const avail = have - reserve;
        if (avail >= 1) {
          const pledged = Math.min(avail, this.plan.commitArmies);
          if (!ok || commit < pledged) {
            commit = pledged;
            p = this.chance(commit, a.to);
            ok = true;
          }
        }
      }
      if (!ok) continue;
      const commitBonus = this.plan.commitArmies > 0 && toOwner === this.plan.target ? 8 : 0;
      const nextRouteTarget = this.plan.route.find((r) => this.hostile(r));
      const routeBonus = a.to === nextRouteTarget ? 12 : this.plan.route.includes(a.to) ? 6 : 0;
      const launchBonus = (this.plan.route.includes(a.from) || this.plan.placeOn.includes(a.from)) && routeBonus > 0 ? 4 : 0;
      const pocketBonus = this.hostileNeighbours(a.from).length > 1 && this.hostileNeighbours(a.to).length === 0 ? 2 : 0;
      const score = purpose + commitBonus + routeBonus + launchBonus + pocketBonus + p * 2 + (p >= 0.95 ? Math.min(d, 100) * 0.1 : -Math.min(d, 25) * 0.04) + this.random() * 0.3;
      if (!best || score > best.score) best = { from: a.from, to: a.to, score, purpose, p, keep: have - commit, why: this.describe(a.from, a.to, wins, p) };
    }
    return best;
  }

  private cardAttack(): Scored | null {
    if (this.view.options.cardValues === 'fixed' || this.conquered || this.plan.skipCard) return null;
    const garrison = this.plan.capitalGarrison;
    let best: Scored | null = null;
    for (const a of this.lm.attacks) {
      if (!this.hostile(a.to) || this.owner(a.from) !== this.me) continue;
      const toOwner = this.owner(a.to)!;
      const victim = this.view.players.find((p) => p.id === toOwner);
      const isElimination = victim?.territoryCount === 1;
      const wins = this.winsGame(a.to);
      const hasZergs = this.view.players.some((p) => p.alive && !p.isNeutral && isZergName(p.name));
      const victimIsZerg = victim && isZergName(victim.name);
      if ((this.plan.avoid.has(toOwner) || this.plan.noAttack.has(a.to)) && !wins && !(victimIsZerg && isElimination)) continue;
      if (this.hopeless() && toOwner !== this.plan.target && !wins) continue;
      const have = this.armies(a.from);
      const d = this.armies(a.to);
      const limit = this.limitFor(a.to);
      let keepMin = 1;
      if (this.myCapitals.has(a.from) && !this.hopeless()) keepMin = garrison !== null ? garrison : SOFT_CAPITAL_FEW;
      keepMin = Math.max(1, Math.min(have - 1, keepMin));
      const most = have - keepMin;
      if (most < 1) continue;
      const cheap = commitForOdds(have, d, limit, this.plan.cardChance, this.balanced);
      if (cheap === null || cheap > most) continue;
      let c = cheap;
      const safe = commitForOdds(have, d, limit, 0.85, this.balanced);
      if (safe !== null && safe <= most && safe <= Math.max(cheap + 2, Math.ceil(most * 0.4))) c = safe;
      const p = this.chance(c, a.to);
      const easy = p >= 0.9;
      const score = (p / c) * (this.capitalOf.has(a.to) && !easy ? 0.4 : 1) + (wins ? 100 : 0) + this.random() * 0.01;
      if (!best || score > best.score) best = { from: a.from, to: a.to, score, purpose: 0, p, keep: have - c };
    }
    return best;
  }

  private winsGame(to: TerritoryId): boolean {
    const v = this.view;
    const others = v.players.filter((p) => p.alive && !p.isNeutral && p.id !== this.me);
    if (v.options.capitals) {
      const allCapitals = Object.values(v.capitals ?? {});
      if (allCapitals.length > 1 && allCapitals.includes(to)) {
        const notMine = allCapitals.filter((t) => this.owner(t) !== this.me);
        if (notMine.length === 1 && notMine[0] === to) return true;
      }
    }
    if (others.length === 1) {
      const rival = others[0];
      if (rival.territoryCount === 1 && this.owner(to) === rival.id) return true;
      if (rival.territoryCount === null && this.owner(to) === rival.id) {
        const rivalTerrs = this.map.territoryIds.filter((t) => !v.territories[t]?.hidden && this.owner(t) === rival.id);
        if (rivalTerrs.length === 1) return true;
      }
    }
    return false;
  }

  private steppingStoneBonus(to: TerritoryId): { bonus: number; holder: PlayerId; isLeader: boolean } | null {
    if (this.armies(to) > 2) return null;
    const toCont = this.map.territoryById[to].continent;
    if (this.view.continentOwners[toCont] && this.view.continentOwners[toCont] !== this.me) {
      return null;
    }
    let bestBreak: { bonus: number; holder: PlayerId; isLeader: boolean } | null = null;
    for (const adj of this.map.adjacency[to]) {
      const adjOwner = this.owner(adj);
      if (!adjOwner || adjOwner === this.me) continue;
      const adjCont = this.map.territoryById[adj].continent;
      const holder = this.view.continentOwners[adjCont];
      if (holder && holder !== this.me && this.armies(adj) <= 3) {
        const bonus = this.map.continentById[adjCont].bonus;
        const isLeader = holder === this.leader;
        if (!bestBreak || (isLeader && !bestBreak.isLeader) || bonus > bestBreak.bonus) {
          bestBreak = { bonus, holder, isLeader };
        }
      }
    }
    return bestBreak;
  }

  private purpose(from: TerritoryId, to: TerritoryId, wins: boolean): number {
    const path = this.plan.winPath;
    let s = 0;
    if (wins) s += 100;
    const is1v1 = this.is1v1();
    const cont = this.map.territoryById[to].continent;
    const bonus = this.map.continentById[cont].bonus;
    const share = this.continentShare(cont);
    const toOwner = this.owner(to)!;
    let cs = 0;
    if (share.missing.length === 1 && share.missing[0] === to) cs += 6 + bonus;
    else if (share.missing.length <= 3 && share.mine * 2 >= share.total && share.missing.includes(to)) cs += 2.5 + bonus * 0.3;
    const holder = this.view.continentOwners[cont];
    if (holder && holder !== this.me && holder === toOwner) {
      const breakWeight = this.plan.aggression >= 0.6 ? 8.5 + bonus * 1.5 : 6.0 + bonus * 1.0;
      cs += breakWeight + (holder === this.leader ? 4.0 + bonus * 0.5 : 0);
    }
    const stepping = this.steppingStoneBonus(to);
    if (stepping) {
      const stepWeight = stepping.isLeader ? 5.5 + stepping.bonus * 0.8 : 3.5 + stepping.bonus * 0.5;
      cs += stepWeight;
    }
    s += path === 'bonuses' ? cs * 1.5 : cs;

    const myArmies = this.mine().reduce((n, t) => n + this.armies(t), 0);
    const rival = this.view.players.find((x) => x.id === toOwner);
    const rivalArmies = rival?.armyCount ?? (rival ? this.map.territoryIds.filter((t) => !this.view.territories[t]?.hidden && this.owner(t) === rival.id).reduce((n, t) => n + this.armies(t), 0) : 0);
    const isDominant = rivalArmies > 0 && myArmies >= rivalArmies * 1.3;
    if (is1v1 || isDominant) {
      if (holder && holder !== this.me) s += 6 + bonus * 1.5;
      s += 3.5;
    }
    const capOwner = this.capitalOf.get(to);
    if (capOwner && capOwner !== this.me) {
      const allCaps = Object.values(this.view.capitals ?? {});
      const unownedCaps = allCaps.filter((t) => this.owner(t) !== this.me);
      let capVal = path === 'capitals' ? 14 : 10;
      if (unownedCaps.length <= 2) capVal += 12;
      if (this.armies(to) <= 2) capVal += 8;
      capVal += Math.max(0, this.capitalPositionScore(to));
      s += capVal;
    }
    const focus = this.inFocus(to);
    if (focus === 2) s += 7;
    else if (focus === 1) s += 3.5;
    if (this.plan.route.includes(to)) s += 6;
    if (this.plan.target && toOwner === this.plan.target) s += path === 'hopeless' ? 10 : (path === 'kills' ? 5.5 : 3.5);
    const p = rival;
    if (p && p.territoryCount === 1) s += (path === 'kills' ? 8 : 6) + p.cardCount * 1.5;
    else if (p && (p.territoryCount ?? 99) <= 3 && p.cardCount >= 3) s += (path === 'kills' ? 8 : 6) + p.cardCount * 1.8;
    else if (p && p.cardCount >= 5) s += (path === 'kills' || path === 'cards' ? 6 : 4);
    else if (p && p.cardCount >= 4) s += (path === 'kills' || path === 'cards' ? 4.5 : 2.5);
    else if (p && p.cardCount >= 3) s += path === 'cards' ? 3 : 1.2;
    if (path === 'kills' && p && (p.territoryCount === null || p.territoryCount <= 4)) s += 4 + p.cardCount * 1.2;
    if (toOwner === this.leader) {
      const myIncome = this.view.players.find((x) => x.id === this.me)?.income?.total ?? 3;
      const leaderIncome = this.view.players.find((x) => x.id === this.leader)?.income?.total ?? 3;
      const leaderAdvantage = Math.max(0, leaderIncome - myIncome);
      s += 1.5 + Math.min(4.0, leaderAdvantage / 4);
    }
    const fb = this.tags(to);
    if (fb.retake) s += 5;
    if (fb.deny) s += 5;
    if (fb.sweep) s += 4 + bonus * 0.5;
    if (fb.pocket) s += 5;
    if (fb.natural) s += this.plan.target && this.plan.target !== toOwner ? 2 : 3.5;
    if (this.hostileNeighbours(from).length === 1) s += 1.5;
    if (!this.conquered) s += 1;
    return s;
  }

  private chooseCapital(choices: TerritoryId[]): TerritoryId {
    if (this.plan.capital && choices.includes(this.plan.capital)) return this.plan.capital;
    const otherCaps = new Set([...this.capitalOf.keys()]);
    let best = choices[0];
    let bestScore = -Infinity;
    for (const t of choices) {
      const adj = this.map.adjacency[t];
      const exits = adj.filter((n) => !this.blizzards.has(n) && this.owner(n) !== this.me && !this.view.territories[n]?.hidden);
      const hiddenNeighbours = adj.filter((n) => this.view.territories[n]?.hidden).length;
      const open = exits.length + hiddenNeighbours;
      const ownNeighbours = adj.filter((n) => this.owner(n) === this.me).length;
      const exitsClear = exits.filter((n) => !otherCaps.has(n)).length + hiddenNeighbours;
      const cont = this.map.territoryById[t].continent;
      const share = this.continentShare(cont);
      let s = this.armies(t) * 1.2;
      s += Math.min(open, 2) * 3;
      s -= Math.max(0, open - 3) * 2;
      if (open === 0) s -= 7;
      else if (exitsClear === 0) s -= 6;
      s += Math.min(ownNeighbours, 3) * 0.8;
      s -= this.threat(t) / 6;
      s += (share.mine / Math.max(1, share.total)) * 3;
      s += this.random() * 0.5;
      if (s > bestScore) {
        bestScore = s;
        best = t;
      }
    }
    return best;
  }

  private chooseSet(sets: number[][]): number[] {
    const cards = new Map((this.view.players.find((p) => p.id === this.me)?.cards ?? []).map((c) => [c.id, c]));
    const score = (ids: number[]) => ids.reduce((n, id) => {
      const c = cards.get(id);
      if (!c) return n;
      return n + (c.territory && this.owner(c.territory) === this.me ? 2 : 0) - (c.kind === 'wild' ? 1 : 0);
    }, 0);
    return [...sets].sort((a, b) => score(b) - score(a))[0];
  }

  private placements(options: TerritoryId[], pool: number): Record<TerritoryId, number> {
    const unclaimed = options.filter((t) => this.owner(t) === null && !this.view.territories[t]?.hidden);
    if (unclaimed.length > 0) {
      const owned = new Set(this.mine());
      let best = unclaimed[0];
      let bestScore = -Infinity;
      for (const t of unclaimed) {
        const s = this.map.adjacency[t].filter((n) => owned.has(n)).length + this.inFocus(t) * 1.5 + this.random();
        if (s > bestScore) ((bestScore = s), (best = t));
      }
      return { [best]: 1 };
    }

    const result: Record<TerritoryId, number> = {};
    const mine = options.filter(t => this.owner(t) === this.me);
    let left = pool;
    const funded = new Set<TerritoryId>();
    const add = (t: TerritoryId, n: number) => {
      n = Math.max(0, Math.min(left, Math.floor(n)));
      if (n > 0) { result[t] = (result[t] ?? 0) + n; left -= n; }
    };

    const capRunCampaign = this.capRun(pool);
    let activeCampaign: (Campaign & { score?: number }) | null = null;
    if (capRunCampaign && Object.keys(capRunCampaign.placements).every((t) => mine.includes(t))) {
      activeCampaign = capRunCampaign;
      for (const [t, n] of Object.entries(capRunCampaign.placements)) add(t, n);
      for (const t of Object.keys(capRunCampaign.requirements)) funded.add(t);
    }

    if (!activeCampaign) {
      const killCampaign = this.elimination(pool);
      if (killCampaign && Object.keys(killCampaign.placements).every((t) => mine.includes(t))) {
        activeCampaign = killCampaign;
        for (const [t, n] of Object.entries(killCampaign.placements)) add(t, n);
        for (const t of Object.keys(killCampaign.requirements)) funded.add(t);
      }
    }

    const chosenPlace = this.plan.placeOn.filter((t) => mine.includes(t));
    if (chosenPlace.length > 0 && left > 0) {
      const per = Math.floor(left / chosenPlace.length);
      for (const t of chosenPlace) add(t, per);
      for (const t of chosenPlace) if (left > 0) add(t, 1);
      return result;
    }

    if (!activeCampaign) {
      if (this.plan.route.length > 0 && left > 0) {
        const firstStep = this.plan.route[0];
        const launch = mine.includes(firstStep)
          ? firstStep
          : mine
              .filter((t) => this.map.adjacency[t].includes(firstStep) && !this.blizzards.has(firstStep))
              .sort((a, b) => this.armies(b) - this.armies(a))[0];
        if (launch) {
          add(launch, left);
          return result;
        }
      }

      const campaign = this.bonusCampaign(pool);
      if (campaign && Object.keys(campaign.placements).every((t) => mine.includes(t))) {
        activeCampaign = campaign;
        for (const [t, n] of Object.entries(campaign.placements)) add(t, n);
        for (const t of Object.keys(campaign.requirements)) funded.add(t);
      }
    }
    if (this.plan.commitArmies > 0 && this.plan.target && left > 0) {
      const commitFront = mine
        .filter((t) => this.hostileNeighbours(t).some((n) => this.owner(n) === this.plan.target && !this.plan.noAttack.has(n)))
        .sort((a, b) => this.armies(b) - this.armies(a))[0];
      if (commitFront) {
        const reserve = this.myCapitals.has(commitFront) ? (this.plan.capitalGarrison ?? SOFT_CAPITAL_FEW) : 1;
        const need = Math.max(0, reserve + this.plan.commitArmies - this.armies(commitFront) - (result[commitFront] ?? 0));
        if (need > 0) add(commitFront, need);
        funded.add(commitFront);
      }
    }

    let guardBudget = Math.ceil(left * 0.4);
    const vital = mine.map(t => ({ t, wanted: this.myCapitals.has(t) ? this.capWanted(t) : this.isBonusBorder(t) ? this.guardFor(t) : 0 }))
      .sort((a, b) => b.wanted - this.armies(b.t) - (a.wanted - this.armies(a.t)));
    for (const v of vital) {
      const n = Math.min(guardBudget, Math.max(0, v.wanted - this.armies(v.t) - (result[v.t] ?? 0)));
      add(v.t, n); guardBudget -= n;
    }

    const projects: { from: TerritoryId; to: TerritoryId; needed: number; score: number }[] = [];
    for (const from of mine) {
      if (funded.has(from)) continue;
      const have = this.armies(from) + (result[from] ?? 0);
      const floor = this.myCapitals.has(from) ? this.capFloor(from) : 1;
      for (const to of this.hostileNeighbours(from)) {
        if (this.plan.avoid.has(this.owner(to)!) || this.plan.noAttack.has(to)) continue;
        if (this.hopeless() && this.owner(to) !== this.plan.target) continue;
        const purpose = this.purpose(from, to, this.winsGame(to));
        const card = !this.conquered && !this.plan.skipCard && this.view.options.cardValues !== 'fixed';
        if (purpose < this.plan.purposeMin && !card) continue;
        const commit = commitForOdds(have + left, this.armies(to), this.limitFor(to), Math.max(0.85, this.threshold()), this.balanced);
        if (commit === null) continue;
        const needed = Math.max(0, floor + commit - have);
        projects.push({ from, to, needed, score: this.targetValue(from, to) / (1 + needed * 0.15) });
      }
    }
    projects.sort((a, b) => b.score - a.score || a.needed - b.needed);
    for (const p of projects) {
      if (funded.size >= 4) break;
      if (funded.has(p.from) || p.needed > left) continue;
      add(p.from, p.needed); funded.add(p.from);
    }

    const reserves = [...funded];
    if (!reserves.length) {
      const fronts = mine.filter(t => this.map.adjacency[t].some(n => !this.blizzards.has(n) &&
        (this.view.territories[n]?.hidden || (this.hostile(n) && !this.plan.avoid.has(this.owner(n)!) && !this.plan.noAttack.has(n)))));
      const stage = projects[0]?.from ?? fronts.sort((a, b) => this.need(b) - this.need(a))[0] ?? mine[0] ?? options[0];
      add(stage, left);
      return result;
    }
    const surplus = left;
    const weights = reserves.map(t => Math.sqrt(Math.max(1, (activeCampaign?.requirements[t] ?? this.threat(t) * 0.25 + 2) - 1)));
    const total = weights.reduce((s, n) => s + n, 0);
    const fractions = reserves.map((t, i) => ({ t, exact: surplus * weights[i] / total }));
    for (const r of fractions) add(r.t, Math.floor(r.exact));
    fractions.sort((a, b) => (b.exact % 1) - (a.exact % 1));
    for (const r of fractions) if (left > 0) add(r.t, 1);
    return result;
  }

  private targetValue(from: TerritoryId, to: TerritoryId): number {
    const toOwner = this.owner(to);
    if (!toOwner || ((this.plan.avoid.has(toOwner) || this.plan.noAttack.has(to)) && !this.winsGame(to))) return 0;
    return Math.max(0, this.purpose(from, to, false) - 1) + 1 / (1 + this.armies(to) / 3);
  }

  private need(t: TerritoryId): number {
    const have = this.armies(t);
    const thr = this.threat(t);
    let n = Math.max(0, thr * 0.9 + 1 - have);
    if (this.myCapitals.has(t)) {
      const pos = this.capitalPositionScore(t);
      const capDeficit = Math.max(0, this.capWanted(t) - have);
      n += capDeficit * 1.8 + Math.max(0, pos) * 1.2 + 8;
    }
    if (this.isBonusBorder(t)) {
      if (have < 5) n += (5 - have) * 2.0;
      else if (have > Math.max(8, thr * 1.5)) n -= Math.min(10, (have - Math.max(8, thr * 1.5)) * 0.6);
      n += 2 * this.plan.borderGuard;
    }
    n += this.inFocus(t) * 1.5 + (this.nearFocus(t) ? 1.5 : 0);
    if (this.plan.fortifyTo === t) n += 100;
    return n;
  }

  private bestFortify(): { from: TerritoryId; to: TerritoryId; armies: number } | null {
    if (!this.plan.fortify) return null;
    const opts = this.lm.fortifies.filter((f) => this.owner(f.from) === this.me && this.owner(f.to) === this.me && f.from !== f.to);
    if (opts.length === 0) return null;
    const isBorder = (t: TerritoryId) => this.hostileNeighbours(t).length > 0;
    const mayLeave = (t: TerritoryId) => !this.myCapitals.has(t) || this.plan.moveCapitalStack || (this.plan.fortifyTo !== null && this.plan.fortifyTo !== t);
    let best: { from: TerritoryId; to: TerritoryId; armies: number; score: number } | null = null;
    for (const f of opts) {
      if (!mayLeave(f.from) || isBorder(f.from)) continue;
      if (!isBorder(f.to) && !this.myCapitals.has(f.to) && f.to !== this.plan.fortifyTo) continue;
      const destHave = this.armies(f.to);
      const destThr = this.threat(f.to);
      const overstackPenalty = destHave > Math.max(8, destThr * 1.5) ? Math.min(8, (destHave - Math.max(8, destThr)) * 0.5) : 0;
      const thinBorderBonus = isBorder(f.to) && destHave < 5 ? (5 - destHave) * 1.5 : 0;
      const score = this.need(f.to) + destThr * 0.15 + f.maxArmies * 0.2 - overstackPenalty + thinBorderBonus + this.random() * 0.2;
      if (!best || score > best.score) best = { from: f.from, to: f.to, armies: f.maxArmies, score };
    }
    if (best) return { from: best.from, to: best.to, armies: best.armies };
    for (const f of opts) {
      if (!mayLeave(f.from) || !isBorder(f.from) || (!isBorder(f.to) && !this.myCapitals.has(f.to) && f.to !== this.plan.fortifyTo)) continue;
      const pullingBack = f.to === this.plan.fortifyTo || this.myCapitals.has(f.to);
      const stay = f.to === this.plan.fortifyTo
        ? 1
        : this.myCapitals.has(f.to)
          ? (this.myCapitals.has(f.from) ? this.capFloor(f.from) : (this.isBonusBorder(f.from) ? this.guardFor(f.from) : 1))
          : Math.max(this.guardFor(f.from), this.myCapitals.has(f.from) ? this.capFloor(f.from) : 1);
      const surplus = Math.min(f.maxArmies, this.armies(f.from) - stay);
      if (surplus < (pullingBack ? 1 : 2)) continue;
      const gain = this.need(f.to) - this.need(f.from);
      if (gain < (pullingBack ? 1 : 2)) continue;
      const score = gain + surplus * 0.1 + this.random() * 0.2;
      if (!best || score > best.score) best = { from: f.from, to: f.to, armies: surplus, score };
    }
    return best ? { from: best.from, to: best.to, armies: best.armies } : null;
  }
}
