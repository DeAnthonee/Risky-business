import { commitForOdds, exponentialTradeBonus, getMap, nextTradeValue, type GameView, type PlayerId, type TerritoryId } from '@risk/engine';
import { planConquest, type Campaign, type CampaignOptions } from './campaigns.js';

export interface KillOptions extends CampaignOptions { targetOnly?: PlayerId | null }
export interface KillPlan extends Campaign { target: PlayerId; score: number }

interface AttackStep {
  from: TerritoryId;
  to: TerritoryId;
  cost: number;
}

export function effectiveCardValue(view: GameView, me: PlayerId): number {
  const mode = view.options.cardValues;
  if (mode === 'fixed') return 3;
  const mine = view.players.find((p) => p.id === me);
  if (mode === 'progressive') {
    return Math.max(12, nextTradeValue('progressive', view.tradeCount, 0)) / 3;
  }
  const personalTrades = mine?.tradesMade ?? 0;
  const maxTableTrades = Math.max(...view.players.map((p) => p.tradesMade ?? 0), Math.floor(view.round / 3), personalTrades);
  const projectedTradeBonus = Math.max(
    exponentialTradeBonus(personalTrades),
    exponentialTradeBonus(Math.min(personalTrades + 1, 24)),
    exponentialTradeBonus(Math.min(maxTableTrades, 24)),
    12 + view.round * 2.5
  );
  return Math.max(12, projectedTradeBonus) / 3;
}

