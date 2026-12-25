import type { GameEvent } from '@risk/engine';

type Battle = Extract<GameEvent, { type: 'battle' }>;
type Conquered = Extract<GameEvent, { type: 'conquered' }>;

export interface BattleSummary {
  type: 'battle_summary';
  attacker: string;
  defender: string;
  from: string;
  to: string;
  rolls: number;
  fromStart: number;
  fromEnd: number;
  toStart: number;
  toEnd: number;
  attackerLosses: number;
  defenderLosses: number;
  conquered: Conquered | null;
  movedIn: number | null;
  battles: Battle[];
}

export interface FoggedRun {
  type: 'fogged_run';
  kind: string;
  count: number;
}

export type LogItem = { key: string; e: GameEvent | BattleSummary | FoggedRun };

export function logItems(batches: { id: string | number; events: GameEvent[] }[], keep: (e: GameEvent) => boolean): LogItem[] {
  const out: LogItem[] = [];
  let openConquest: BattleSummary | null = null;
  for (const b of batches) {
    b.events.forEach((e, i) => {
      const key = `${b.id}-${i}`;
      const last = out[out.length - 1]?.e;
      if (e.type === 'battle') {
        if (
          last?.type === 'battle_summary' &&
          !last.conquered &&
          last.attacker === e.attacker &&
          last.from === e.from &&
          last.to === e.to
        ) {
          last.rolls++;
          last.fromEnd = e.fromArmies;
          last.toEnd = e.toArmies;
          last.attackerLosses += e.attackerLosses;
          last.defenderLosses += e.defenderLosses;
          last.battles.push(e);
          return;
        }
        openConquest = null;
        out.push({
          key,
          e: {
            type: 'battle_summary',
            attacker: e.attacker,
            defender: e.defender,
            from: e.from,
            to: e.to,
            rolls: 1,
            fromStart: e.fromArmies + e.attackerLosses,
            fromEnd: e.fromArmies,
            toStart: e.toArmies + e.defenderLosses,
            toEnd: e.toArmies,
            attackerLosses: e.attackerLosses,
            defenderLosses: e.defenderLosses,
            conquered: null,
            movedIn: null,
            battles: [e],
          },
        });
        return;
      }
      if (e.type === 'conquered' && last?.type === 'battle_summary' && !last.conquered && last.to === e.to && last.attacker === e.player) {
        last.conquered = e;
        openConquest = last;
        return;
      }
      if (e.type === 'moved' && openConquest && openConquest.from === e.from && openConquest.to === e.to) {
        openConquest.movedIn = e.armies;
        openConquest = null;
        return;
      }
      if (e.type === 'turn_started') openConquest = null;
      if (e.type === 'fogged' && last?.type === 'fogged_run' && last.kind === e.kind) {
        last.count++;
        return;
      }
      if (e.type === 'fogged') {
        out.push({ key, e: { type: 'fogged_run', kind: e.kind, count: 1 } });
        return;
      }
      if (keep(e)) out.push({ key, e });
    });
  }
  return out;
}
