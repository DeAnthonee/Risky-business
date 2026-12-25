import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { RuleError, redactEvents, type Action } from '@risk/engine';
import { parseDecisionNote, type ChangeMessage, type ChatMessage, type GameRoom, type Store } from './store.js';
import { TournamentFeeds } from './tournament-feed.js';
import { reactionsOn, seesWholeBoard, type BigMoveMessage } from './reactions.js';

const FEED_BACKLOG_BYTES = 1_000_000;

const spectatorFrames = new WeakMap<GameRoom, { change: ChangeMessage; json: string }>();
export function spectatorFrame(room: GameRoom, m: ChangeMessage, commit: string): string {
  const cached = spectatorFrames.get(room);
  if (cached && cached.change === m) return cached.json;
  const json = JSON.stringify({ type: 'state', state: room.spectatorView(), events: redactEvents(m.state, null, m.events), version: m.version, host: room.hostId, name: room.name, you: null, commit });
  spectatorFrames.set(room, { change: m, json });
  return json;
}

interface ClientMsg {
  type: 'subscribe' | 'action' | 'chat' | 'ping' | 'subscribe_tournament' | 'unsubscribe_tournament';
  reqId?: string;
  gameId?: string;
  tournamentId?: string;
  id?: string;
  token?: string;
  action?: Action;
  message?: string;
  name?: string;
  to?: string;
  note?: unknown;
  coachKey?: string;
}

let socketSeq = 0;

interface Presence {
  players: Map<string, number>;
  spectators: number;
}

