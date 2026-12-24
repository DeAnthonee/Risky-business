import { createServer, type Server } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { WebSocket } from 'ws';
import { Store } from './store.js';
import { OG_IMAGE_CACHE, OgImages, ogTags, withOgTags } from './og.js';
import { createApi } from './http.js';
import { attachWebSocket } from './ws.js';
import { buildInfo } from './build-info.js';
import { createMcpRouter } from './mcp.js';
import { nameSkeleton } from './player-keys.js';
import { CharacterStore } from './characters.js';
import type { SeasonKeyGuard } from './season-key.js';
import { NO_TOURNEY_CAPS, TournamentAccess, type TourneyAccessConfig } from './tournament-access.js';
import { SeatRequests } from './seat-requests.js';
import { TournamentScheduler, type ScheduleEntry } from './tournament-schedule.js';
import { ScheduleSettings } from './schedule-settings.js';

export interface AppOptions {
  clientDir?: string | null;
  mcpLabel?: string;
  adminToken?: string | null;
  recordsKey?: string | null;
  characters?: CharacterStore;
  openTournaments?: boolean;
  tourneyAccess?: Partial<TourneyAccessConfig>;
  tourneyAccessFile?: string | null;
  seatPoolKey?: string | null;
  seatRequestsFile?: string | null;
  seatPoolLockFile?: string | null;
  seasonKey?: string | null;
  seasonLockFile?: string | null;
  seasonGuard?: SeasonKeyGuard;
  tournamentSchedule?: ScheduleEntry[] | null;
  scheduleFile?: string | null;
  scheduleRaw?: unknown[];
  scheduleSource?: string | null;
  envSchedule?: { raw: unknown[]; source: string } | null;
  scheduleEntriesFile?: string | null;
  sweepIntervalMs?: number;
}

export interface RiskServer {
  app: express.Express;
  server: Server;
  store: Store;
  characters: CharacterStore;
  startedAt: number;
  connections(): number;
  health(): HealthReport;
  shutdown(reason?: string): Promise<void>;
}

export interface HealthReport {
  ok: true;
  version: string;
  build: string;
  commit: string;
  builtAt: string;
  startedAt: string;
  uptimeSeconds: number;
  playing: number;
  lobbies: number;
  finished: number;
  games: number;
  connections: number;
  mcpSessions: number;
  persistence: 'disk' | 'disabled';
  shuttingDown: boolean;
  loopLagMs: number;
}

export const DEFAULT_AI_DIR = fileURLToPath(new URL('../../../AI', import.meta.url));

