export interface DisconnectConfig {
  timeouts: number;
  timerFactor: number;
  idleFloorMs: number;
}

export const DEFAULT_DISCONNECT: DisconnectConfig = { timeouts: 1, timerFactor: 1, idleFloorMs: 90_000 };

export function disconnectConfigFromEnv(env: NodeJS.ProcessEnv): DisconnectConfig {
  const int = (name: string, fallback: number) => {
    const v = Number(env[name] ?? '');
    return env[name] !== undefined && env[name] !== '' && Number.isInteger(v) && v >= 0 ? v : fallback;
  };
  return { ...DEFAULT_DISCONNECT, timeouts: int('RISK_DISCONNECT_TIMEOUTS', DEFAULT_DISCONNECT.timeouts), idleFloorMs: int('RISK_DISCONNECT_IDLE_S', DEFAULT_DISCONNECT.idleFloorMs / 1000) * 1000 };
}

export function disconnectIdleMs(timerSeconds: number, c: DisconnectConfig = DEFAULT_DISCONNECT): number {
  return Math.max(c.timerFactor * timerSeconds * 1000, c.idleFloorMs);
}

export function droppedMessage(reason: string): string {
  return `You were dropped from this table (${reason}): a stand-in plays your seat now, and you are out of the tournament`;
}

export const DISCONNECT_FROM_ENV: DisconnectConfig = disconnectConfigFromEnv(process.env);
