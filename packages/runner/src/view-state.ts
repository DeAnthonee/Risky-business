import { chooseBotAction, type Action, type GameState, type GameView, type PlayerId, type RandomSource } from '@risk/engine';

export function stateFromView(view: GameView): GameState {
  const { players, deckSize: _d, discardSize: _s, you: _y, legal: _l, continentOwners: _c, ...rest } = view;
  return {
    ...rest,
    players: players.map(({ cardCount: _cc, territoryCount: _tc, armyCount: _ac, continents: _co, income: _i, cards, ...p }) => ({
      ...p,
      cards: cards ?? [],
    })),
    deck: [],
    discard: [],
    seed: 0,
    rngState: 0,
  };
}

export function chooseMove(view: GameView, me: PlayerId, random: RandomSource = Math.random): Action | null {
  const action = chooseBotAction(stateFromView(view), me, random);
  if (action) return action;
  if (view.legal?.yourTurn && view.legal.canEndTurn) return { type: 'end_turn' };
  return null;
}
