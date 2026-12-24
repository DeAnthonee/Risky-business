import { useCallback, useEffect, useRef, useState } from 'react';
import type { Action, GameEvent, GameView } from '@risk/engine';
import { GameSocket, type ChatMessage, type PresenceMessage, type StateMessage, type TournamentTableRef } from './api';
import type { BigMoveMessage } from './api';

const REACTION_MS = 4_500;

export interface EventBatch {
  id: number;
  version: number;
  events: GameEvent[];
}

export interface GameConnection {
  view: GameView | null;
  host: string | null;
  name: string;
  tournament: TournamentTableRef | null;
  you: string | null;
  connected: boolean;
  batches: EventBatch[];
  chat: ChatMessage[];
  act: (action: Action) => Promise<void>;
  sendChat: (msg: string, name?: string, to?: string) => Promise<void>;
  error: string | null;
  clearError: () => void;
  updateAvailable: boolean;
  presence: PresenceMessage;
  reaction: BigMoveMessage | null;
  reactionsEnabled: boolean;
  closedReason: string | null;
  fastForward: boolean;
  setFastForward: (on: boolean) => void;
}

const PACE = {
  conquestMs: 900,
  battleBaseMs: 450,
  battlePerRollMs: 120,
  battleMaxMs: 1400,
  continuedRollMs: 260,
  quietMs: 140,
  hurryAt: 4,
  minConquestMs: 160,
  flushAt: 400,
};

function hurriedWait(base: number, backlog: number, conquest: boolean): number {
  if (backlog < PACE.hurryAt) return base;
  const scaled = base * Math.max(0.12, PACE.hurryAt / backlog);
  return conquest ? Math.max(PACE.minConquestMs, scaled) : scaled;
}

function lastAttack(events: GameEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'battle') return `${e.attacker}:${e.from}>${e.to}`;
  }
  return null;
}

function paceFor(events: GameEvent[], previous: GameEvent[] | null): number {
  if (events.some((e) => e.type === 'conquered')) return PACE.conquestMs;
  const rolls = events.filter((e) => e.type === 'battle').length;
  if (rolls && previous && lastAttack(events) === lastAttack(previous)) return PACE.continuedRollMs;
  if (rolls) return Math.min(PACE.battleMaxMs, PACE.battleBaseMs + rolls * PACE.battlePerRollMs);
  return events.length ? PACE.quietMs : 0;
}

export function useGame(gameId: string | null, token: string | undefined, coachKey?: string): GameConnection {
  const [view, setView] = useState<GameView | null>(null);
  const [host, setHost] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [tournament, setTournament] = useState<TournamentTableRef | null>(null);
  const [reactionsEnabled, setReactionsEnabled] = useState(false);
  const [you, setYou] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [batches, setBatches] = useState<EventBatch[]>([]);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [presence, setPresence] = useState<PresenceMessage>({ spectators: 0, online: [] });
  const [reaction, setReaction] = useState<BigMoveMessage | null>(null);
  const reactionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [closedReason, setClosedReason] = useState<string | null>(null);
  const sockRef = useRef<GameSocket | null>(null);
  const seq = useRef(0);
  const playback = useRef<{ queue: StateMessage[]; timer: ReturnType<typeof setTimeout> | null; previous: GameEvent[] | null; fast: boolean; flush: (() => void) | null }>({
    queue: [],
    timer: null,
    previous: null,
    fast: false,
    flush: null,
  });
  const [fastForward, setFastForwardState] = useState(false);
  const setFastForward = useCallback((on: boolean) => {
    playback.current.fast = on;
    setFastForwardState(on);
    if (on) playback.current.flush?.();
  }, []);

  useEffect(() => {
    if (!gameId) return;
    playback.current.fast = false;
    setFastForwardState(false);
    setTournament(null);
    setReactionsEnabled(false);
    const apply = (m: StateMessage) => {
      setView(m.state);
      setHost(m.host);
      setName(m.name);
      if (m.tournament) setTournament(m.tournament);
      if (m.reqId !== undefined) setReactionsEnabled(m.reactions === true);
      setYou(m.you);
      if (m.events.length) setBatches((b) => [...b.slice(-200), { id: ++seq.current, version: m.version, events: m.events }]);
    };
    const pb = playback.current;
    pb.flush = () => {
      if (pb.timer) clearTimeout(pb.timer);
      pb.timer = null;
      const all = pb.queue.splice(0);
      for (const m of all) apply(m);
    };
    const pump = () => {
      pb.timer = null;
      if (pb.queue.length >= PACE.flushAt || (typeof document !== 'undefined' && document.hidden && pb.queue.length > PACE.hurryAt)) {
        const all = pb.queue.splice(0);
        for (const m of all) apply(m);
        return;
      }
      const next = pb.queue.shift();
      if (!next) return;
      apply(next);
      const wait = hurriedWait(paceFor(next.events, pb.previous), pb.queue.length, next.events.some((e) => e.type === 'conquered'));
      if (next.events.length) pb.previous = next.events;
      if (pb.queue.length) pb.timer = setTimeout(pump, wait);
      else if (wait) pb.timer = setTimeout(pump, wait);
    };
    const sock = new GameSocket(
      gameId,
      token,
      {
      onState: (m: StateMessage) => {
        if (m.commit && m.commit !== 'unknown' && __COMMIT__ !== 'unknown' && m.commit !== __COMMIT__) setUpdateAvailable(true);
        if (pb.fast && !m.you && pb.queue.length === 0 && !pb.timer) return apply(m);
        if (m.you || m.events.length === 0) {
          if (pb.queue.length === 0 && !pb.timer) return apply(m);
          if (m.you) {
            pb.queue.length = 0;
            if (pb.timer) clearTimeout(pb.timer);
            pb.timer = null;
            return apply(m);
          }
        }
        pb.queue.push(m);
        if (!pb.timer) pump();
      },
      onChat: (m) => setChat((c) => [...c.slice(-200), m]),
      onChatHistory: (ms) => setChat(ms),
      onPresence: setPresence,
      onBigMove: (m) => {
        setReaction(m);
        if (reactionTimer.current) clearTimeout(reactionTimer.current);
        reactionTimer.current = setTimeout(() => setReaction(null), REACTION_MS);
      },
      onClosed: setClosedReason,
      onStatus: setConnected,
    }, coachKey);
    sockRef.current = sock;
    return () => {
      sock.close();
      sockRef.current = null;
      if (pb.timer) clearTimeout(pb.timer);
      pb.timer = null;
      pb.queue.length = 0;
      pb.previous = null;
      pb.flush = null;
    };
  }, [gameId, token, coachKey]);

  const act = useCallback(async (action: Action) => {
    if (!sockRef.current) throw new Error('Not connected');
    try {
      await sockRef.current.act(action);
    } catch (e) {
      setError((e as Error).message);
      throw e;
    }
  }, []);

  const sendChat = useCallback(async (msg: string, name?: string, to?: string) => {
    await sockRef.current?.chat(msg, name, to);
  }, []);

  return { view, host, name, tournament, you, connected, batches, chat, act, sendChat, error, clearError: () => setError(null), updateAvailable, presence, closedReason, fastForward, setFastForward, reaction, reactionsEnabled };
}
