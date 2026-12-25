import { randomInt } from 'node:crypto';
import { chooseBotAction, chooseZergAction, ZERG_2_PARAMS, type Action, type GameState, type PlayerId } from '@risk/engine';

export { chooseBotAction };

export type BotKind = 'bot' | 'zerg';
export const BOT_KINDS: readonly BotKind[] = ['bot', 'zerg'];

const ZERG_PREFIX = 'zerg_';

export function isZergSeat(id: PlayerId): boolean {
  return id.startsWith(ZERG_PREFIX);
}

export function seatIdPrefix(kind: BotKind | null): string {
  return kind === 'zerg' ? ZERG_PREFIX : kind === 'bot' ? 'bot_' : 'p_';
}

export const ZERG_NAMES = [
  'Mark Zergburg', 'Elon Zerg', 'Zergy Mercury', 'Zerg Lightyear', 'Zerglock Holmes',
  'Bruce Zergsteen', 'Elvis Zergsley', 'Obi-Wan Zergobi', 'Darth Zerger', 'Lady Zerga',
  'Kim Zergdashian', 'Morgan Zergman', 'Leonardo DiZergio', 'Gandalf the Zerg', 'Harry Zerger',
  'Captain Zergica', 'Albert Zergstein', 'Beyonzerg', 'Mick Zergger', 'Jerry Zergfeld',
  "Shaquille O'Zerg", 'Pikazerg', 'Sir Zergalot', 'Zergeant Pepper', 'Zerg Ross',
  'Zergiana Grande', 'Keanu Zerges', 'Indiana Zergs', 'Zergbo Baggins', 'Gordon Zergsay',
  'Agatha Zergstie', 'Jimi Zergdrix', 'Zerge Clooney', 'Zergmund Freud', 'Lionel Zergsi',
  'Zergolas', 'Zerggy Pop', 'Dolly Zergton', 'Zergzilla', 'Zerg Nye',
] as const;

export function zergName(state: GameState): string {
  return freeZergName(state.players.map((p) => p.name));
}

export function freeZergName(names: readonly string[]): string {
  const taken = new Set(names.map((n) => n.trim().toLowerCase()));
  for (let i = 1; ; i++) {
    const free = ZERG_NAMES.map((n) => (i === 1 ? n : `${n} ${i}`)).filter((n) => !taken.has(n.toLowerCase()));
    if (free.length > 0) return free[randomInt(free.length)];
  }
}

export function chooseSeatAction(state: GameState, me: PlayerId, standIns: ReadonlySet<PlayerId> = new Set()): Action | null {
  const zerg = (id: PlayerId) => isZergSeat(id) || standIns.has(id);
  if (!zerg(me)) return chooseBotAction(state, me);
  const horde = new Set(state.players.filter((p) => zerg(p.id)).map((p) => p.id));
  return chooseZergAction(state, me, horde, Math.random, ZERG_2_PARAMS);
}
