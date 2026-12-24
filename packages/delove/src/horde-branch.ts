import { chooseZergAction, getMap } from '@risk/engine';
import { actionSteps, isZergName, zergParamsFor, type StepContext } from '@risk/selfplay';
import { hordeOf } from './zerg-branch.js';

type StepPick = (ctx: StepContext) => number;

export function hordeRolloutPick(base: StepPick): StepPick {
  return (ctx) => {
    const player = ctx.state.players.find((p) => p.id === ctx.me);
    if (!player || !isZergName(player.name)) return base(ctx);
    const horde = hordeOf(ctx.state, ctx.me);
    const ids = getMap(ctx.state.options.map).territoryIds;
    const safe = (i: number) => {
      const c = ctx.candidates[i];
      return c[0] !== 'attack' || !horde.has(ctx.state.territories[ids[c[2]]].owner ?? '');
    };
    const fallback = () => {
      const b = base(ctx);
      if (safe(b)) return b;
      const end = ctx.candidates.findIndex((c) => c[0] === 'end_turn');
      return end >= 0 ? end : Math.max(0, ctx.candidates.findIndex((_, i) => safe(i)));
    };
    const action = chooseZergAction(ctx.state, ctx.me, horde, ctx.random, zergParamsFor(player.name));
    if (!action || action.type === 'surrender') return fallback();
    const steps = actionSteps(ctx.state, ctx.me, ctx.legal, action);
    let choice = -1;
    if (ctx.fortifyFrom === null) choice = steps[0]?.choice ?? -1;
    else if (steps.length === 2 && steps[1].fortifyFrom === ctx.fortifyFrom) choice = steps[1].choice;
    return choice >= 0 && choice < ctx.candidates.length ? choice : fallback();
  };
}
