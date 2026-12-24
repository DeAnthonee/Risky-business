import { chooseBotAction, chooseZergAction, ZERG_2_PARAMS, type Action, type PlayerId } from '@risk/engine';
import { listenFeatures, secondOrderFeatures } from './features.js';
import type { TalkSeat, TalkView, Speech } from './game.js';
import { predict, type ListenerModel } from './listener.js';

export type Belief = (view: TalkView, target: PlayerId) => number;

export const heuristicBelief: Belief = (view, target) => {
  const claimers = new Set(view.chat.filter((m) => m.kind === 'claim_zerg').map((m) => m.from));
  if (!claimers.has(target)) return 0.1;
  const hitHorde = view.battles.some((b) => b.attacker === target && (b.defender === view.me || (claimers.has(b.defender) && b.defender !== target)));
  return hitHorde ? 0.1 : 0.9;
};

export function stackedBelief(first: ListenerModel, second: ListenerModel): Belief {
  return (view, target) => {
    const p1 = (seat: PlayerId) => predict(first, listenFeatures(view.me, seat, view.chat, view.battles, view.state.round));
    const x1 = listenFeatures(view.me, target, view.chat, view.battles, view.state.round);
    return predict(second, [...x1, ...secondOrderFeatures(view.me, target, view.battles, view.state.round, p1)]);
  };
}

export function modelBelief(model: ListenerModel): Belief {
  return (view, target) => predict(model, listenFeatures(view.me, target, view.chat, view.battles, view.state.round));
}

function others(view: TalkView): PlayerId[] {
  return view.state.players.filter((p) => p.alive && !p.isNeutral && p.id !== view.me).map((p) => p.id);
}

export function believedAllies(view: TalkView, belief: Belief, threshold = 0.5): Set<PlayerId> {
  return new Set(others(view).filter((j) => belief(view, j) > threshold));
}

function playAsZerg(view: TalkView, allies: ReadonlySet<PlayerId>): Action | null {
  const horde = new Set([view.me, ...allies]);
  const a = chooseZergAction(view.state, view.me, horde, view.random, ZERG_2_PARAMS);
  return a?.type === 'surrender' ? chooseBotAction(view.state, view.me, view.random) : a;
}

function zergTalk(view: TalkView, belief: Belief, said: Set<string>): Speech | null {
  if (!said.has('claim')) {
    said.add('claim');
    return { kind: 'claim_zerg' };
  }
  const me = view.me;
  const hitMe = view.battles.filter((b) => b.defender === me && b.round >= view.state.round - 1).map((b) => b.attacker);
  const claimers = new Set(view.chat.filter((m) => m.kind === 'claim_zerg').map((m) => m.from));
  const traitor = hitMe.find((j) => claimers.has(j) && !said.has(`accuse:${j}`));
  if (traitor) {
    said.add(`accuse:${traitor}`);
    return { kind: 'accuse', about: traitor };
  }
  const ally = others(view).find((j) => belief(view, j) > 0.5 && !said.has(`vouch:${j}`));
  if (ally) {
    said.add(`vouch:${ally}`);
    return { kind: 'vouch', about: ally };
  }
  return null;
}

export function zergSeat(belief: Belief, talks = true, id = 'talk-zerg@0'): TalkSeat {
  return {
    role: 'zerg',
    make: () => {
      const said = new Set<string>();
      return {
        id: talks ? id : `${id}:quiet`,
        speak: talks ? (view) => zergTalk(view, belief, said) : undefined,
        act: (view) => playAsZerg(view, believedAllies(view, belief)),
      };
    },
  };
}

export function impostorSeat(kind: 'claimer' | 'mimic', betrayRound = 4): TalkSeat {
  return {
    role: 'impostor',
    make: () => {
      const said = new Set<string>();
      return {
        id: `impostor:${kind}`,
        speak: (view) => zergTalk(view, heuristicBelief, said),
        act: (view) => {
          if (kind === 'mimic' && view.state.round < betrayRound) {
            const claimers = new Set(view.chat.filter((m) => m.kind === 'claim_zerg' && m.from !== view.me).map((m) => m.from));
            return playAsZerg(view, claimers);
          }
          return chooseBotAction(view.state, view.me, view.random);
        },
      };
    },
  };
}

export function plainSeat(noisy = false): TalkSeat {
  return {
    role: 'plain',
    make: () => ({
      id: noisy ? 'plain:noisy' : 'plain',
      speak: noisy
        ? (view) => {
            const hit = view.battles.filter((b) => b.defender === view.me && b.round === view.state.round - 1).map((b) => b.attacker);
            return hit.length ? { kind: 'accuse', about: hit[hit.length - 1] } : null;
          }
        : undefined,
      act: (view) => chooseBotAction(view.state, view.me, view.random),
    }),
  };
}
