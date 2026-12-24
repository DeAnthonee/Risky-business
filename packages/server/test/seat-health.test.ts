import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store.js';
import { createRiskServer } from '../src/app.js';
import { LocalRiskApi } from '../src/local-api.js';
import { DEFAULT_DISCONNECT, disconnectConfigFromEnv, disconnectIdleMs } from '../src/seat-health.js';

function table(names: string[]) {
  const store = new Store(null);
  const t = store.tournaments.create({ name: 'Drop Cup', groupSize: names.length, maxEntrants: names.length, fillBots: false, options: { map: 'classic', autoSetup: true, turnTimer: 'move', turnTimerSeconds: 30 } });
  const ids = names.map((n) => store.tournaments.join(t.id, n).entrantId);
  store.tournaments.start(t.id);
  const m = t.rounds[0].matches[0];
  const room = store.get(m.gameId!)!;
  room.stopBot();
  const seat = (name: string) => m.seats[ids[names.indexOf(name)]];
  const entrant = (name: string) => t.entrants.find((e) => e.id === ids[names.indexOf(name)])!;
  return { store, t, m, room, seat, entrant };
}

function timeOut(ctx: ReturnType<typeof table>, name: string) {
  const pid = ctx.seat(name).playerId;
  const others = Object.values(ctx.m.seats).filter((s) => s.playerId !== pid);
  for (let i = 0; i < 50 && ctx.room.state.currentPlayer !== pid; i++) {
    for (const s of others) ctx.room.playerForToken(s.token);
    ctx.room.expireTurn();
  }
  expect(ctx.room.state.currentPlayer).toBe(pid);
  ctx.room.expireTurn();
}

afterEach(() => vi.useRealTimers());

describe('disconnect thresholds', () => {
  it('a seat is disconnected after 1 timeout and max(1 x the move timer, 90 s) of silence; env-tunable', () => {
    expect(DEFAULT_DISCONNECT).toEqual({ timeouts: 1, timerFactor: 1, idleFloorMs: 90_000 });
    expect(disconnectIdleMs(30)).toBe(90_000);
    expect(disconnectIdleMs(120)).toBe(120_000);
    expect(disconnectConfigFromEnv({ RISK_DISCONNECT_TIMEOUTS: '3', RISK_DISCONNECT_IDLE_S: '60' })).toMatchObject({ timeouts: 3, idleFloorMs: 60_000 });
  });
});

