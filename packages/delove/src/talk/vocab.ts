import type { PlayerId } from '@risk/engine';

export const MESSAGE_KINDS = ['claim_zerg', 'ask', 'vouch', 'accuse', 'target', 'thanks', 'warn', 'deny'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const TARGETED: ReadonlySet<MessageKind> = new Set(['ask', 'vouch', 'accuse', 'target', 'thanks', 'warn']);

export interface TalkMessage {
  from: PlayerId;
  kind: MessageKind;
  about?: PlayerId;
  to?: PlayerId;
  turn: number;
  round: number;
}

export function visibleTo(chat: readonly TalkMessage[], reader: PlayerId): TalkMessage[] {
  return chat.filter((m) => m.to === undefined || m.to === reader || m.from === reader);
}

export const TALK_LOG_VERSION = 1;
