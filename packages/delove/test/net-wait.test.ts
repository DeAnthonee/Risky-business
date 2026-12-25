import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { riskyBot, playGame, stepAgent } from '@risk/selfplay';
import { NetScorer } from '../src/index.js';

const TINY = fileURLToPath(new URL('./fixtures/tiny.onnx', import.meta.url));

describe('waiting for the model worker', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps waiting when woken before the answer is in', () => {
    const real = Atomics.wait.bind(Atomics);
    let calls = 0;
    vi.spyOn(Atomics, 'wait').mockImplementation(((ctl: Int32Array, i: number, v: number, ms?: number) =>
      ++calls % 2 ? 'ok' : real(ctl, i, v, ms)) as typeof Atomics.wait);
    const scorer = new NetScorer(TINY);
    let checked = 0;
    const probe = stepAgent('probe@1', (ctx) => {
      expect(scorer.score(ctx).logits.length).toBe(ctx.candidates.length);
      checked++;
      return 0;
    });
    playGame({ seed: 1, seats: [{ agent: probe }, { agent: riskyBot }], maxTurns: 3 });
    expect(checked).toBeGreaterThan(0);
    expect(calls).toBeGreaterThan(checked);
  });

  it('times out on one deadline however often it is woken', () => {
    let now = 0;
    const waits: number[] = [];
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(Atomics, 'wait').mockImplementation(((_ctl: Int32Array, _i: number, _v: number, ms: number) => {
      waits.push(ms);
      now += 10_000;
      return ms > 0 ? 'ok' : 'timed-out';
    }) as typeof Atomics.wait);
    expect(() => new NetScorer(TINY).guess(new Float32Array(0), new Float32Array(0), 'classic', 1)).toThrow('loading failed (timed out)');
    expect(waits).toEqual([30_000, 20_000, 10_000, 0]);
  });

  it('still throws the worker error', () => {
    const scorer = new NetScorer(fileURLToPath(new URL('./fixtures/missing.onnx', import.meta.url)));
    expect(() => scorer.guess(new Float32Array(0), new Float32Array(0), 'classic', 1)).toThrow(/loading failed: .+/);
  });
});
