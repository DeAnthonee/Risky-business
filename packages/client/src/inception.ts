import type { MapDef, NestNode } from '@risk/engine';

export interface Placement {
  x: number;
  y: number;
  scale: number;
  w: number;
  h: number;
}

export const PORTAL_FILL = 0.84;

export function layoutNest(nodes: readonly NestNode[], mapOf: (id: string) => MapDef): Placement[] {
  const out: Placement[] = [];
  nodes.forEach((n, i) => {
    const [w, h] = mapOf(n.map).viewBox;
    if (n.parent === null || n.portal === null) {
      out[i] = { x: 0, y: 0, scale: 1, w, h };
      return;
    }
    const p = out[n.parent];
    const box = mapOf(nodes[n.parent].map).territoryById[n.portal]?.bbox ?? [0, 0, p.w, p.h];
    const [bx, by, bw, bh] = box;
    const fit = Math.min((bw * PORTAL_FILL) / w, (bh * PORTAL_FILL) / h);
    const scale = fit * p.scale;
    out[i] = { x: p.x + (bx + bw / 2) * p.scale - (w * scale) / 2, y: p.y + (by + bh / 2) * p.scale - (h * scale) / 2, scale, w, h };
  });
  return out;
}

export function cameraFor(p: Placement, margin = 0.04): [number, number, number, number] {
  const w = p.w * p.scale;
  const h = p.h * p.scale;
  return [p.x - w * margin, p.y - h * margin, w * (1 + 2 * margin), h * (1 + 2 * margin)];
}

export function pathTo(nodes: readonly NestNode[], index: number): number[] {
  const chain: number[] = [];
  for (let i: number | null = index; i !== null; i = nodes[i].parent) chain.unshift(i);
  return chain;
}

export function lerpCamera(a: readonly number[], b: readonly number[], t: number): [number, number, number, number] {
  const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
  const w = a[2] * (b[2] / a[2]) ** e;
  const h = a[3] * (b[3] / a[3]) ** e;
  const cx = a[0] + a[2] / 2 + (b[0] + b[2] / 2 - (a[0] + a[2] / 2)) * e;
  const cy = a[1] + a[3] / 2 + (b[1] + b[3] / 2 - (a[1] + a[3] / 2)) * e;
  return [cx - w / 2, cy - h / 2, w, h];
}