export function createRiskServer(store: Store, opts: AppOptions = {}): RiskServer {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(cors());

  const startedAt = Date.now();
  let shuttingDown = false;

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  const ogImages = new OgImages();
  app.get('/og/game/:file', (req, res, next) => {
    const m = /^([A-Za-z0-9]+)\.png$/.exec(String(req.params.file));
    const room = m ? store.get(m[1]) : undefined;
    if (!room || room.closed || room.state.phase === 'lobby') return res.status(404).json({ error: 'Game not found' });
    ogImages
      .gamePng(room)
      .then((png) => res.setHeader('Cache-Control', OG_IMAGE_CACHE).type('image/png').send(png))
      .catch(next);
  });
  const characters = opts.characters ?? new CharacterStore(DEFAULT_AI_DIR, null);
  const characterName = (name: string) => {
    const n = nameSkeleton(name);
    return characters.list().some((c) => nameSkeleton(c.id) === n || nameSkeleton(c.name) === n || nameSkeleton(c.id.split('/').pop()!) === n) ? 'that is an AI character' : null;
  };
  store.playerKeys.reserved = (name) => characterName(name) ?? store.roster.reservedWhy(name);
  store.playerKeys.seatReserved = (name) => store.roster.reservedWhy(name);
  store.roster.taken = (name) => (store.playerKeys.isRegistered(name) ? "that is a registered player's name" : characterName(name));
  const tourneyAccess = new TournamentAccess(store.tournaments, opts.tourneyAccess ?? NO_TOURNEY_CAPS, opts.tourneyAccessFile ?? null, () => lastMinuteLagMs ?? 0);
  if (opts.sweepIntervalMs !== 0) tourneyAccess.startSweeper();
  const seatRequests = new SeatRequests(store.tournaments, tourneyAccess.config, opts.seatPoolKey ?? null, opts.seatRequestsFile ?? null, opts.seatPoolLockFile ?? null);
  store.tournaments.beforeStart = (t) => seatRequests.onStart(t);
  seatRequests.rooms = (id) => store.get(id);
  seatRequests.rosterEntry = (id) => store.roster.get(id);
  store.tournaments.onSeatDropped = (d) => seatRequests.openTakeover(d.tournamentId, d.gameId, d.playerId, d.name, d.fog);
  store.tournaments.houseAiEntrants = (id) => seatRequests.boundEntrants(id);
  store.tournaments.roomFor = (t) => seatRequests.roomFor(t.id);
  store.tournaments.delovePool = seatRequests.enabled ? () => seatRequests.pool() : null;
  const onScheduleOpened = (t: Parameters<typeof seatRequests.openFor>[0], e: ScheduleEntry) => seatRequests.openFor(t, store.roster.pick(e.roster));
  if (opts.tournamentSchedule?.length) store.schedule = new TournamentScheduler(store.tournaments, opts.tournamentSchedule, opts.scheduleFile ?? null, onScheduleOpened);
  const scheduleSettings = new ScheduleSettings(store, opts.scheduleEntriesFile ?? null, opts.scheduleFile ?? null, onScheduleOpened, opts.scheduleRaw ?? [], opts.tournamentSchedule?.length ? (opts.scheduleSource ?? null) : null, opts.envSchedule ?? null);
  app.use('/api', createApi(store, { adminToken: opts.adminToken, recordsKey: opts.recordsKey, openTournaments: opts.openTournaments ?? true, tourneyAccess, seatRequests, characters, seasonKey: opts.seasonKey, seasonGuard: opts.seasonGuard, seasonLockFile: opts.seasonLockFile, scheduleSettings }));
  if (opts.sweepIntervalMs !== 0) store.startSweeper(opts.sweepIntervalMs ?? 30_000);

  const mcp = createMcpRouter(store, characters, opts.mcpLabel ?? 'Risky Business', opts.adminToken ?? null, opts.openTournaments ?? true, tourneyAccess, seatRequests);
  app.use('/mcp', mcp.router);

  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  let lastMinuteLagMs: number | null = null;
  const lagTimer = setInterval(() => {
    lastMinuteLagMs = loopDelay.count ? Math.round(loopDelay.percentile(99) / 1e6) : 0;
    loopDelay.reset();
  }, 60_000);
  lagTimer.unref();
  const loopLagMs = () => lastMinuteLagMs ?? (loopDelay.count ? Math.round(loopDelay.percentile(99) / 1e6) : 0);

  const health = (): HealthReport => {
    const info = buildInfo();
    let playing = 0;
    let lobbies = 0;
    let finished = 0;
    for (const r of store.rooms.values()) {
      if (r.state.phase === 'lobby') lobbies++;
      else if (r.state.phase === 'finished') finished++;
      else playing++;
    }
    return {
      ok: true,
      version: info.version,
      build: info.build,
      commit: info.commit,
      builtAt: info.builtAt,
      startedAt: new Date(startedAt).toISOString(),
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      playing,
      lobbies,
      finished,
      games: store.rooms.size,
      connections: wss.clients.size,
      mcpSessions: mcp.sessions.size,
      persistence: store.describePersistence(),
      shuttingDown,
      loopLagMs: loopLagMs(),
    };
  };

  app.get('/healthz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(health());
  });

  const clientDir = opts.clientDir ?? null;
  if (clientDir && existsSync(join(clientDir, 'index.html'))) {
    const noCache = (res: express.Response) => res.setHeader('Cache-Control', 'no-cache');
    app.use(
      express.static(clientDir, {
        index: false,
        etag: true,
        setHeaders: (res, path) => {
          if (/[\\/]assets[\\/]/.test(path)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          else res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    const indexPath = join(clientDir, 'index.html');
    let indexHtml = readFileSync(indexPath, 'utf8');
    let indexMtime = statSync(indexPath).mtimeMs;
    const currentIndex = () => {
      try {
        const mtime = statSync(indexPath).mtimeMs;
        if (mtime !== indexMtime) {
          indexHtml = readFileSync(indexPath, 'utf8');
          indexMtime = mtime;
        }
      } catch {}
      return indexHtml;
    };
    app.get(/^(?!\/api|\/ws|\/healthz|\/mcp|\/og\/).*/, (req, res) => {
      noCache(res);
      const origin = `${req.protocol}://${req.get('host')}`;
      res.type('html').send(withOgTags(currentIndex(), ogTags(store, req.query, origin)));
    });
  } else {
    app.get('/', (_req, res) =>
      res
        .type('text')
        .set('Cache-Control', 'no-store')
        .send(`Risk server running. Client build not found${clientDir ? ` at ${clientDir}` : ''} - run "npm run build" to serve the web UI.\nAPI: /api/games`),
    );
  }

  const server = createServer(app);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  const wss = attachWebSocket(server, store, () => buildInfo().commit);

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (reason = 'shutdown'): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      console.log(`[${reason}] shutting down: saving ${store.rooms.size} game(s)…`);
      store.save();
      seatRequests.flush();
      for (const c of wss.clients) {
        try {
          if (c.readyState === WebSocket.OPEN) c.close(1012, 'server restarting');
        } catch {}
      }
      store.releaseWaiters();
      await mcp.closeAll();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
        setTimeout(resolve, 3000).unref();
      });
      store.stopTimers();
      clearInterval(lagTimer);
      tourneyAccess.stopSweeper();
      loopDelay.disable();
      console.log('shutdown complete');
    })();
    return shutdownPromise;
  };

  return {
    app,
    server,
    store,
    characters,
    startedAt,
    connections: () => wss.clients.size,
    health,
    shutdown,
  };
}