describe('dropping a disconnected seat at a tournament table', () => {
  it('a slow model that sends anything inside the 90 s is never dropped, however many timeouts', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const ctx = table(['Ann', 'Bob']);
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(Date.now() + 85_000);
      ctx.room.playerForToken(ctx.seat('Ann').token);
      vi.setSystemTime(Date.now() + 80_000);
      timeOut(ctx, 'Ann');
    }
    expect(ctx.entrant('Ann').dropped).toBeUndefined();
    expect(ctx.room.state.players.find((p) => p.id === ctx.seat('Ann').playerId)).toMatchObject({ name: 'Ann', isBot: false });
    ctx.store.stopTimers();
  });

  it('a silent seat is dropped after one timeout: a Zerg plays it as "<name>-Zerg"', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const ctx = table(['Ann', 'Bob']);
    const risk = createRiskServer(ctx.store, { clientDir: null, sweepIntervalMs: 0 });
    await new Promise<void>((resolve) => risk.server.listen(0, '127.0.0.1', resolve));
    try {
      ctx.room.playerForToken(ctx.seat('Ann').token);
      vi.setSystemTime(Date.now() + 89_000);
      timeOut(ctx, 'Ann');
      expect(ctx.entrant('Ann').dropped).toBeUndefined();
      vi.setSystemTime(Date.now() + 2_000);
      timeOut(ctx, 'Ann');
      const seat = ctx.room.state.players.find((p) => p.id === ctx.seat('Ann').playerId)!;
      expect(seat).toMatchObject({ name: 'Ann-Zerg', isBot: true });
      expect(ctx.entrant('Ann').dropped).toMatchObject({ reason: 'disconnected', standIn: 'Ann-Zerg' });
      expect(ctx.room.isZerg(seat.id)).toBe(true);
      expect(ctx.room.agents[seat.id]).toBe('zerg');
      expect(ctx.room.history.some((h) => h.action.type === 'system' && /dropped \(disconnected\)/.test((h.action as { note: string }).note))).toBe(true);
      const base = `http://127.0.0.1:${(risk.server.address() as AddressInfo).port}`;
      const res = await fetch(`${base}/api/games/${ctx.room.id}/actions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.seat('Ann').token}` }, body: JSON.stringify({ action: { type: 'end_turn' } }) });
      expect(res.status).toBe(410);
      expect(((await res.json()) as { error: string }).error).toMatch(/dropped from this table \(disconnected\)/);
      const mcp = new LocalRiskApi(ctx.store, risk.characters);
      await expect(mcp.act(ctx.room.id, ctx.seat('Ann').token, { type: 'end_turn' })).rejects.toMatchObject({ status: 410 });
      expect(ctx.store.tournaments.view(ctx.t.id).entrants.find((e) => e.name === 'Ann')).toMatchObject({ status: 'dropped', dropped: { reason: 'disconnected', standIn: 'Ann-Zerg' } });
      ctx.room.stopBot();
      for (let i = 0; i < 300 && ctx.room.state.currentPlayer !== seat.id; i++) {
        ctx.room.playerForToken(ctx.seat('Bob').token);
        ctx.room.expireTurn();
      }
      const v = ctx.room.state.version;
      expect(ctx.room.stepBot()).toBe(true);
      expect(ctx.room.state.version).toBeGreaterThan(v);
    } finally {
      await risk.shutdown('test');
    }
  });

  it('the Zerg stand-in never ends the table early: the Zerg-only end needs every seat left to be a Zerg', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const store = new Store(null);
    const t = store.tournaments.create({ name: 'Swarm Cup', groupSize: 3, maxEntrants: 3, fillBots: false, options: { map: 'classic', autoSetup: true, turnTimer: 'move', turnTimerSeconds: 30 } });
    const ann = store.tournaments.join(t.id, 'Annabelle Featherstonehaugh').entrantId;
    const bob = store.tournaments.join(t.id, 'Bob').entrantId;
    const [zerg] = store.tournaments.addBots(t.id, 'zerg', 1);
    store.tournaments.start(t.id);
    const m = t.rounds[0].matches[0];
    const room = store.get(m.gameId!)!;
    room.stopBot();
    const ctx = { store, t, m, room, seat: (n: string) => m.seats[n === 'Ann' ? ann : n === 'Bob' ? bob : zerg.entrantId], entrant: (n: string) => t.entrants.find((e) => e.id === (n === 'Ann' ? ann : bob))! } as unknown as ReturnType<typeof table>;
    vi.setSystemTime(Date.now() + 10 * 60_000);
    timeOut(ctx, 'Ann');
    const standIn = room.state.players.find((p) => p.id === m.seats[ann].playerId)!;
    expect(standIn.name).toBe('Annabelle Featherst-Zerg');
    expect(standIn.name.length).toBeLessThanOrEqual(24);
    expect(room.isZerg(standIn.id) && room.isZerg(m.seats[zerg.entrantId].playerId)).toBe(true);
    expect(room.state.phase).not.toBe('finished');
    room.act(m.seats[bob].playerId, { type: 'surrender' });
    expect(room.state.phase).toBe('finished');
    expect(m.winner === null || m.winner !== ann).toBe(true);
    store.stopTimers();
  });

  it('never at a table outside a tournament, and never for bots', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const store = new Store(null);
    const { room, playerId: a } = store.create('Plain', { map: 'classic', maxPlayers: 2, autoSetup: true, turnTimer: 'move', turnTimerSeconds: 30 }, 'Ann');
    room.join('Bob');
    room.start();
    room.stopBot();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    for (let i = 0; i < 6; i++) room.expireTurn();
    expect(room.state.players.find((p) => p.id === a)).toMatchObject({ name: 'Ann', isBot: false });
    store.stopTimers();
  });

  it('a stand-in can win the table but never moves on: the best other seat by standing does, as decided', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const ctx = table(['Ann', 'Bob', 'Cat']);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    timeOut(ctx, 'Ann');
    expect(ctx.entrant('Ann').dropped).toBeDefined();
    for (const name of ['Bob', 'Cat']) ctx.room.act(ctx.seat(name).playerId, { type: 'surrender' });
    expect(ctx.room.state.winner).toBe(ctx.seat('Ann').playerId);
    expect(ctx.m.status).toBe('decided');
    expect(ctx.m.winner).toBe(ctx.entrant('Cat').id);
    expect(ctx.m.standing!.order[0]).toBe(ctx.entrant('Ann').id);
    expect(ctx.t.champion).toBe(ctx.entrant('Cat').id);
    ctx.store.stopTimers();
  });
});

