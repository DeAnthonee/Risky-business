export type PlayerId = string;
export type TerritoryId = string;

export type CardKind = 'infantry' | 'cavalry' | 'artillery' | 'wild';

export interface Card {
  id: number;
  kind: CardKind;
  territory: TerritoryId | null;
}

export type Phase = 'lobby' | 'setup' | 'capitals' | 'reinforce' | 'attack' | 'fortify' | 'finished';

export interface Player {
  id: PlayerId;
  name: string;
  color: string;
  isBot: boolean;
  isNeutral: boolean;
  alive: boolean;
  cards: Card[];
  tradesMade?: number;
  armiesToPlace: number;
  conqueredThisTurn: boolean;
  order: number;
  eliminatedBy?: PlayerId;
}

export interface TerritoryState {
  owner: PlayerId | null;
  armies: number;
  hidden?: boolean;
}

export interface GameOptions {
  setupBatch: number;
  fortifyMode: 'adjacent' | 'connected';
  randomDeal: boolean;
  autoSetup: boolean;
  maxPlayers: number;
  map: 'classic' | 'world' | 'world_large' | 'europe' | 'europe_advanced' | 'greater_europe' | 'europe_classic' | 'usa' | 'asia' | 'fantasy' | 'skirmish' | 'bohemia' | 'nine_realms' | 'hexworld' | 'mega_earth' | `gen${number}-${string}`;
  cardValues: 'progressive' | 'fixed' | 'exponential';
  fogOfWar: boolean;
  spectatorChat: boolean;
  capitals: boolean;
  chooseCapitals: boolean;
  firstRoundBonus: boolean;
  balancedBlitz: boolean;
  neutrals: number;
  neutralArmies: number;
  blizzards: number;
  turnTimer: 'off' | 'move' | 'turn';
  turnTimerSeconds: number;
  stallFogLift?: number;
}

export const CAPITAL_BONUS = 2;

export const FORCED_TRADE_CARDS = 5;

export const CAPITAL_DEFENSE_DICE = 3;

export const CAPITAL_PLACEMENT_ARMIES = 3;
/** @deprecated use CAPITAL_PLACEMENT_ARMIES */
export const CHOSEN_CAPITAL_ARMIES = CAPITAL_PLACEMENT_ARMIES;

export const DEFAULT_OPTIONS: GameOptions = {
  setupBatch: 1,
  fortifyMode: 'connected',
  randomDeal: true,
  autoSetup: false,
  maxPlayers: 6,
  map: 'classic',
  cardValues: 'progressive',
  fogOfWar: false,
  spectatorChat: true,
  capitals: false,
  chooseCapitals: false,
  firstRoundBonus: true,
  balancedBlitz: false,
  neutrals: 0,
  neutralArmies: 2,
  blizzards: 0,
  turnTimer: 'off',
  turnTimerSeconds: 15,
};

export interface PendingConquest {
  from: TerritoryId;
  to: TerritoryId;
  minArmies: number;
  maxArmies: number;
}

export interface GameState {
  id: string;
  version: number;
  phase: Phase;
  options: GameOptions;
  players: Player[];
  turnOrder: PlayerId[];
  currentPlayer: PlayerId | null;
  turnNumber: number;
  round: number;
  territories: Record<TerritoryId, TerritoryState>;
  deck: Card[];
  discard: Card[];
  tradeCount: number;
  pendingConquest: PendingConquest | null;
  capitals: Record<PlayerId, TerritoryId>;
  blizzards: TerritoryId[];
  fortifiedThisTurn: boolean;
  stall?: { lastCaptureRound: number; fogLiftedRound?: number };
  fogLifted?: boolean;
  winner: PlayerId | null;
  seed: number;
  rngState: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface PlaceAction {
  type: 'place';
  placements: Record<TerritoryId, number>;
}

export interface ChooseCapitalAction {
  type: 'choose_capital';
  territory: TerritoryId;
}

export interface TradeAction {
  type: 'trade';
  cardIds: number[];
}

export interface AttackAction {
  type: 'attack';
  from: TerritoryId;
  to: TerritoryId;
  dice?: number;
  blitz?: boolean;
  occupy?: number | 'min' | 'max';
  stopAt?: number;
}

export interface OccupyAction {
  type: 'occupy';
  armies: number;
}

export interface EndAttackAction {
  type: 'end_attack';
}

export interface FortifyAction {
  type: 'fortify';
  from: TerritoryId;
  to: TerritoryId;
  armies: number;
}

export interface EndTurnAction {
  type: 'end_turn';
}

export interface SurrenderAction {
  type: 'surrender';
}

export type Action =
  | PlaceAction
  | ChooseCapitalAction
  | TradeAction
  | AttackAction
  | OccupyAction
  | EndAttackAction
  | FortifyAction
  | EndTurnAction
  | SurrenderAction;

export type ActionType = Action['type'];

export interface ReinforcementBreakdown {
  territories: number;
  fromTerritories: number;
  continents: { id: string; bonus: number }[];
  zones?: { id: string; bonus: number }[];
  capitals: number;
  fromCapitals: number;
  hidden?: boolean;
  fromTurnOrder?: number;
  total: number;
}

export type GameEvent =
  | { type: 'game_started'; players: PlayerId[]; turnOrder: PlayerId[] }
  | { type: 'phase'; phase: Phase; player: PlayerId | null }
  | { type: 'turn_started'; player: PlayerId; turnNumber: number; round: number; reinforcements: ReinforcementBreakdown }
  | { type: 'fog_lifted'; rounds: number }
  | { type: 'placed'; player: PlayerId; territory: TerritoryId; armies: number }
  | { type: 'traded'; player: PlayerId; cardIds: number[]; cards: Card[]; armies: number; bonusTerritory: TerritoryId | null; auto?: boolean }
  | {
      type: 'battle';
      attacker: PlayerId;
      defender: PlayerId;
      from: TerritoryId;
      to: TerritoryId;
      attackerDice: number[];
      defenderDice: number[];
      attackerLosses: number;
      defenderLosses: number;
      fromArmies: number;
      toArmies: number;
      balanced?: boolean;
    }
  | { type: 'conquered'; player: PlayerId; from: TerritoryId; to: TerritoryId; previousOwner: PlayerId }
  | { type: 'moved'; player: PlayerId; from: TerritoryId; to: TerritoryId; armies: number }
  | { type: 'card_drawn'; player: PlayerId }
  | { type: 'cards_taken'; player: PlayerId; from: PlayerId; count: number }
  | { type: 'eliminated'; player: PlayerId; by: PlayerId | null }
  | { type: 'capitals_assigned'; capitals: Record<PlayerId, TerritoryId> }
  | { type: 'capital_chosen'; player: PlayerId; territory: TerritoryId; armies: number; auto?: boolean }
  | { type: 'blizzards'; territories: TerritoryId[] }
  | { type: 'capital_captured'; player: PlayerId; territory: TerritoryId; previousOwner: PlayerId }
  | { type: 'fogged'; kind: GameEvent['type'] }
  | { type: 'turn_ended'; player: PlayerId }
  | { type: 'timeout'; player: PlayerId; scope: 'move' | 'turn' }
  | { type: 'game_over'; winner: PlayerId; reason?: 'domination' | 'capitals' };

export interface ActionResult {
  state: GameState;
  events: GameEvent[];
}

export class RuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuleError';
  }
}
