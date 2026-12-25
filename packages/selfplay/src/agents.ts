import { chooseBotAction, chooseZergAction, getMap, ZERG_1_PARAMS, ZERG_2_PARAMS, type ZergParams, type Action, type GameState, type LegalMoves, type PlayerId, type RandomSource } from '@risk/engine';
import { candidates, candidateToAction, type Candidate } from './actions.js';
import type { Traits } from './traits.js';

export interface DecisionContext {
  state: GameState;
  me: PlayerId;
  seat: number;
  legal: LegalMoves;
  candidates: Candidate[];
  traits: Traits;
  random: RandomSource;
}

export interface Agent {
  id: string;
  choose(ctx: DecisionContext): Action | null;
  fogInputs?: number;
}

export const riskyBot: Agent = {
  id: 'risky@1',
  choose: (ctx) => chooseBotAction(ctx.state, ctx.me, ctx.random),
};

export const isZergName = (name: string) => name.startsWith('zerg');
export function makeZergAgent(id: string, params: ZergParams): Agent {
  if (!isZergName(id)) throw new Error(`a Zerg agent's id must start with "zerg" (got ${id})`);
  return {
    id,
    choose: (ctx) => {
      const horde = new Set(ctx.state.players.filter((p) => isZergName(p.name)).map((p) => p.id));
      horde.add(ctx.me);
      return chooseZergAction(ctx.state, ctx.me, horde, ctx.random, params);
    },
  };
}
export const zergBot: Agent = makeZergAgent('zerg@1', ZERG_1_PARAMS);
export const zergBot2: Agent = makeZergAgent('zerg@2', ZERG_2_PARAMS);

export function zergParamsFor(name: string): ZergParams {
  return name === 'zerg@2' ? ZERG_2_PARAMS : ZERG_1_PARAMS;
}

export interface StepContext extends DecisionContext {
  fortifyFrom: number | null;
}

export function stepAgent(id: string, pick: (ctx: StepContext) => number): Agent {
  return {
    id,
    choose: (ctx) => {
      if (ctx.candidates.length === 0) return null;
      const map = getMap(ctx.state.options.map);
      const choose = (step: StepContext) => {
        const i = pick(step);
        if (!Number.isInteger(i) || i < 0 || i >= step.candidates.length) throw new Error(`${id} picked candidate ${i} of ${step.candidates.length}`);
        return step.candidates[i];
      };
      const c = choose({ ...ctx, fortifyFrom: null });
      if (c[0] !== 'fortify_from') return candidateToAction(map, c);
      const from = c[1];
      const second = candidates(ctx.state, ctx.me, ctx.legal, map.territoryIds[from]);
      return candidateToAction(map, choose({ ...ctx, candidates: second, fortifyFrom: from }), from);
    },
  };
}

export const randomAgent: Agent = stepAgent('random@1', (ctx) => Math.floor(ctx.random() * ctx.candidates.length));

const REGISTRY = new Map<string, Agent>([riskyBot, randomAgent, zergBot, zergBot2].map((a) => [a.id, a]));

export function registerAgent(agent: Agent): void {
  REGISTRY.set(agent.id, agent);
}

export function resolveAgent(id: string): Agent {
  const a = REGISTRY.get(id);
  if (!a) throw new Error(`Unknown agent "${id}" (known: ${[...REGISTRY.keys()].join(', ')})`);
  return a;
}

export function knownAgents(): string[] {
  return [...REGISTRY.keys()];
}
