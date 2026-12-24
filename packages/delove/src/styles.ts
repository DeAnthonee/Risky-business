import { createRng, nextFloat } from '@risk/engine';
import type { TeacherParams } from './teacher.js';

export const STYLE_SCALES: Record<string, Partial<Record<keyof TeacherParams, number>>> = {
  aggr: { minWin: 0.75, minEv: 0.5, ownLoss: 0.6, captureBase: 1.4, defenseBase: 0.7, placeDefenseMult: 0.7 },
  turtle: { minWin: 1.3, minEv: 2, ownLoss: 1.5, captureBase: 0.7, defenseBase: 1.6, placeDefenseMult: 1.5 },
  zerg: { minWin: 0.6, minEv: 0.2, ownLoss: 0.4, captureBase: 1.6, elimBase: 1.5, defenseBase: 0.4, placeDefenseMult: 0.5 },
};

export const STYLE_SALT = 0x51e7c0de;

export const STYLE_NAMES = ['net', ...Object.keys(STYLE_SCALES)] as const;

export interface StyleMix {
  names: string[];
  weights: number[];
}

export function parseStyles(spec: string | undefined): StyleMix | null {
  if (!spec) return null;
  const names: string[] = [];
  const weights: number[] = [];
  for (const part of spec.split(',')) {
    const [name, w] = part.split(':');
    if (!(STYLE_NAMES as readonly string[]).includes(name) || names.includes(name)) throw new Error(`branch styles: unknown or repeated style ${name}`);
    const x = Number(w);
    if (!(x > 0)) throw new Error(`branch styles: weight of ${name} must be > 0`);
    names.push(name);
    weights.push(x);
  }
  return { names, weights };
}

export function styleParams<P extends TeacherParams>(params: P, style: string): P {
  const out = { ...params };
  for (const [k, m] of Object.entries(STYLE_SCALES[style])) (out as unknown as Record<string, number>)[k] = (params as unknown as Record<string, number>)[k] * m;
  return out;
}

export function copyStyles(seed: number, seats: number, me: number, mix: StyleMix): string[] {
  const rng = createRng((seed ^ STYLE_SALT) >>> 0);
  let total = 0;
  for (const w of mix.weights) total += w;
  const out: string[] = [];
  for (let q = 0; q < seats; q++) {
    const u = nextFloat(rng) * total;
    if (q === me) {
      out.push('net');
      continue;
    }
    let cum = 0;
    let pick = mix.names[mix.names.length - 1];
    for (let i = 0; i < mix.names.length; i++) {
      cum += mix.weights[i];
      if (u < cum) {
        pick = mix.names[i];
        break;
      }
    }
    out.push(pick);
  }
  return out;
}
