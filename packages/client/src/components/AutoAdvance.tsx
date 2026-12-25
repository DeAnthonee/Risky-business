import { useEffect, useState } from 'react';
import { api, type GameSummary, type TournamentView } from '../api';

const COUNTDOWN_S = 8;
const GEN_COUNTDOWN_S = 4;
const TABLE_COUNTDOWN_S = 6;
const POLL_FIRST_MS = 2_000;
const POLL_MAX_MS = 10_000;

const GENERATION_MATCH = /^Generation \S+ Match \d+$/;

export function isGenerationGame(name: string | null | undefined): boolean {
  return !!name && GENERATION_MATCH.test(name);
}

export function pickLiveGame(games: GameSummary[], exclude: string | null): GameSummary | null {
  return games.find((g) => g.phase !== 'lobby' && g.phase !== 'finished' && !g.tournamentId && g.id !== exclude) ?? null;
}

export function pickNextGenerationGame(games: GameSummary[], exclude: string | null): GameSummary | null {
  const live = games.find((g) => isGenerationGame(g.name) && !g.tournamentId && g.phase !== 'lobby' && g.phase !== 'finished' && g.id !== exclude);
  if (live) return live;

  const lobby = games.find((g) => isGenerationGame(g.name) && !g.tournamentId && g.phase === 'lobby' && g.id !== exclude);
  if (lobby) return lobby;

  return null;
}

export function pickTournamentTable(t: TournamentView, from: string | null): { id: string; label: string } | null {
  const tables = t.rounds.flatMap((r) =>
    r.matches.map((m, i) => ({ m, round: r.round, label: r.matches.length === 1 && r.round > 1 ? 'the final' : `round ${r.round} table ${i + 1}` })),
  );
  const winner = tables.find((x) => x.m.gameId === from)?.m.winner;
  const playing = tables.filter((x) => x.m.status === 'playing' && x.m.gameId && x.m.gameId !== from).sort((a, b) => b.round - a.round);
  const next = (winner && playing.find((x) => x.m.players.some((p) => p.entrantId === winner))) || playing[0];
  return next ? { id: next.m.gameId!, label: next.label } : null;
}

export function useTournamentTable(enabled: boolean, tournamentId: string | undefined, from: string): { next: { id: string; label: string } | null; over: boolean } {
  const [found, setFound] = useState<{ id: string; label: string } | null>(null);
  const [over, setOver] = useState(false);
  useEffect(() => {
    if (!enabled || !tournamentId) return;
    let alive = true;
    let delay = POLL_FIRST_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const t = (await api.getTournament(tournamentId)).tournament;
        if (!alive) return;
        const next = pickTournamentTable(t, from);
        setFound((cur) => (cur?.id === next?.id ? cur : next));
        if (!next && t.status === 'finished') return setOver(true);
        if (next) delay = POLL_FIRST_MS;
      } catch {
      }
      if (!alive) return;
      timer = setTimeout(poll, delay);
      delay = Math.min(POLL_MAX_MS, delay * 2);
    };
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
      setFound(null);
      setOver(false);
    };
  }, [enabled, tournamentId, from]);
  return { next: found, over };
}

export function useLiveGame(enabled: boolean, exclude: string | null, generationOnly = false): GameSummary | null {
  const [found, setFound] = useState<GameSummary | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let delay = POLL_FIRST_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const games = (await api.listGames()).games;
        const next = generationOnly ? pickNextGenerationGame(games, exclude) : pickLiveGame(games, exclude);
        if (!alive) return;
        if (next) {
          setFound(next);
          return;
        }
      } catch {
      }
      if (!alive) return;
      timer = setTimeout(poll, delay);
      delay = Math.min(POLL_MAX_MS, delay * 2);
    };
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
      setFound(null);
    };
  }, [enabled, exclude, generationOnly]);
  return found;
}

export interface AutoSpectate {
  advance: (gameId: string) => void;
  stay: () => void;
}

export function AutoAdvance({
  from,
  auto,
  generationOnly = false,
  tournamentId,
}: {
  from: string;
  auto: AutoSpectate;
  generationOnly?: boolean;
  tournamentId?: string;
}) {
  const [left, setLeft] = useState(tournamentId ? TABLE_COUNTDOWN_S : generationOnly ? GEN_COUNTDOWN_S : COUNTDOWN_S);
  const live = useLiveGame(!tournamentId, from, generationOnly);
  const table = useTournamentTable(!!tournamentId, tournamentId, from);
  const next = tournamentId ? table.next : live ? { id: live.id, label: live.name } : null;

  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);

  useEffect(() => {
    if (left <= 0 && next) auto.advance(next.id);
  }, [left, next, auto]);

  if (tournamentId && table.over) return <span className="auto-redirect-banner">The tournament is over.</span>;
  const what = tournamentId ? 'Next table' : generationOnly ? 'Next match' : 'Next live game';
  const waiting = tournamentId ? 'Waiting for the next table…' : generationOnly ? 'Waiting for next generation match…' : 'Waiting for a live game…';
  return (
    <span className="auto-redirect-banner">
      {left > 0 ? (
        <span>
          {what} in <span className="countdown-badge">{left}s</span>…
        </span>
      ) : (
        <span className="pulse">{waiting}</span>
      )}
      {next && (
        <button className="small primary" onClick={() => auto.advance(next.id)}>
          Watch {next.label} now
        </button>
      )}
      <button className="small" onClick={auto.stay} title={tournamentId ? 'Keep watching this table' : 'Stop auto-spectate and keep watching this game'}>
        Stay here
      </button>
    </span>
  );
}
