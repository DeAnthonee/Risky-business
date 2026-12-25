import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { getMap, type GameState, type MapDef } from '@risk/engine';
import { searchAgent } from './search.js';
import { focusSeats, focusView } from './focus.js';
import { encodeDecision, FOG_INPUT_VERSION, seatInput, fogInputs, GLOBAL_FEATURES, stepAgent, TERRITORY_FEATURES, type Agent, type Features, type StepContext } from '@risk/selfplay';

const MAX_CANDIDATES = 1 << 16;
const TIMEOUT_MS = 30_000;

function workerUrl(): URL {
  const sibling = new URL('./net-worker.js', import.meta.url);
  return existsSync(fileURLToPath(sibling)) ? sibling : new URL('../dist/net-worker.js', import.meta.url);
}

export class NetScorer {
  private worker: Worker | null = null;
  private readonly ctl = new Int32Array(new SharedArrayBuffer(8));
  private readonly out = new Float32Array(new SharedArrayBuffer((MAX_CANDIDATES + 1) * 4));
  private readonly errors = new MessageChannel();

  readonly fogInputs: number;
  first: { candidates: StepContext['candidates']; logits: Float32Array; value: number } | null = null;

  constructor(
    readonly modelPath: string,
    readonly valuePath: string | null = null,
  ) {
    this.fogInputs = modelFogInputs(modelPath);
  }

  inputs(f: Features, mapId: string, fogged: boolean): { territory: Float32Array; global: Float32Array } {
    if (!fogged && !this.fogInputs) return { territory: f.territory, global: f.global };
    const x = fogInputs(f, mapId, fogged);
    return this.fogInputs ? x : narrow(x, f.territories);
  }

  private wait(what: string): void {
    const deadline = performance.now() + TIMEOUT_MS;
    let r: 'ok' | 'not-equal' | 'timed-out' = 'not-equal';
    while (Atomics.load(this.ctl, 0) === 0 && r !== 'timed-out') r = Atomics.wait(this.ctl, 0, 0, Math.max(0, deadline - performance.now()));
    const state = Atomics.load(this.ctl, 0);
    if (state === 1) return;
    const msg = receiveMessageOnPort(this.errors.port2)?.message;
    throw new Error(`Delove model ${this.modelPath}: ${what} failed${r === 'timed-out' ? ' (timed out)' : ''}${msg ? `: ${msg}` : ''}`);
  }

  private start(): Worker {
    if (this.worker) return this.worker;
    Atomics.store(this.ctl, 0, 0);
    const worker = new Worker(workerUrl(), {
      workerData: { modelPath: this.modelPath, valuePath: this.valuePath, control: this.ctl.buffer, output: this.out.buffer, errors: this.errors.port1 },
      transferList: [this.errors.port1],
    });
    worker.unref();
    this.errors.port2.unref();
    this.worker = worker;
    this.wait('loading');
    return worker;
  }

  score(ctx: StepContext): { logits: Float32Array; value: number } {
    const worker = this.start();
    const view = focusView(ctx.state, ctx.me);
    const seatIds = focusSeats(view, seatOrder(ctx.state));
    const f = encodeDecision(seatInput(view, seatIds, ctx.me, ctx.traits, ctx.candidates, ctx.fortifyFrom ?? -1));
    const x = this.inputs(f, ctx.state.options.map, !!ctx.state.options.fogOfWar);
    const C = f.candidates;
    if (C > MAX_CANDIDATES) throw new Error(`Delove: ${C} candidates, more than ${MAX_CANDIDATES}`);
    Atomics.store(this.ctl, 0, 0);
    worker.postMessage({
      kind: 'decision',
      T: f.territories,
      C,
      territory: x.territory,
      global: x.global,
      adj: adjacencyMatrix(getMap(ctx.state.options.map)),
      cand: f.cand,
      candFrom: BigInt64Array.from(f.candFrom, (x) => BigInt(x)),
      candTo: BigInt64Array.from(f.candTo, (x) => BigInt(x)),
    });
    this.wait('a decision');
    const result = { logits: this.out.slice(0, C), value: this.out[this.out.length - 1] };
    if (!this.first) this.first = { candidates: ctx.candidates, ...result };
    return result;
  }