function findMultiHopKill(view: GameView, me: PlayerId, victimId: PlayerId, options: KillOptions): KillPlan | null {
  if (options.avoid.has(victimId)) return null;
  const map = getMap(view.options.map);
  const victim = view.players.find((p) => p.id === victimId);
  const mine = view.players.find((p) => p.id === me);
  if (!victim || !victim.alive || victim.isNeutral) return null;

  const livingNonNeutrals = view.players.filter((p) => p.alive && !p.isNeutral);
  const isGameEndingKill = livingNonNeutrals.length <= 2 && livingNonNeutrals.some((p) => p.id === victimId);

  const victimTerritories = map.territoryIds.filter((t) => !view.territories[t]?.hidden && view.territories[t]?.owner === victimId);
  if (victimTerritories.length === 0 || victimTerritories.length > map.territoryIds.length) return null;

  if (victim.territoryCount !== null && victim.territoryCount !== undefined) {
    if (victim.territoryCount !== victimTerritories.length) return null;
  } else if (!isGameEndingKill) {
    return null;
  }

  const own = (t: string) => view.territories[t]?.owner === me && !view.territories[t]?.hidden;
  const armies = (t: string) => view.territories[t]?.armies ?? 0;
  const caps = new Set(view.options.capitals ? Object.values(view.capitals ?? {}) : []);
  const blizzards = new Set(view.blizzards ?? []);

  const totalVictimArmies = victimTerritories.reduce((sum, t) => sum + armies(t), 0);
  const myTotalMovableArmies = map.territoryIds
    .filter(own)
    .reduce((sum, t) => sum + Math.max(0, armies(t) - options.floor(t)), 0) + (options.reinforcements ?? 0);

  if (totalVictimArmies > myTotalMovableArmies * 0.95 && (options.reinforcements ?? 0) === 0) {
    return null;
  }

  const isScaling = view.options.cardValues === 'progressive' || view.options.cardValues === 'exponential';
  const cardVal = effectiveCardValue(view, me);
  const myCards = mine?.cardCount ?? 0;
  const victimCards = victim.cardCount ?? 0;
  const setsMe = (myCards + victimCards) >= 5;
  const isHighEV = setsMe || victimCards >= 3 || (isScaling && (victimCards >= 2 || cardVal >= 12)) || (victimCards * cardVal >= 20);

  const expectedLoss = (t: string): number => {
    const d = armies(t);
    const isCap = caps.has(t);
    return Math.ceil(d * (isCap ? 2 : 1.25)) + 2;
  };

  const transitWeight = (to: string): number => {
    if (own(to)) return 0;
    if (blizzards.has(to) || options.noAttack.has(to)) return Infinity;
    const toOwner = view.territories[to]?.owner;

    if (toOwner && options.avoid.has(toOwner)) {
      if (!isHighEV) return Infinity;
    }

    const d = armies(to);
    const base = expectedLoss(to);

    if (toOwner !== victimId) {
      const avoidPenalty = (!isHighEV && toOwner && options.avoid.has(toOwner)) ? 4 : 0;
      return base + 1 + d * 0.25 + avoidPenalty;
    }
    return base;
  };

  const buildAttackTree = (initialNodes: Set<string>): {
    attacks: AttackStep[];
    roots: string[];
    requirements: Record<TerritoryId, number>;
    placements: Record<TerritoryId, number>;
    totalDeficit: number;
    totalCost: number;
    occupy?: number;
  } | null => {
    const activeNodes = new Set<string>(initialNodes);
    const uncovered = new Set<string>(victimTerritories);
    const attacks: AttackStep[] = [];

    while (uncovered.size > 0) {
      const dist = new Map<string, number>();
      const prev = new Map<string, string>();
      const queue: string[] = [];

      for (const node of activeNodes) {
        dist.set(node, 0);
        queue.push(node);
      }

      const visited = new Set<string>();
      while (queue.length > 0) {
        queue.sort((a, b) => (dist.get(a) ?? Infinity) - (dist.get(b) ?? Infinity));
        const curr = queue.shift()!;
        if (visited.has(curr)) continue;
        visited.add(curr);

        const dCurr = dist.get(curr) ?? Infinity;
        if (!Number.isFinite(dCurr)) break;

        const neighbours = map.adjacency[curr] ?? [];
        for (const next of neighbours) {
          if (blizzards.has(next) || options.noAttack.has(next)) continue;
          const w = transitWeight(next);
          if (!Number.isFinite(w)) continue;
          const newDist = dCurr + w;
          if (newDist < (dist.get(next) ?? Infinity)) {
            dist.set(next, newDist);
            prev.set(next, curr);
            queue.push(next);
          }
        }
      }

      let bestTarget: string | null = null;
      let bestDist = Infinity;
      for (const target of uncovered) {
        const d = dist.get(target) ?? Infinity;
        if (d < bestDist) {
          bestDist = d;
          bestTarget = target;
        }
      }

      if (!bestTarget || !Number.isFinite(bestDist)) {
        return null;
      }

      const path: string[] = [];
      let curr: string | undefined = bestTarget;
      while (curr && !activeNodes.has(curr)) {
        path.unshift(curr);
        curr = prev.get(curr);
      }
      if (!curr) return null;
      path.unshift(curr);

      for (let i = 0; i < path.length - 1; i++) {
        const u = path[i];
        const v = path[i + 1];
        attacks.push({ from: u, to: v, cost: expectedLoss(v) + 1 });
        activeNodes.add(v);
        uncovered.delete(v);
      }
    }

    const roots = [...new Set(attacks.map((a) => a.from).filter(own))];
    if (roots.length === 0) return null;

    const childrenOf = new Map<string, string[]>();
    for (const a of attacks) {
      const list = childrenOf.get(a.from) ?? [];
      if (!list.includes(a.to)) list.push(a.to);
      childrenOf.set(a.from, list);
    }

    const subtreeCostCache = new Map<string, number>();
    const computeSubtreeCost = (node: string): number => {
      if (subtreeCostCache.has(node)) return subtreeCostCache.get(node)!;
      const directLoss = own(node) ? 0 : expectedLoss(node) + 1;
      const children = childrenOf.get(node) ?? [];
      const childrenCost = children.reduce((sum, c) => sum + computeSubtreeCost(c), 0);
      const total = directLoss + childrenCost;
      subtreeCostCache.set(node, total);
      return total;
    };

    const requirements: Record<TerritoryId, number> = {};
    const placements: Record<TerritoryId, number> = {};
    let totalDeficit = 0;

    for (const r of roots) {
      const neededFromRoot = (childrenOf.get(r) ?? []).reduce((sum, c) => sum + computeSubtreeCost(c), 0);
      const req = options.floor(r) + neededFromRoot + 1;
      requirements[r] = req;
      const def = Math.max(0, req - armies(r));
      if (def > 0) placements[r] = def;
      totalDeficit += def;
    }

    if (totalDeficit > (options.reinforcements ?? 0)) {
      return null;
    }

    let occupy: number | undefined;
    const tr = options.transfer;
    if (tr) {
      const step = attacks.find((a) => a.from === tr.from && a.to === tr.to);
      if (step) {
        const toNeed = computeSubtreeCost(tr.to);
        const otherChildren = (childrenOf.get(tr.from) ?? []).filter((c) => c !== tr.to);
        const fromNeed = otherChildren.reduce((sum, c) => sum + computeSubtreeCost(c), 0);
        const cap = options.floor(tr.from);
        const available = Math.max(0, armies(tr.from) - cap);

        if (fromNeed === 0) {
          occupy = Math.min(tr.max, Math.max(tr.min, available));
        } else {
          const surplus = Math.max(0, available - toNeed - fromNeed);
          const branchOccupy = Math.round(toNeed + surplus * 0.5);
          occupy = Math.min(tr.max, Math.max(tr.min, branchOccupy));
        }
      }
    }

    const totalCost = attacks.reduce((sum, a) => sum + a.cost, 0);
    return { attacks, roots, requirements, placements, totalDeficit, totalCost, occupy };
  };

  const myOwned = map.territoryIds.filter(own);
  const movableOwned = myOwned.filter((t) => armies(t) - options.floor(t) >= 2);
  const candidateLaunchpads = (options.reinforcements ?? 0) > 0
    ? [...myOwned].sort((a, b) => armies(b) - armies(a))
    : movableOwned.sort((a, b) => armies(b) - armies(a));

  let bestTree: ReturnType<typeof buildAttackTree> = null;
  let bestScore = -Infinity;

  for (const root of candidateLaunchpads) {
    const tree = buildAttackTree(new Set([root]));
    if (!tree) continue;
    let score = 250 + victimCards * cardVal;
    if (isGameEndingKill) score += 500;
    if (myTotalMovableArmies >= totalVictimArmies * 1.25) score += 250;
    if (setsMe) score += 350;
    if (victimCards >= 3) score += isScaling ? 80 : 40;
    if (victimTerritories.length <= 3) score += 40;
    const costPenalty = Math.min(60, tree.totalCost * 0.08);
    score -= costPenalty + tree.totalDeficit * 0.2;
    if (score > bestScore) {
      bestScore = score;
      bestTree = tree;
    }
  }

  const multiRoots = (options.reinforcements ?? 0) > 0 ? myOwned : movableOwned;
  if (multiRoots.length > 1) {
    const multiTree = buildAttackTree(new Set(multiRoots));
    if (multiTree) {
      let score = 250 + victimCards * cardVal;
      if (isGameEndingKill) score += 500;
      if (myTotalMovableArmies >= totalVictimArmies * 1.25) score += 250;
      if (setsMe) score += 350;
      if (victimCards >= 3) score += isScaling ? 80 : 40;
      if (victimTerritories.length <= 3) score += 40;
      const costPenalty = Math.min(60, multiTree.totalCost * 0.08);
      score -= costPenalty + multiTree.totalDeficit * 0.2;
      if (score > bestScore) {
        bestScore = score;
        bestTree = multiTree;
      }
    }
  }

  if (!bestTree) return null;

  return {
    target: victimId,
    score: bestScore,
    cost: bestTree.totalCost,
    deficit: bestTree.totalDeficit,
    requirements: bestTree.requirements,
    placements: bestTree.placements,
    attacks: bestTree.attacks.map((a) => ({ from: a.from, to: a.to, keep: 1 })),
    occupy: bestTree.occupy,
  };
}