describe('the Delove seat pool takes a dropped seat over (step B)', () => {
  async function withPool() {
    vi.useFakeTimers({ toFake: ['Date'] });
    const ctx = table(['Ann', 'Bob']);
    const risk = createRiskServer(ctx.store, { clientDir: null, sweepIntervalMs: 0, seatPoolKey: 'test-pool-key' });
    await new Promise<void>((resolve) => risk.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(risk.server.address() as AddressInfo).port}/api`;
    const call = async (method: string, path: string, body?: unknown, token?: string) => {
      const headers: Record<string, string> = { 'content-type': 'application/json', 'x-seat-pool-key': 'test-pool-key' };
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: res.status, body: (await res.json()) as any };
    };
    vi.setSystemTime(Date.now() + 10 * 60_000);
    timeOut(ctx, 'Ann');
    const seat = () => ctx.room.state.players.find((p) => p.id === ctx.seat('Ann').playerId)!;
    expect(seat()).toMatchObject({ name: 'Ann-Zerg', isBot: true });
    return { ctx, risk, call, seat };
  }

  it('opens a takeover request (only for a pool that asks for takeovers); a claim hands it the seat as "<name>-Delove" with a token', async () => {
    const { ctx, risk, call, seat } = await withPool();
    try {
      expect((await call('GET', '/seat-requests?kind=delove')).body.requests).toEqual([]);
      const reqs = (await call('GET', '/seat-requests?kind=delove&modes=takeover')).body.requests;
      expect(reqs).toEqual([expect.objectContaining({ mode: 'takeover', n: 1, takeover: { gameId: ctx.room.id, playerId: seat().id, name: 'Ann' } })]);
      const claim = await call('POST', `/seat-requests/${reqs[0].id}/claim`, {});
      expect(claim.status).toBe(200);
      expect(claim.body).toMatchObject({ mode: 'takeover', gameId: ctx.room.id, playerId: seat().id, n: 1, token: expect.any(String) });
      expect(seat()).toMatchObject({ name: 'Ann-Delove', isBot: false });
      expect(ctx.room.isZerg(seat().id)).toBe(false);
      expect(ctx.room.agents[seat().id]).toBe('delove');
      const game = await call('GET', `/games/${ctx.room.id}`, undefined, claim.body.token);
      expect(game.body.playerId).toBe(seat().id);
      expect((await call('POST', `/seat-requests/${reqs[0].id}/claim`, {})).status).toBe(409);
      expect((await call('POST', `/games/${ctx.room.id}/actions`, { action: { type: 'end_turn' } }, ctx.seat('Ann').token)).status).toBe(410);
      expect(ctx.entrant('Ann').dropped).toBeDefined();
    } finally {
      await risk.shutdown('test');
    }
  });

  it('a failed takeover goes back to the Zerg stand-in, with no second request', async () => {
    const { ctx, risk, call, seat } = await withPool();
    try {
      const req = (await call('GET', '/seat-requests?modes=takeover')).body.requests[0];
      const claim = await call('POST', `/seat-requests/${req.id}/claim`, {});
      expect((await call('POST', `/seat-requests/${req.id}/failed`, { joined: 0, reason: 'no model loaded' })).body.request).toMatchObject({ status: 'failed' });
      expect(seat()).toMatchObject({ name: 'Ann-Zerg', isBot: true });
      expect(ctx.room.isZerg(seat().id)).toBe(true);
      expect((await call('POST', `/games/${ctx.room.id}/actions`, { action: { type: 'end_turn' } }, claim.body.token)).status).toBe(410);
      expect((await call('GET', '/seat-requests?modes=takeover')).body.requests).toEqual([]);
    } finally {
      await risk.shutdown('test');
    }
  });

  it('a Delove stand-in that goes silent is dropped like anyone: back to the Zerg stand-in, no second request', async () => {
    const { ctx, risk, call, seat } = await withPool();
    try {
      const req = (await call('GET', '/seat-requests?modes=takeover')).body.requests[0];
      await call('POST', `/seat-requests/${req.id}/claim`, {});
      expect(seat()).toMatchObject({ name: 'Ann-Delove', isBot: false });
      vi.setSystemTime(Date.now() + 10 * 60_000);
      timeOut(ctx, 'Ann');
      expect(seat()).toMatchObject({ name: 'Ann-Zerg', isBot: true });
      expect((await call('GET', '/seat-requests?modes=takeover')).body.requests).toEqual([]);
    } finally {
      await risk.shutdown('test');
    }
  });
});