  values(encoded: Features[], mapId: string, fogged = false): Float32Array {
    if (encoded.length === 0) return new Float32Array(0);
    const positions = encoded.map((f) => ({ territories: f.territories, ...this.inputs(f, mapId, fogged) }));
    if (positions.length > MAX_CANDIDATES) throw new Error(`Delove: ${positions.length} positions in one batch`);
    const worker = this.start();
    const T = positions[0].territories;
    const territory = new Float32Array(positions.length * positions[0].territory.length);
    const global = new Float32Array(positions.length * positions[0].global.length);
    positions.forEach((p, i) => {
      territory.set(p.territory, i * p.territory.length);
      global.set(p.global, i * p.global.length);
    });
    Atomics.store(this.ctl, 0, 0);
    worker.postMessage({ kind: 'values', T, B: positions.length, territory, global, adj: adjacencyMatrix(getMap(mapId)) });
    this.wait('rating positions');
    return this.out.slice(0, positions.length);
  }

  guess(territory: Float32Array, global: Float32Array, mapId: string, width: number): Float32Array {
    const map = getMap(mapId);
    const T = map.territoryIds.length;
    const worker = this.start();
    Atomics.store(this.ctl, 0, 0);
    worker.postMessage({ kind: 'guess', T, territory, global, adj: adjacencyMatrix(map) });
    this.wait('guessing the fog');
    return this.out.slice(0, T * width);
  }
}

export function modelFogInputs(modelPath: string): number {
  const json = modelPath.replace(/\.onnx$/, '.json');
  if (!existsSync(json)) return 0;
  try {
    const v = Number(JSON.parse(readFileSync(json, 'utf8')).fogInputs ?? 0);
    if (v > FOG_INPUT_VERSION) throw new Error(`fog inputs v${v}, this player reads up to v${FOG_INPUT_VERSION}`);
    return v;
  } catch (e) {
    throw new Error(`Delove model ${modelPath}: ${(e as Error).message}`);
  }
}

function narrow(x: { territory: Float32Array; global: Float32Array }, T: number): { territory: Float32Array; global: Float32Array } {
  const TF = TERRITORY_FEATURES.length;
  const TW = x.territory.length / T;
  const territory = new Float32Array(T * TF);
  for (let i = 0; i < T; i++) territory.set(x.territory.subarray(i * TW, i * TW + TF), i * TF);
  return { territory, global: x.global.slice(0, GLOBAL_FEATURES.length) };
}

export function seatOrder(state: GameState): string[] {
  return state.players.filter((p) => !p.isNeutral).map((p) => p.id);
}

const adjCache = new Map<string, Float32Array>();

export function adjacencyMatrix(map: MapDef): Float32Array {
  let m = adjCache.get(map.id);
  if (!m) {
    const T = map.territoryIds.length;
    const idx = new Map(map.territoryIds.map((t, i) => [t, i]));
    m = new Float32Array(T * T);
    map.territoryIds.forEach((t, i) => map.adjacency[t].forEach((n) => (m![i * T + idx.get(n)!] = 1)));
    adjCache.set(map.id, m);
  }
  return m;
}

export function netAgent(id: string, modelPath: string, temperature = 0): Agent {
  const scorer = new NetScorer(modelPath);
  const agent = stepAgent(id, (ctx) => {
    if (ctx.candidates.length === 1) return 0;
    const { logits } = scorer.score(ctx);
    return temperature > 0 ? sample(logits, temperature, ctx.random) : argmax(logits);
  });
  const out = scorer.fogInputs ? { ...agent, fogInputs: scorer.fogInputs } : agent;
  scorers.set(out, scorer);
  return out;
}