export function planElimination(view: GameView, me: PlayerId, options: KillOptions): KillPlan | null {
  const map = getMap(view.options.map);
  const mine = view.players.find((p) => p.id === me);
  const cardVal = effectiveCardValue(view, me);
  const isScaling = view.options.cardValues === 'progressive' || view.options.cardValues === 'exponential';
  const livingNonNeutrals = view.players.filter((p) => p.alive && !p.isNeutral);

  let best: KillPlan | null = null;

  for (const victim of view.players) {
    if (!victim.alive || victim.isNeutral || victim.id === me || (options.targetOnly && victim.id !== options.targetOnly)) continue;

    if (options.avoid.has(victim.id)) continue;

    const setsMe = ((mine?.cardCount ?? 0) + victim.cardCount) >= 5;
    const ts = map.territoryIds.filter((t) => !view.territories[t]?.hidden && view.territories[t]?.owner === victim.id);
    if (!ts.length) continue;

    const isGameEndingKill = livingNonNeutrals.length <= 2 && livingNonNeutrals.some((p) => p.id === victim.id);

    const multiHop = findMultiHopKill(view, me, victim.id, options);
    if (multiHop && multiHop.score > 0) {
      if (!best || multiHop.score > best.score) {
        best = multiHop;
      }
      continue;
    }

    if (ts.length <= 5 && (victim.territoryCount === ts.length || (victim.territoryCount === null && isGameEndingKill))) {
      const campaign = planConquest(view, me, ts, options);
      if (campaign) {
        const score = 35 + victim.cardCount * cardVal + (victim.cardCount >= 3 ? (isScaling ? 20 : 8) : 0) +
          (setsMe ? cardVal * 2.5 : 0) - campaign.cost - campaign.deficit * 0.25;
        if (score > 0 && (!best || score > best.score)) {
          best = { ...campaign, target: victim.id, score };
        }
      }
    }
  }

  return best;
}
