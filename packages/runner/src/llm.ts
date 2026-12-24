import { appendFileSync } from 'node:fs';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface Llm {
  chat(messages: ChatMessage[], opts?: ChatOptions): Promise<string>;
}

export interface ChatOptions {
  prepare?: () => ChatMessage[] | null;
  maxTokens?: number;
  temperature?: number;
  json?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  label?: string;
}

export interface LlmCallStats {
  label: string;
  queueMs: number;
  wallMs: number;
  loadMs: number;
  promptTokens: number;
  promptMs: number;
  promptChars: number;
  outputTokens: number;
  outputMs: number;
  ok: boolean;
}

export interface OllamaOptions {
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  concurrency?: number;
  numCtx?: number;
  keepAlive?: string;
  onStats?: (s: LlmCallStats) => void;
}

export function llmStatsSink(file: string | undefined, log?: (line: string) => void): ((s: LlmCallStats) => void) | undefined {
  if (!file && !log) return undefined;
  return (s) => {
    if (file) appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...s }) + '\n');
    log?.(
      `llm ${s.label}${s.ok ? '' : ' FAILED'}: wait ${s.queueMs} ms, prompt ${s.promptTokens} tok/${s.promptMs} ms, ` +
        `output ${s.outputTokens} tok/${s.outputMs} ms, total ${s.wallMs} ms`,
    );
  };
}

export class Semaphore {
  private free: number;
  private queue: (() => void)[] = [];
  constructor(slots: number) {
    this.free = Math.max(1, slots);
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.queue.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.free++;
    }
  }
}

export function stripThink(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/i, '').trim();
}

export class OllamaLlm implements Llm {
  private baseUrl: string;
  private model: string;
  private timeoutMs: number;
  private gate: Semaphore;
  private numCtx: number;
  private keepAlive: string;
  private onStats?: (s: LlmCallStats) => void;

  constructor(opts: OllamaOptions = {}) {
    this.onStats = opts.onStats;
    this.baseUrl = (opts.baseUrl ?? 'http://localhost:11434').replace(/\/+$/, '');
    this.model = opts.model ?? 'qwen3:14b';
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.gate = new Semaphore(opts.concurrency ?? 1);
    this.numCtx = opts.numCtx ?? 16384;
    this.keepAlive = opts.keepAlive ?? '30m';
  }

  chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<string> {
    const queuedAt = Date.now();
    return this.gate.run(async () => {
      if (opts.signal?.aborted) throw new Error('Ollama request cancelled');
      const currentMessages = opts.prepare ? opts.prepare() : messages;
      if (!currentMessages) throw new Error('Ollama request cancelled: no current context');
      const startedAt = Date.now();
      const stats: LlmCallStats = {
        label: opts.label ?? 'other',
        queueMs: startedAt - queuedAt,
        wallMs: 0,
        loadMs: 0,
        promptTokens: 0,
        promptMs: 0,
        promptChars: currentMessages.reduce((n, m) => n + m.content.length, 0),
        outputTokens: 0,
        outputMs: 0,
        ok: false,
      };
      const ctrl = new AbortController();
      const cancel = () => ctrl.abort();
      opts.signal?.addEventListener('abort', cancel, { once: true });
      const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(`${this.baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: ctrl.signal,
          body: JSON.stringify({
            model: this.model,
            messages: currentMessages,
            stream: false,
            think: false,
            keep_alive: this.keepAlive,
            ...(opts.json ? { format: 'json' } : {}),
            options: { num_predict: opts.maxTokens ?? 200, temperature: opts.temperature ?? 0.8, num_ctx: this.numCtx },
          }),
        });
        if (!res.ok) throw new Error(`Ollama HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const body = (await res.json()) as {
          message?: { content?: string };
          load_duration?: number;
          prompt_eval_count?: number;
          prompt_eval_duration?: number;
          eval_count?: number;
          eval_duration?: number;
        };
        const ms = (ns?: number) => Math.round((ns ?? 0) / 1e6);
        stats.loadMs = ms(body.load_duration);
        stats.promptTokens = body.prompt_eval_count ?? 0;
        stats.promptMs = ms(body.prompt_eval_duration);
        stats.outputTokens = body.eval_count ?? 0;
        stats.outputMs = ms(body.eval_duration);
        stats.ok = true;
        return stripThink(body.message?.content ?? '');
      } catch (e) {
        if (opts.signal?.aborted) throw new Error('Ollama request cancelled');
        if (ctrl.signal.aborted) throw new Error(`Ollama request timed out after ${timeoutMs} ms`);
        throw e;
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', cancel);
        stats.wallMs = Date.now() - startedAt;
        try {
          this.onStats?.(stats);
        } catch {
        }
      }
    });
  }
}
