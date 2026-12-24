import type { GameOptions } from '@risk/engine';
import { RiskHttpError, type Identity, type RiskApi } from '@risk/mcp';

export interface SeatSpec {
  name: string;
  characterId?: string;
}

export const DEFAULT_SEATS = 'Shen=league/shen,Shaco=league/shaco,Tryndamere=league/tryndamere,Teemo=league/teemo,Leona=league/leona,Ahri=league/ahri';

export function parseSeats(text: string): SeatSpec[] {
  const seats = text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [name, characterId] = s.split('=').map((x) => x.trim());
      return characterId ? { name, characterId } : { name };
    });
  if (seats.length < 1) throw new Error('Need at least 1 seat');
  const names = new Set(seats.map((s) => s.name.toLowerCase()));
  if (names.size !== seats.length) throw new Error('Seat names must be unique');
  return seats;
}

export interface CreateSpec {
  gameName?: string;
  options?: Partial<GameOptions>;
  openSeats?: number;
  onLobbyReady?: (gameId: string, identities: Identity[]) => void;
}

export async function leaveSeats(api: RiskApi, identities: readonly Identity[]): Promise<void> {
  await Promise.all(identities.map((id) => api.leave(id.gameId, id.token).catch(() => undefined)));
}

export async function createGame(api: RiskApi, seats: SeatSpec[], spec: CreateSpec = {}): Promise<{ gameId: string; identities: Identity[] }> {
  const openSeats = Math.max(0, spec.openSeats ?? 0);
  const totalPlayers = Math.max(2, seats.length + openSeats);
  const options: Partial<GameOptions> = { maxPlayers: totalPlayers, ...spec.options };
  const identities: Identity[] = [];
  try {
    const host = await api.createGame(seats[0].name, spec.gameName, options);
    identities.push(toIdentity(host, seats[0].name));
    for (const seat of seats.slice(1)) identities.push(toIdentity(await api.joinGame(host.gameId, seat.name), seat.name));
    for (let i = 0; i < seats.length; i++) {
      if (!seats[i].characterId || !api.setCharacter) continue;
      try { await api.setCharacter(host.gameId, identities[i].token, seats[i].characterId!); }
      catch (e) { if (!(e instanceof RiskHttpError) || ![401, 403, 404].includes(e.status)) throw e; }
    }
    spec.onLobbyReady?.(host.gameId, identities);
    if (openSeats > 0) {
      for (;;) {
        const info = await api.getGame(host.gameId, host.token);
        if (info.state.phase !== 'lobby') break;
        const joined = info.state.players.filter((p) => !p.isNeutral).length;
        if (joined >= totalPlayers) {
          await api.start(host.gameId, host.token);
          break;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    } else {
      await api.start(host.gameId, host.token);
    }
    return { gameId: host.gameId, identities };
  } catch (e) {
    await leaveSeats(api, identities);
    throw e;
  }
}

export async function joinGame(
  api: RiskApi,
  gameId: string,
  seats: SeatSpec[],
  opts: { start?: boolean } = {},
): Promise<{ gameId: string; identities: Identity[]; started: boolean }> {
  const identities: Identity[] = [];
  for (const seat of seats) identities.push(toIdentity(await api.joinGame(gameId, seat.name), seat.name));
  let started = false;
  if (opts.start) {
    const info = await api.getGame(gameId, identities[0].token);
    const host = identities.find((i) => i.playerId === info.host);
    if (host) {
      await api.start(gameId, host.token);
      started = true;
    }
  }
  return { gameId: identities[0].gameId, identities, started };
}

function toIdentity(r: { gameId: string; playerId: string; token: string }, name: string): Identity {
  return { gameId: r.gameId, playerId: r.playerId, token: r.token, name };
}
