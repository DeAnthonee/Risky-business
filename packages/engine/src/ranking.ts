import type { GameState, PlayerId } from './types.js';

export function placementPoints(placement: number, players: number): number {
  if (!Number.isInteger(players) || players < 2 || !Number.isInteger(placement) || placement < 1 || placement > players) throw new Error('Invalid placement');
  const centered = (players + 1) / 2 - placement;
  return Math.sign(centered) * Math.ceil(Math.abs(centered));
}

export const KILL_POINTS = 1;

export interface RankedSeat { key: string; name: string; placement: number; killed?: string[] }
export interface RankedGame { gameId: string; seats: RankedSeat[] }
export interface RankingRow {
  key: string; name: string; rank: number; points: number;
  games: number; wins: number; losses: number; winRate: number; avgPlacement: number;
  kills: number; victims: Record<string, number>;
}

export function gamePoints(seat: RankedSeat, players: number): number {
  return placementPoints(seat.placement, players) + KILL_POINTS * (seat.killed?.length ?? 0);
}

export interface Placement {
  id: PlayerId;
  placement: number;
  killed: PlayerId[];
}

export function finalPlacements(state: GameState, eliminationOrder: readonly PlayerId[]): Placement[] {
  const totals = (id: PlayerId) => Object.values(state.territories).filter((t) => t.owner === id);
  const players = state.players
    .filter((p) => !p.isNeutral)
    .sort((a, b) => {
      if (a.id === state.winner) return -1;
      if (b.id === state.winner) return 1;
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      if (!a.alive) return eliminationOrder.indexOf(b.id) - eliminationOrder.indexOf(a.id) || a.order - b.order;
      const at = totals(a.id);
      const bt = totals(b.id);
      return bt.length - at.length || bt.reduce((n, t) => n + t.armies, 0) - at.reduce((n, t) => n + t.armies, 0) || a.order - b.order;
    });
  return players.map((p, i) => ({ id: p.id, placement: i + 1, killed: players.filter((v) => !v.alive && v.eliminatedBy === p.id).map((v) => v.id) }));
}

export function rankLeaderboard(results: readonly RankedGame[]): RankingRow[] {
  const rows = new Map<string, RankingRow & { places: number }>();
  const seen = new Set<string>();
  for (const result of results) {
    if (seen.has(result.gameId) || result.seats.length < 2) continue;
    seen.add(result.gameId);
    for (const seat of result.seats) {
      const row = rows.get(seat.key) ?? { key: seat.key, name: seat.name, rank: 0, points: 0, games: 0, wins: 0, losses: 0, winRate: 0, avgPlacement: 0, kills: 0, victims: {}, places: 0 };
      row.name = seat.name;
      row.points = Math.max(0, row.points + gamePoints(seat, result.seats.length));
      row.games++;
      row.wins += Number(seat.placement === 1);
      row.losses = row.games - row.wins;
      row.places += seat.placement;
      row.avgPlacement = Math.round(row.places / row.games * 100) / 100;
      row.winRate = Math.round(row.wins / row.games * 1000) / 10;
      for (const victim of seat.killed ?? []) {
        row.kills++;
        row.victims[victim] = (row.victims[victim] ?? 0) + 1;
      }
      rows.set(seat.key, row);
    }
  }
  return [...rows.values()].sort((a, b) => b.points - a.points || b.wins - a.wins || b.kills - a.kills || a.avgPlacement - b.avgPlacement || a.key.localeCompare(b.key))
    .map(({ places: _places, ...row }, i) => ({ ...row, rank: i + 1 }));
}
