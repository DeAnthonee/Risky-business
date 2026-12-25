import type { PlayerId } from '@risk/engine';

export type PingType =
  | 'agree'
  | 'decline'
  | 'attack'
  | 'alliance'
  | 'good_neighbor'
  | 'camaraderie'
  | 'anger'
  | 'taunt';

export interface PingAction {
  type: PingType;
  target?: string | null;
  to?: string | null;
}

export interface ParsedPing {
  type: PingType;
  target?: string;
  from: string;
  isWhisper: boolean;
  raw: string;
}

export function isModelName(name: string): boolean {
  if (!name) return false;
  return /(@\d+|delove|sensei@|jacob-sensei|zerg)/i.test(name);
}

export function isZergName(name: string): boolean {
  if (!name) return false;
  return /zerg/i.test(name);
}

export function formatPing(ping: PingAction): string {
  switch (ping.type) {
    case 'agree':
      return ping.target ? `🤝 [agree: ${ping.target}]` : '🤝 [agree]';
    case 'decline':
      return ping.target ? `✋ [decline: ${ping.target}]` : '✋ [decline]';
    case 'attack':
      return ping.target ? `⚔️ [attack: ${ping.target}]` : '⚔️ [attack]';
    case 'alliance':
      return '🛡️ [alliance]';
    case 'good_neighbor':
      return '🏡 [good neighbor]';
    case 'camaraderie':
      return '👊 [camaraderie]';
    case 'anger':
      return '💢 [anger]';
    case 'taunt':
      return '😈 [taunt]';
    default:
      return '🤝 [agree]';
  }
}

export function parsePing(raw: string, from: string, isWhisper: boolean): ParsedPing | null {
  if (!raw || !from) return null;
  const text = raw.trim();

  const attackMatch = /\[(?:attack|target):\s*([^\]]+)\]/i.exec(text);
  if (attackMatch) {
    const target = attackMatch[1].trim();
    if (target) return { type: 'attack', target, from, isWhisper, raw: text };
  }

  const agreeMatch = /\[(?:agree|yes)(?::\s*([^\]]+))?\]/i.exec(text);
  if (agreeMatch) {
    const target = agreeMatch[1]?.trim();
    return { type: 'agree', target, from, isWhisper, raw: text };
  }

  const declineMatch = /\[(?:decline|no)(?::\s*([^\]]+))?\]/i.exec(text);
  if (declineMatch) {
    const target = declineMatch[1]?.trim();
    return { type: 'decline', target, from, isWhisper, raw: text };
  }

  if (/\[alliance\]/i.test(text)) {
    return { type: 'alliance', from, isWhisper, raw: text };
  }

  if (/\[(?:good[\s_-]*neighbor|neutral[\s_-]*border|border|truce|peace)\]/i.test(text)) {
    return { type: 'good_neighbor', from, isWhisper, raw: text };
  }

  if (/\[(camaraderie|fistbump|handshake)\]/i.test(text)) {
    return { type: 'camaraderie', from, isWhisper, raw: text };
  }

  if (/\[(anger|angry|furious)\]/i.test(text)) {
    return { type: 'anger', from, isWhisper, raw: text };
  }

  if (/\[(taunt|mock|laugh)\]/i.test(text)) {
    return { type: 'taunt', from, isWhisper, raw: text };
  }

  return null;
}