const scorers = new WeakMap<Agent, NetScorer>();
export function scorerOf(agent: Agent): NetScorer | undefined {
  return scorers.get(agent);
}
export function setScorer(agent: Agent, scorer: NetScorer): void {
  scorers.set(agent, scorer);
}

export type Range = 'close' | 'mid' | 'long';
export function alivePlayers(state: GameState): number {
  return state.players.filter((p) => p.alive && !p.isNeutral).length;
}
export function rangeOf(state: GameState): Range {
  const alive = alivePlayers(state);
  return alive <= 2 ? 'close' : alive === 3 ? 'mid' : 'long';
}

export function rangeAgent(id: string, modelPaths: Record<Range, string>): Agent {
  const scorers = new Map<string, NetScorer>();
  const scorer = (path: string) => scorers.get(path) ?? (scorers.set(path, new NetScorer(path)), scorers.get(path)!);
  return stepAgent(id, (ctx) => {
    if (ctx.candidates.length === 1) return 0;
    return argmax(scorer(modelPaths[rangeOf(ctx.state)]).score(ctx).logits);
  });
}

function argmax(xs: Float32Array): number {
  let best = 0;
  for (let i = 1; i < xs.length; i++) if (xs[i] > xs[best]) best = i;
  return best;
}

function sample(logits: Float32Array, temperature: number, random: () => number): number {
  const max = logits[argmax(logits)];
  const w = Array.from(logits, (l) => Math.exp((l - max) / temperature));
  let r = random() * w.reduce((a, b) => a + b, 0);
  for (let i = 0; i < w.length; i++) if ((r -= w[i]) <= 0) return i;
  return w.length - 1;
}

export function modelsDir(): string {
  return resolve(process.env.DELOVE_MODELS ?? join('models', 'delove'));
}

export function discoverNetAgents(dir = modelsDir()): Agent[] {
  if (!existsSync(dir)) return [];
  const temperature = Number(process.env.DELOVE_TEMPERATURE ?? 1);
  const lookTemperature = Number(process.env.DELOVE_LOOK_TEMPERATURE ?? 0.03);
  const env = (k: string) => (process.env[k] === undefined ? undefined : Number(process.env[k]));
  const look = Object.fromEntries(
    Object.entries({ topK: env('DELOVE_LOOK_K'), samples: env('DELOVE_LOOK_SAMPLES'), priorWeight: env('DELOVE_LOOK_PRIOR'), confident: env('DELOVE_LOOK_CONFIDENT') }).filter(([, v]) => v !== undefined),
  );
  const files = new Set(readdirSync(dir));
  const ranges = [...files]
    .filter((f) => /^delove-range@\d+\.json$/.test(f))
    .flatMap((f) => {
      let routes: Record<Range, string>;
      try {
        routes = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      } catch (e) {
        console.warn(`Delove: skipping ${f}: ${(e as Error).message}`);
        return [];
      }
      const paths = Object.fromEntries((['close', 'mid', 'long'] as const).map((r) => [r, join(dir, `${routes[r]}.onnx`)])) as Record<Range, string>;
      if (!Object.values(paths).every((p) => existsSync(p))) return [];
      return [rangeAgent(basename(f, '.json'), paths)];
    });
  return [...ranges, ...[...files]
    .filter((f) => /^(delove@\d+|delove-(?:long|mid|close)(?:-range)?@\d+|[rc]\d+-candidate|c\d+-(?:long|mid|close))\.onnx$/.test(f))
    .sort()
    .flatMap((f) => {
      const id = basename(f, '.onnx');
      const path = join(dir, f);
      const agents = [netAgent(id, path), netAgent(`${id}-explore`, path, temperature)];
      if (files.has(`${id}.value.onnx`)) {
        const valuePath = join(dir, `${id}.value.onnx`);
        agents.push(searchAgent(`${id}+look`, path, valuePath, look), searchAgent(`${id}+look-explore`, path, valuePath, { ...look, temperature: lookTemperature }));
      }
      return agents;
    })];
}
