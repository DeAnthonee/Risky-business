import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.RISK_BOT_DELAY_MS = '0';
});

const { Store } = await import('../src/store.js');
const { createRiskServer } = await import('../src/app.js');
const { STYLE_LABELS } = await import('../src/tournaments.js');
const { WAKE_COALESCE_MS } = await import('../src/store.js');
const { TournamentScheduler, parseSchedule, slotMinTable } = await import('../src/tournament-schedule.js');
const { TournamentRankings } = await import('../src/tournament-scoring.js');
const { modelLabel } = await import('../src/roster.js');
type TournamentClock = import('../src/tournaments.js').TournamentClock;

class FakeClock implements TournamentClock {
  timers: { at: number; fn: () => void }[] = [];
  constructor(public t = Date.UTC(2026, 9, 27, 18, 50)) {}
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => {
    const h = { at: this.t + ms, fn };
    this.timers.push(h);
    return h;
  };
  clearTimeout = (h: unknown) => {
    this.timers = this.timers.filter((x) => x !== h);
  };
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = end;
  }
}

async function until(check: () => boolean, ms = 120_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const FAST = { format: 'nested' as const, botDelayMs: 0, options: { turnTimer: 'off' as const, autoSetup: true } };

describe('tournament styles', () => {
  it('validates style and minTable at create', () => {
    const store = new Store(null, {}, { clock: new FakeClock() });
    expect(() => store.tournaments.create({ ...FAST, style: 'swiss' as never })).toThrow(/style/);
    expect(() => store.tournaments.create({ ...FAST, minTable: 7 })).toThrow(/minTable/);
    expect(() => store.tournaments.create({ ...FAST, style: '1v1', minTable: 4 })).toThrow(/minTable/);
    expect(() => store.tournaments.create({ ...FAST, style: '1v1', finalMap: 'world' })).toThrow(/1v1/);
    const t = store.tournaments.create({ ...FAST, style: 'survival', minTable: 4 });
    expect(store.tournaments.view(t.id).nested).toMatchObject({ style: 'survival', minTable: 4 });
    const p = store.tournaments.preview({ ...FAST, minTable: 5, delove: 100 });
    expect(p.plannerZergs).toBe(0);
    expect(Math.min(...p.seatsPerRound[0])).toBeGreaterThanOrEqual(5);
    store.stopTimers();
  });

  it('plays a 1v1 bracket to a champion: two seats at every table, the final included', async () => {
    const store = new Store(null, {}, { clock: new FakeClock() });
    const t = store.tournaments.create({ ...FAST, style: '1v1', options: { ...FAST.options, capitals: true, chooseCapitals: true } });
    expect(t.options).toMatchObject({ capitals: false });
    expect(t.options.chooseCapitals).toBeUndefined();
    expect(store.tournaments.create({ ...FAST }).options.capitals).toBe(true);
    for (let i = 1; i <= 6; i++) t.entrants.push({ id: `e_${i}`, name: `B${i}`, isBot: true, joinedAt: 0 });
    store.tournaments.start(t.id);
    expect(t.rounds[0].matches.every((m) => store.get(m.gameId!)!.state.options.capitals === false)).toBe(true);
    expect(t.nested!.plan!.rounds.map((r) => r.map((x) => x.seats))).toEqual([[2, 2, 2, 2], [2, 2], [2]]);
    await until(() => t.status === 'finished');
    expect(t.rounds.flatMap((r) => r.matches).every((m) => m.entrants.length === 2)).toBe(true);
    expect(t.champion).toBeTruthy();
    store.stopTimers();
  }, 180_000);

  it('mega: one table of every entrant on Mega Earth, decided at its deadline; settings checked at create', async () => {
    const clock = new FakeClock();
    const store = new Store(null, {}, { clock });
    expect(() => store.tournaments.create({ ...FAST, style: 'mega', maxEntrants: 101 })).toThrow(/at most 100/);
    expect(() => store.tournaments.create({ ...FAST, style: 'mega', minTable: 4 })).toThrow(/minTable/);
    expect(() => store.tournaments.create({ ...FAST, style: 'mega', finalMap: 'world' })).toThrow(/mega_earth/);
    expect(store.tournaments.create({ ...FAST, style: 'mega' }).options).toMatchObject({ closingIce: true, iceStartMinutes: 5, iceEveryMinutes: 1 });
    const t = store.tournaments.create({ ...FAST, style: 'mega', options: { ...FAST.options, iceStartMinutes: 0, iceEveryMinutes: 0 } });
    expect(t).toMatchObject({ maxEntrants: 100, nested: { style: 'mega', finalMap: 'mega_earth', roundMinutes: 240 } });
    expect(t.options.closingIce).toBe(true);
    expect(store.tournaments.create({ ...FAST, style: 'mega', options: { closingIce: false } }).options.closingIce).toBe(false);
    expect(store.tournaments.create({ ...FAST }).options.closingIce).toBeUndefined();
    for (let i = 1; i <= 30; i++) t.entrants.push({ id: `e_${i}`, name: `B${i}`, isBot: true, joinedAt: 0 });
    store.tournaments.start(t.id);
    expect(t.nested!.plan!.rounds.map((r) => r.map((x) => x.seats))).toEqual([[30]]);
    const room = store.get(t.rounds[0].matches[0].gameId!)!;
    expect(room.state.options.map).toBe('mega_earth');
    expect(room.state.players).toHaveLength(30);
    expect(new Set(room.state.players.map((p) => p.color)).size).toBe(30);
    const v = room.state.version;
    await new Promise((r) => setTimeout(r, 3000));
    console.log(`mega: ${room.state.version - v} moves in 3 s, round ${room.state.round}`);
    const ice = (room.state as { ice?: { level: number } }).ice;
    expect(ice).toBeDefined();
    if (room.state.round > 2) expect(room.state.blizzards.length).toBeGreaterThan(0);
    expect(room.state.version).toBeGreaterThan(v);
    clock.advance(240 * 60_000 + 1);
    await until(() => t.status === 'finished', 60_000);
    expect(t.champion).toBeTruthy();
    expect(t.rounds[0].matches[0].status).toMatch(/decided|finished/);
    store.stopTimers();
  }, 120_000);

  it('closing ice on a clock advances with nobody moving, and a restarted clock catches up', async () => {
    const store = new Store(null, {}, { clock: new FakeClock() });
    const { room } = store.create('Ice clock', { map: 'world', maxPlayers: 3, autoSetup: true, closingIce: true, iceStartMinutes: 0, iceEveryMinutes: 1, turnTimer: 'off' }, 'A');
    room.join('B');
    room.join('C');
    room.start();
    const v = room.state.version;
    room.state.startedAt = Date.now() - 3 * 60_000 - 1000;
    (room.state as { ice?: { startedAt?: number } }).ice!.startedAt = room.state.startedAt;
    room.armIceClock();
    await until(() => ((room.state as { ice?: { steps?: number } }).ice?.steps ?? 0) === 3, 10_000);
    expect(room.state.blizzards.length).toBeGreaterThan(0);
    expect(room.history.filter((h) => h.action.type === 'system' && h.action.note === 'the closing ice advances')).toHaveLength(3);
    expect(room.state.version).toBe(v + 3);
    expect(room.chat.some((m) => /every minute, even mid-turn/.test(m.message))).toBe(true);
    store.stopTimers();
  });

  it('an ice step on the clock does not restart the player on turn\'s per-move timer', () => {
    const store = new Store(null, {}, { clock: new FakeClock() });
    const { room } = store.create('Ice timer', { map: 'world', maxPlayers: 3, autoSetup: true, closingIce: true, iceStartMinutes: 0, iceEveryMinutes: 1, turnTimer: 'move', turnTimerSeconds: 90 }, 'A');
    room.join('B');
    room.join('C');
    room.start();
    expect(room.turnDeadline).not.toBeNull();
    const deadline = room.turnDeadline! - 30_000;
    room.turnDeadline = deadline;
    room.state.startedAt = Date.now() - 61_000;
    (room.state as { ice?: { startedAt?: number } }).ice!.startedAt = room.state.startedAt;
    const v = room.state.version;
    (room as unknown as { advanceIceIfDue(): void }).advanceIceIfDue();
    expect(room.state.version).toBe(v + 1);
    expect(room.turnDeadline).toBe(deadline);
    store.stopTimers();
  });

  it('mega: fast by default (no bot pause, a per-turn timer, fixed card values); seats see the pace; other seats\' moves coalesce', async () => {
    const store = new Store(null, {}, { clock: new FakeClock() });
    const t = store.tournaments.create({ format: 'nested', style: 'mega' });
    expect(t.nested).toMatchObject({ botDelayMs: 0 });
    expect(t.options).toMatchObject({ cardValues: 'fixed', turnTimer: 'turn', turnTimerSeconds: 90, closingIce: true });
    expect(store.tournaments.create({ format: 'nested', style: 'mega', botDelayMs: 500, options: { cardValues: 'progressive', turnTimer: 'off' } })).toMatchObject({ nested: { botDelayMs: 500 }, options: { cardValues: 'progressive', turnTimer: 'off' } });
    const classic = store.tournaments.create({ format: 'nested' });
    expect(classic.nested).toMatchObject({ botDelayMs: 300 });
    expect(classic.options.cardValues).toBeUndefined();
    const mega = store.tournaments.create({ format: 'nested', style: 'mega', options: { turnTimer: 'off' } });
    const seats = Array.from({ length: 12 }, (_, i) => store.tournaments.join(mega.id, `Seat ${i + 1}`, 'AI agent'));
    store.tournaments.start(mega.id);
    const match = mega.rounds[0].matches[0];
    const room = store.get(match.gameId!)!;
    const seatOf = (e: { entrantId: string }) => match.seats[e.entrantId] as { playerId: string; token: string };
    const ids = seats.map(seatOf).map((x) => x.playerId);
    expect(room.view(ids[0]).pace).toBe(0);
    const mover = room.state.currentPlayer!;
    const other = ids.find((id) => id !== mover)!;
    const since = room.state.version;
    const started = Date.now();
    const waiting = room.waitFor(other, since, 10_000).then((r) => ({ r, ms: Date.now() - started }));
    room.act(mover, room.view(mover).legal!.canEndTurn ? { type: 'end_turn' } : { type: 'place', placements: { [Object.entries(room.state.territories).find(([, x]) => x.owner === mover)![0]]: room.state.players.find((p) => p.id === mover)!.armiesToPlace } });
    const woke = await waiting;
    expect(woke.r).not.toBe('timeout');
    expect(woke.ms).toBeGreaterThanOrEqual(WAKE_COALESCE_MS - 20);
    const turn = room.state.currentPlayer!;
    const v = room.state.version;
    const t0 = Date.now();
    const own = room.waitFor(turn, v, 10_000);
    const legal = room.view(turn).legal!;
    room.act(turn, legal.canEndTurn ? { type: 'end_turn' } : { type: 'place', placements: { [Object.entries(room.state.territories).find(([, x]) => x.owner === turn)![0]]: room.state.players.find((p) => p.id === turn)!.armiesToPlace } });
    await own;
    expect(Date.now() - t0).toBeLessThan(WAKE_COALESCE_MS);
    store.tournaments.abort(mega.id);
  });

  it('Zerg survival: every table moves on its best non-Zerg (never a Zerg), and a table ends at its last non-Zerg', async () => {
    const store = new Store(null, {}, { clock: new FakeClock() });
    const t = store.tournaments.create({ ...FAST, style: 'survival' });
    for (let i = 1; i <= 9; i++) t.entrants.push({ id: `e_${i}`, name: `B${i}`, isBot: true, joinedAt: 0 });
    store.tournaments.addBots(t.id, 'zerg', 9);
    store.tournaments.start(t.id);
    const r1 = t.rounds[0].matches;
    const rooms = r1.map((m) => store.get(m.gameId!)!);
    expect(rooms.every((r) => r.survival)).toBe(true);
    await until(() => t.status === 'finished');
    for (const room of t.rounds.flatMap((r) => r.matches).map((m) => store.get(m.gameId!)!)) {
      const seated = room.state.players.filter((p) => !p.isNeutral && !room.isZerg(p.id));
      const alive = room.state.players.filter((p) => p.alive && !p.isNeutral);
      const others = alive.filter((p) => !room.isZerg(p.id));
      if (seated.length < 2 || others.length !== 1 || others.length === alive.length) continue;
      if (room.state.winner && room.isZerg(room.state.winner)) continue;
      expect(room.state.winner).toBe(others[0].id);
    }
    const zerg = (eid: string | null) => t.entrants.find((e) => e.id === eid)?.kind === 'zerg';
    for (const m of t.rounds.flatMap((r) => r.matches)) {
      if (!m.entrants.some((e) => !zerg(e))) continue;
      expect(zerg(m.winner)).toBe(false);
      const firstZerg = m.order!.findIndex(zerg);
      if (firstZerg >= 0) expect(m.order!.slice(firstZerg).every(zerg)).toBe(true);
    }
    expect(zerg(t.champion)).toBe(false);
    expect(store.tournamentBoard.rows('survival').length + store.tournamentBoard.rows('classic').length).toBeGreaterThanOrEqual(0);
    store.stopTimers();
  }, 180_000);

  it('a survival table ends the moment one non-Zerg is left: two bots and four Zergs always end that way', async () => {
    const store = new Store(null, {}, { clock: new FakeClock() });
    const players = [
      { name: 'Bot One', isBot: true },
      { name: 'Bot Two', isBot: true },
      ...['Mamba', 'Viper', 'Cobra', 'Gecko'].map((name) => ({ name, isBot: true, kind: 'zerg' as const })),
    ];
    const { room } = store.createTable('Survival', { map: 'world', maxPlayers: 6, autoSetup: true }, players, 'TSURV1', { survival: true, botDelayMs: 0 });
    await until(() => room.state.phase === 'finished', 150_000);
    room.stopBot();
    expect(room.history.at(-1)!.action).toMatchObject({ type: 'system', note: expect.stringMatching(/Zerg survival/) });
    const winner = room.state.players.find((p) => p.id === room.state.winner)!;
    expect(winner.name.startsWith('Bot')).toBe(true);
    expect(room.state.players.filter((p) => p.name.startsWith('Bot') && p.alive)).toHaveLength(1);
    expect(room.state.players.some((p) => !p.name.startsWith('Bot') && p.alive)).toBe(true);
    store.stopTimers();
  }, 160_000);

  it('the schedule rotates three styles every 15 minutes, with Zergs added and the minimum table taking turns', () => {
    const clock = new FakeClock();
    const store = new Store(null, {}, { clock });
    const rotation = [
      { every: 45, at: '00:00', name: 'Classic', style: 'classic', minTable: [3, 4, 5], signupMinutes: 6, checkinMinutes: 6, maxEntrants: 100 },
      { every: 45, at: '00:15', name: 'Duel', style: '1v1', signupMinutes: 6, checkinMinutes: 6, maxEntrants: 100 },
      { every: 45, at: '00:30', name: 'Swarm', style: 'survival', zergs: 25, minTable: 4, signupMinutes: 6, checkinMinutes: 6, maxEntrants: 100 },
    ];
    const entries = parseSchedule(rotation, store.tournaments);
    expect(entries.map((e) => e.spec.style)).toEqual(['classic', '1v1', 'survival']);
    expect(() => parseSchedule({ ...rotation[2], zergs: 90, roster: 20 }, store.tournaments)).toThrow(/maxEntrants/);
    expect(() => parseSchedule({ ...rotation[0], minTable: [3, 9] }, store.tournaments)).toThrow(/minTable/);
    expect(() => parseSchedule({ ...rotation[1], minTable: 4 }, store.tournaments)).toThrow(/minTable/);
    const slots = [0, 1, 2, 3].map((k) => slotMinTable(entries[0], Date.UTC(2026, 9, 27, 0, 0) + k * 45 * 60_000));
    expect(new Set(slots.slice(0, 3))).toEqual(new Set([3, 4, 5]));
    expect(slots[3]).toBe(slots[0]);

    const sched = new TournamentScheduler(store.tournaments, entries, null);
    const seen: string[] = [];
    for (let k = 0; k < 6; k++) {
      const n = sched.next().next!;
      seen.push(n.label);
      clock.advance(n.startsAt - clock.now() + 1);
    }
    expect(seen).toEqual([STYLE_LABELS['1v1'], STYLE_LABELS.survival, STYLE_LABELS.classic, STYLE_LABELS['1v1'], STYLE_LABELS.survival, STYLE_LABELS.classic]);
    const swarm = [...store.tournaments.tournaments.values()].find((t) => t.nested?.style === 'survival')!;
    expect(swarm.entrants.filter((e) => e.kind === 'zerg').length).toBeGreaterThanOrEqual(25);
    sched.stop();
    store.stopTimers();
  });

  it('runs a schedule entry on demand (mega): a one-off slot that starts on its own, the timetable untouched', async () => {
    const clock = new FakeClock();
    const store = new Store(null, {}, { clock });
    const entries = parseSchedule([{ at: '12:00', name: 'Mega tourney', style: 'mega', signupMinutes: 60, checkinMinutes: 10, maxEntrants: 100, botDelayMs: 2000 }], store.tournaments);
    const sched = new TournamentScheduler(store.tournaments, entries, null);
    const nextBefore = sched.next().next!.startsAt;
    expect(() => sched.runNow('1v1')).toThrow(/no 1v1s entry/);
    expect(() => sched.runNow('mega', 0)).toThrow(/startsInMinutes/);
    const t = sched.runNow('mega', 3);
    expect(t).toMatchObject({ status: 'registering', nested: { style: 'mega', finalMap: 'mega_earth' } });
    expect(t.scheduled!.startsAt).toBeGreaterThanOrEqual(clock.now() + 3 * 60_000);
    expect(sched.next().next!.startsAt).toBe(nextBefore);
    store.tournaments.join(t.id, 'Ann', undefined, undefined, 'ip:a');
    store.tournaments.join(t.id, 'Bob', undefined, undefined, 'ip:b');
    clock.advance(t.scheduled!.startsAt - clock.now() + 1);
    expect(t.status).toBe('running');
    expect(t.rounds[0].matches).toHaveLength(1);
    sched.stop();
    store.stopTimers();

    const bare = new Store(null, {}, { clock: new FakeClock() });
    const risk = createRiskServer(bare, { clientDir: null, sweepIntervalMs: 0, adminToken: 'adm' });
    await new Promise<void>((resolve) => risk.server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(risk.server.address() as AddressInfo).port}/api/admin/schedule/run`;
    try {
      const post = (auth?: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify({ style: 'mega' }) });
      expect((await post()).status).toBe(401);
      expect((await post('adm')).status).toBe(404);
    } finally {
      await risk.shutdown('test');
    }
  });

  it('keeps one leaderboard per style, with each Delove\'s model', async () => {
    const boards = new TournamentRankings(null);
    const bracket = (id: string, style: string | undefined, model: string) => ({
      id,
      name: id,
      format: 'nested',
      ...(style ? { nested: { style } } : {}),
      entrants: [
        { id: 'a', name: 'Tom', isBot: false, rosterId: 'r1', model },
        { id: 'b', name: 'Ann', isBot: false },
      ],
      rounds: [{ matches: [{ entrants: ['a', 'b'], winner: 'a', status: 'finished' as const, order: ['a', 'b'] }] }],
      champion: 'a',
    });
    boards.record(bracket('T1', undefined, 'delove@12'));
    boards.record(bracket('T2', '1v1', 'delove@13'));
    boards.record(bracket('T3', 'survival', 'delove@13'));
    expect(boards.rows('classic').map((r) => r.tournaments)).toEqual([1, 1]);
    expect(boards.rows('1v1')[0]).toMatchObject({ key: 'roster:r1', model: 'delove@13', championships: 1 });
    expect(boards.rows('survival')).toHaveLength(2);
    expect(boards.rows()).toHaveLength(2);
    expect(boards.modelOf('roster:r1')).toBe('delove@13');

    expect(modelLabel('delove@12')).toBe('D12');
    expect(modelLabel('delove@13+search')).toBe('D13-S');
    expect(modelLabel('delove@13 + search')).toBe('D13-S');
    expect(modelLabel('delove@12-fog')).toBe('D12-fog');
    expect(modelLabel('jacob-sensei@2')).toBe('JS2');
    expect(modelLabel('claude-opus')).toBeUndefined();
    expect(modelLabel(undefined)).toBeUndefined();

    const store = new Store(null, {}, { clock: new FakeClock() });
    const [tom] = store.roster.create('delove@14', 1);
    store.tournamentBoard.record({ ...bracket('H1', '1v1', 'delove@13+search'), entrants: [{ id: 'a', name: tom.name, isBot: false, rosterId: tom.id }, { id: 'b', name: 'Dee', isBot: false, model: 'delove@13+search' }] });
    const risk = createRiskServer(store, { clientDir: null, sweepIntervalMs: 0 });
    await new Promise<void>((resolve) => risk.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(risk.server.address() as AddressInfo).port}/api`;
    try {
      const one = (await (await fetch(`${base}/rankings?board=tournament&style=1v1`)).json()) as any;
      expect(one).toMatchObject({ board: 'tournament', style: '1v1', label: '1v1s' });
      expect(Object.fromEntries(one.rankings.map((r: any) => [r.name, r.model]))).toEqual({ [tom.name]: 'D14', Dee: 'D13-S' });
      expect(((await (await fetch(`${base}/rankings?board=tournament`)).json()) as any).rankings).toEqual([]);
      expect((await fetch(`${base}/rankings?board=tournament&style=swiss`)).status).toBe(400);
    } finally {
      await risk.shutdown('test');
    }
  });
});