export function attachWebSocket(server: Server, store: Store, commit: () => string = () => 'unknown') {
  const wss = new WebSocketServer({ server, path: '/ws' });
  const feeds = new TournamentFeeds(store);
  wss.on('close', () => feeds.close());
  const presence = new Map<string, Presence>();
  const presenceOf = (gameId: string): Presence => {
    let p = presence.get(gameId);
    if (!p) presence.set(gameId, (p = { players: new Map(), spectators: 0 }));
    return p;
  };
  const broadcastPresence = (room: GameRoom) => {
    const p = presenceOf(room.id);
    room.emit('presence', { spectators: p.spectators, online: [...p.players.keys()] });
  };
  const enter = (room: GameRoom, playerId: string | null) => {
    room.connections++;
    if (playerId) {
      room.touch();
      room.seatSocket(playerId, 1);
    }
    const p = presenceOf(room.id);
    if (playerId) p.players.set(playerId, (p.players.get(playerId) ?? 0) + 1);
    else p.spectators++;
    broadcastPresence(room);
  };
  const exit = (room: GameRoom, playerId: string | null) => {
    room.connections = Math.max(0, room.connections - 1);
    if (playerId) room.seatSocket(playerId, -1);
    const p = presenceOf(room.id);
    if (playerId) {
      const n = (p.players.get(playerId) ?? 1) - 1;
      if (n <= 0) p.players.delete(playerId);
      else p.players.set(playerId, n);
    } else p.spectators = Math.max(0, p.spectators - 1);
    broadcastPresence(room);
    if (p.spectators === 0 && p.players.size === 0) presence.delete(room.id);
  };

  wss.on('connection', (ws: WebSocket) => {
    let room: GameRoom | null = null;
    let playerId: string | null = null;
    let onChange: ((m: ChangeMessage) => void) | null = null;
    let onChat: ((m: ChatMessage) => void) | null = null;
    let onPresence: ((m: { spectators: number; online: string[] }) => void) | null = null;
    let onBigMove: ((m: BigMoveMessage) => void) | null = null;
    let onClosed: ((reason: string) => void) | null = null;
    let alive = true;
    const socketKey = `ws:${++socketSeq}`;

    const send = (obj: unknown) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
    };
    const sendRaw = (json: string) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(json);
    };

    let feedId: string | null = null;
    const feedSocket = {
      send: (json: string) => {
        if (ws.readyState !== WebSocket.OPEN) return true;
        if (ws.bufferedAmount >= FEED_BACKLOG_BYTES) return false;
        ws.send(json);
        return true;
      },
    };
    const leaveFeed = () => {
      if (feedId) feeds.unsubscribe(feedId, feedSocket);
      feedId = null;
    };

    const unsubscribe = () => {
      if (room && onChange) room.off('change', onChange);
      if (room && onChat) room.off('chat', onChat);
      if (room && onPresence) room.off('presence', onPresence);
      if (room && onBigMove) room.off('big_move', onBigMove);
      if (room && onClosed) room.off('closed', onClosed);
      if (room) exit(room, playerId);
      room = null;
      onChange = null;
      onChat = null;
      onPresence = null;
      onBigMove = null;
      onClosed = null;
    };

    ws.on('pong', () => (alive = true));

    ws.on('message', (raw) => {
      let msg: ClientMsg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return send({ type: 'error', error: 'Invalid JSON' });
      }
      try {
        switch (msg.type) {
          case 'ping':
            return send({ type: 'pong' });
          case 'subscribe_tournament': {
            leaveFeed();
            const tid = String(msg.tournamentId ?? msg.id ?? '').toUpperCase();
            const r = feeds.subscribe(tid, feedSocket, msg.token);
            if (!r.ok) return send({ type: 'ack', reqId: msg.reqId, ok: false, error: r.error });
            feedId = tid;
            send({ type: 'ack', reqId: msg.reqId, ok: true });
            for (const json of r.first) feedSocket.send(json);
            return;
          }
          case 'unsubscribe_tournament':
            leaveFeed();
            return send({ type: 'ack', reqId: msg.reqId, ok: true });
          case 'subscribe': {
            unsubscribe();
            const r = store.get(String(msg.gameId ?? ''));
            if (!r || r.closed) return send({ type: 'closed', reason: 'gone', reqId: msg.reqId });
            room = r;
            playerId = r.playerForToken(msg.token);
            const coachOf = playerId ? null : store.coachSeat(r, msg.coachKey);
            const viewer = playerId ?? coachOf;
            onChange = (m) =>
              viewer
                ? send({ type: 'state', state: r.view(viewer), events: redactEvents(m.state, viewer, m.events), version: m.version, host: r.hostId, name: r.name, you: playerId, commit: commit(), ...(coachOf ? { coaching: coachOf } : {}) })
                : sendRaw(spectatorFrame(r, m, commit()));
            onChat = (m) => {
              if (r.canReadChat(m, playerId)) send({ type: 'chat', message: m });
            };
            onPresence = (m) => send({ type: 'presence', ...m });
            r.on('change', onChange);
            r.on('chat', onChat);
            r.on('presence', onPresence);
            onBigMove = (m) => {
              if (reactionsOn() && seesWholeBoard(r.state, viewer)) send(m);
            };
            r.on('big_move', onBigMove);
            onClosed = (reason) => {
              send({ type: 'closed', reason });
              unsubscribe();
            };
            r.on('closed', onClosed);
            enter(r, playerId);
            const table = r.tournamentId ? store.tournaments.tableOf(r.tournamentId, r.id) : null;
            send({ type: 'state', state: viewer ? r.view(viewer) : r.spectatorView(), events: [], version: r.state.version, host: r.hostId, name: r.name, you: playerId, commit: commit(), reqId: msg.reqId, ...(table ? { tournament: table } : {}), ...(coachOf ? { coaching: coachOf } : {}), ...(reactionsOn() ? { reactions: true } : {}) });
            send({ type: 'chat_history', messages: r.chatFor(playerId).slice(-100) });
            return;
          }
          case 'action': {
            if (!room || !playerId) return send({ type: 'ack', reqId: msg.reqId, ok: false, error: 'Not subscribed as a player' });
            if (!msg.action || typeof msg.action.type !== 'string') return send({ type: 'ack', reqId: msg.reqId, ok: false, error: 'Missing action' });
            room.act(playerId, msg.action, parseDecisionNote(msg.note));
            return send({ type: 'ack', reqId: msg.reqId, ok: true });
          }
          case 'chat': {
            if (!room) return send({ type: 'ack', reqId: msg.reqId, ok: false, error: 'Not subscribed to a game' });
            const text = String(msg.message ?? '').trim();
            if (!text) return;
            if (!playerId) {
              room.addSpectatorChat(socketKey, msg.name, text, msg.to);
              return send({ type: 'ack', reqId: msg.reqId, ok: true });
            }
            const p = room.state.players.find((x) => x.id === playerId);
            room.addChat(playerId, p?.name ?? 'Unknown', text, msg.to);
            return send({ type: 'ack', reqId: msg.reqId, ok: true });
          }
          default:
            return send({ type: 'error', error: `Unknown message type ${(msg as { type: string }).type}` });
        }
      } catch (err) {
        if (err instanceof RuleError) return send({ type: 'ack', reqId: msg.reqId, ok: false, error: err.message });
        console.error(err);
        return send({ type: 'ack', reqId: msg.reqId, ok: false, error: 'Internal error' });
      }
    });

    ws.on('close', unsubscribe);
    ws.on('error', unsubscribe);
    ws.on('close', leaveFeed);
    ws.on('error', leaveFeed);

    const interval = setInterval(() => {
      if (!alive) {
        clearInterval(interval);
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, 30_000);
    ws.on('close', () => clearInterval(interval));
  });

  return wss;
}
