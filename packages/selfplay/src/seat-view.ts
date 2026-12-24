import { applyAction, buildDeck, createRng, getMap, legalMoves, RuleError, shuffle, viewFor, type Card, type GameState, type GameView, type PlayerId } from '@risk/engine';
import { candidates, type Candidate } from './actions.js';
import { stepAgent, type Agent } from './agents.js';
import { decisionInput, type EncoderInput } from './encode.js';
import type { Traits } from './traits.js';

export function stateFromView(view: GameView, random?: () => number): GameState {
  const { players, deckSize, discardSize, you: _y, legal: _l, continentOwners: _c, ...rest } = view;
  const known = new Set(players.flatMap((p) => (p.cards ?? []).map((c) => c.id)));
  let unseen = buildDeck(getMap(view.options.map)).filter((c) => !known.has(c.id));
  if (random) unseen = shuffle(createRng(Math.floor(random() * 0x100000000) >>> 0), unseen);
  const deal = (n: number): Card[] => unseen.splice(0, Math.max(0, Math.min(n, unseen.length)));
  const hands = players.map((p) => p.cards ?? deal(p.cardCount));
  const state: GameState = {
    ...rest,
    players: players.map(({ cardCount: _cc, territoryCount: _tc, armyCount: _ac, continents: _co, income: _i, cards: _h, ...p }, i) => ({
      ...p,
      cards: hands[i],
    })),
    deck: deal(deckSize),
    discard: deal(discardSize),
    seed: 0,
    rngState: 0,
  };
  incomes.set(state, Object.fromEntries(players.filter((p) => p.income).map((p) => [p.id, p.income!.total])));
  return state;
}

const incomes = new WeakMap<GameState, Record<PlayerId, number>>();

export function publicIncomes(state: GameState): Readonly<Record<PlayerId, number>> | undefined {
  return incomes.get(state);
}

export function seatInput(state: GameState, seatIds: string[], me: string, traits: Traits, cands: Candidate[], fortifyFrom = -1): EncoderInput {
  const input = decisionInput(state, seatIds, me, traits, cands, fortifyFrom);
  const known = incomes.get(state);
  if (!known) return input;
  return {
    ...input,
    state: { ...input.state, seats: input.state.seats.map((s, i) => (s[0] && known[seatIds[i]] !== undefined ? [s[0], s[1], s[2], known[seatIds[i]]] : s)) },
  };
}

export function seatState(state: GameState, me: PlayerId, random: () => number): GameState {
  return state.options.fogOfWar ? stateFromView(viewFor(state, me), random) : state;
}

export function foggedAgent(agent: Agent): Agent {
  return {
    ...agent,
    id: agent.id,
    choose: (ctx) => {
      if (!ctx.state.options.fogOfWar) return agent.choose(ctx);
      const view = viewFor(ctx.state, ctx.me);
      const state = stateFromView(view, ctx.random);
      const legal = view.legal ?? legalMoves(state, ctx.me);
      const seen = { ...ctx, state, legal, candidates: candidates(state, ctx.me, legal) };
      const action = agent.choose(seen);
      if (action === null) return null;
      try {
        applyAction(ctx.state, ctx.me, action);
        return action;
      } catch (e) {
        if (!(e instanceof RuleError)) throw e;
        return firstCandidate.choose(seen);
      }
    },
  };
}

const firstCandidate = stepAgent('fog-fallback', () => 0);
