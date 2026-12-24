import { createRng, nextFloat } from '@risk/engine';
import type { RandomSource } from '@risk/engine';

export function mixSeed(a: number, b: number): number {
  let h = (Math.imul(a >>> 0, 0x9e3779b1) ^ (b >>> 0)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function gameSeed(base: number, index: number): number {
  return mixSeed(base, index);
}

export function seededRandom(seed: number): RandomSource {
  const rng = createRng(seed);
  return () => nextFloat(rng);
}
