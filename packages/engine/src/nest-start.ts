import type { RandomSource } from './bot.js';
import { applyAction, legalMoves, startGame } from './engine.js';
import { getMap, type MapDef } from './maps.js';
import { RuleError, type ActionResult, type GameEvent, type GameState, type PlayerId, type TerritoryId } from './types.js';

export function startOnSpots(lobby: GameState, spots: Record<PlayerId, TerritoryId>, random: RandomSource = Math.random): ActionResult {
  const wanted = Object.entries(spots);
  const spotSet = new Set(wanted.map(([, t]) => t));
  if (spotSet.size !== wanted.length) throw new RuleError('Each player needs a different start spot');
  for (const [p, t] of wanted) {
    if (!lobby.players.some((x) => x.id === p && !x.isNeutral)) throw new RuleError(`Unknown player ${p}`);
    if (!(t in lobby.territories)) throw new RuleError(`Unknown territory ${t}`);
  }

  const autoSetup = lobby.options.autoSetup;
  const started = startGame({ ...lobby, options: { ...lobby.options, randomDeal: true, autoSetup: false } });
  let state = started.state;
  const events: GameEvent[] = [...started.events];
  const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)];

  const settled = new Set<TerritoryId>();
  for (const [player, spot] of wanted) {
    if (state.blizzards.includes(spot)) {
      const map = getMap(state.options.map);
      const others = state.blizzards.filter((t) => t !== spot);
      const open = Object.keys(state.territories).filter(
        (t) => !spotSet.has(t) && !state.blizzards.includes(t) && playable(map, new Set([...others, t])),
      );
      if (open.length > 0) {
        const moved = pick(open);
        state.territories[spot] = { ...state.territories[moved] };
        state.territories[moved] = { owner: null, armies: 0 };
        state.blizzards = state.blizzards.map((t) => (t === spot ? moved : t));
      } else {
        const fresh = redrawBlizzards(map, state.blizzards.length, spotSet, random);
        const freezing = fresh.filter((t) => !state.blizzards.includes(t));
        const thawing = state.blizzards.filter((t) => !fresh.includes(t));
        thawing.forEach((t, i) => {
          const from = freezing[i];
          if (from) return void (state.territories[t] = { ...state.territories[from] });
          const held = (id: PlayerId) => Object.values(state.territories).filter((x) => x.owner === id).length;
          const p = state.players.filter((x) => !x.isNeutral).sort((x, y) => held(x.id) - held(y.id))[0];
          state.territories[t] = { owner: p.id, armies: 1 };
          p.armiesToPlace = Math.max(0, p.armiesToPlace - 1);
        });
        for (const t of freezing) state.territories[t] = { owner: null, armies: 0 };
        state.blizzards = fresh;
      }
      for (const e of events) if (e.type === 'blizzards') e.territories = [...state.blizzards];
    }
    settled.add(spot);
    if (state.territories[spot].owner === player) continue;
    const held = Object.keys(state.territories).filter((t) => state.territories[t].owner === player && !settled.has(t));
    const mine = held.some((t) => !spotSet.has(t)) ? held.filter((t) => !spotSet.has(t)) : held;
    if (mine.length === 0) throw new RuleError(`${player} has no territory to trade for its start spot`);
    const other = pick(mine);
    const a = state.territories[spot];
    state.territories[spot] = state.territories[other];
    state.territories[other] = a;
  }

  if (autoSetup) {
    for (let guard = 0; state.phase === 'setup' && guard < 10_000; guard++) {
      const me = state.currentPlayer!;
      const lm = legalMoves(state, me);
      const placements: Record<TerritoryId, number> = {};
      for (let n = 0; n < lm.placeLimit; n++) {
        const t = pick(lm.canPlaceOn);
        placements[t] = (placements[t] ?? 0) + 1;
      }
      const r = applyAction(state, me, { type: 'place', placements });
      state = r.state;
      events.push(...r.events);
    }
  }
  return { state: { ...state, options: { ...state.options, autoSetup } }, events };
}

function playable(map: MapDef, blocked: Set<TerritoryId>): boolean {
  for (const c of map.continents) if (c.territories.filter((t) => !blocked.has(t)).length < 2) return false;
  const open = map.territoryIds.filter((t) => !blocked.has(t));
  if (open.length === 0) return false;
  const seen = new Set<TerritoryId>([open[0]]);
  const queue = [open[0]];
  while (queue.length) {
    const t = queue.pop()!;
    for (const n of map.adjacency[t]) if (!blocked.has(n) && !seen.has(n)) (seen.add(n), queue.push(n));
  }
  return seen.size === open.length;
}

function redrawBlizzards(map: MapDef, count: number, avoid: Set<TerritoryId>, random: RandomSource): TerritoryId[] {
  let best: TerritoryId[] = [];
  for (let attempt = 0; attempt < 20 && best.length < count; attempt++) {
    const order = map.territoryIds.filter((t) => !avoid.has(t));
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const chosen = new Set<TerritoryId>();
    for (const t of order) {
      if (chosen.size >= count) break;
      if (playable(map, new Set([...chosen, t]))) chosen.add(t);
    }
    if (chosen.size > best.length) best = map.territoryIds.filter((t) => chosen.has(t));
  }
  return best;
}
