import { RuleError } from '@risk/engine';
import type { RecordCoachNote } from '@risk/engine';

export const COACH_MAX_CHARS = 280;
export const COACH_SHOWN = 5;
export const COACH_PER_GAME = 40;
export const COACH_GAP_MS = 10_000;

export function coachText(raw: unknown): string {
  const text = (typeof raw === 'string' ? raw : '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (!text) throw new RuleError('A coach note needs some text');
  if (text.length > COACH_MAX_CHARS) throw new RuleError(`A coach note is at most ${COACH_MAX_CHARS} characters`);
  return text;
}

export class CoachLog {
  constructor(public notes: RecordCoachNote[] = []) {}

  add(player: string, raw: unknown, version: number, now = Date.now()): RecordCoachNote {
    const text = coachText(raw);
    const mine = this.notes.filter((n) => n.player === player);
    if (mine.length >= COACH_PER_GAME) throw new RuleError(`At most ${COACH_PER_GAME} coach notes per game`);
    const last = mine.at(-1);
    if (last && now - last.at < COACH_GAP_MS) throw new RuleError(`One coach note every ${COACH_GAP_MS / 1000} seconds`);
    const note = { player, at: now, version, text };
    this.notes.push(note);
    return note;
  }

  shown(player: string): { text: string; at: number }[] {
    return this.notes
      .filter((n) => n.player === player)
      .slice(-COACH_SHOWN)
      .map((n) => ({ text: n.text, at: n.at }));
  }
}
