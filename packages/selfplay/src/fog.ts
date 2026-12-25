import { getMap, type MapDef } from '@risk/engine';
import { territoryIndex } from './actions.js';
import { GLOBAL_FEATURES, MAX_SLOTS, TERRITORY_FEATURES, type Features } from './encode.js';

export const FOG_INPUT_VERSION = 1;
export const FOG_TERRITORY_FEATURES = ['hidden'] as const;
export const FOG_GLOBAL_FEATURES = ['hidden_share'] as const;

const TI = Object.fromEntries(TERRITORY_FEATURES.map((n, i) => [n, i])) as Record<(typeof TERRITORY_FEATURES)[number], number>;
const GI = Object.fromEntries((GLOBAL_FEATURES as readonly string[]).map((n, i) => [n, i])) as Record<string, number>;
const NEUTRAL = -2;
const NONE = -1;

const log1 = (x: number) => Math.log1p(Math.max(0, x)) / 5;

function armiesOf(territory: Float32Array, i: number, TF: number): number {
  const lin = territory[i * TF + TI.armies_lin];
  return lin < 1 ? Math.round(lin * 30) : Math.round(Math.expm1(territory[i * TF + TI.armies_log] * 5));
}

function ownerOf(territory: Float32Array, i: number, TF: number): number {
  for (let k = 0; k < MAX_SLOTS; k++) if (territory[i * TF + k] === 1) return k;
  return territory[i * TF + TI.owner_neutral] === 1 ? NEUTRAL : NONE;
}

interface MapFacts {
  adj: number[][];
  continents: number[][];
}
const facts = new Map<string, MapFacts>();
function mapFacts(map: MapDef): MapFacts {
  let f = facts.get(map.id);
  if (!f) {
    const idx = territoryIndex(map);
    f = { adj: map.territoryIds.map((t) => map.adjacency[t].map((x) => idx.get(x)!)), continents: map.continents.map((c) => c.territories.map((t) => idx.get(t)!)) };
    facts.set(map.id, f);
  }
  return f;
}

export function hiddenMask(f: Features, mapId: string): Uint8Array {
  const { adj } = mapFacts(getMap(mapId));
  const T = f.territories;
  const TF = TERRITORY_FEATURES.length;
  const visible = new Uint8Array(T);
  for (let i = 0; i < T; i++) {
    if (f.territory[i * TF] !== 1) continue;
    visible[i] = 1;
    for (const j of adj[i]) visible[j] = 1;
  }
  const hidden = new Uint8Array(T);
  for (let i = 0; i < T; i++) hidden[i] = visible[i] || f.territory[i * TF + TI.blizzard] === 1 ? 0 : 1;
  return hidden;
}

export function fogInputs(f: Features, mapId: string, fogged: boolean): { territory: Float32Array; global: Float32Array } {
  const T = f.territories;
  const TF = TERRITORY_FEATURES.length;
  const GF = GLOBAL_FEATURES.length;
  const TW = TF + FOG_TERRITORY_FEATURES.length;
  const territory = new Float32Array(T * TW);
  const global = new Float32Array(GF + FOG_GLOBAL_FEATURES.length);
  for (let i = 0; i < T; i++) territory.set(f.territory.subarray(i * TF, (i + 1) * TF), i * TW);
  global.set(f.global);
  if (!fogged) return { territory, global };

  const { adj, continents } = mapFacts(getMap(mapId));
  const hidden = hiddenMask(f, mapId);
  const owner = new Int32Array(T);
  const armies = new Float64Array(T);
  const bliz = new Uint8Array(T);
  let open = 0;
  let nHidden = 0;
  for (let i = 0; i < T; i++) {
    bliz[i] = f.territory[i * TF + TI.blizzard] === 1 ? 1 : 0;
    if (!bliz[i]) open++;
    if (hidden[i]) {
      nHidden++;
      owner[i] = NONE;
      armies[i] = 0;
    } else {
      owner[i] = ownerOf(f.territory, i, TF);
      armies[i] = armiesOf(f.territory, i, TF);
    }
  }
  const holder = new Int32Array(T).fill(NONE);
  for (const ts of continents) {
    const openTs = ts.filter((i) => !bliz[i]);
    if (openTs.some((i) => hidden[i])) continue;
    const owners = new Set(openTs.map((i) => owner[i]));
    if (owners.size === 1) for (const i of ts) holder[i] = [...owners][0];
  }
  const at = (i: number, name: (typeof TERRITORY_FEATURES)[number]) => i * TW + TI[name];
  for (let i = 0; i < T; i++) {
    if (hidden[i]) {
      for (let k = 0; k < MAX_SLOTS; k++) territory[i * TW + k] = 0;
      for (const n of ['owner_neutral', 'owner_none', 'armies_log', 'armies_lin', 'my_capital', 'enemy_capital', 'continent_held_by_owner', 'border', 'enemy_adjacent_log', 'own_adjacent_log'] as const)
        territory[at(i, n)] = 0;
      territory[i * TW + TF] = 1;
      continue;
    }
    const o = owner[i];
    let enemy = 0;
    let own = 0;
    let border = 0;
    for (const j of adj[i]) {
      if (bliz[j] || hidden[j]) continue;
      if (owner[j] === o) own += armies[j];
      else {
        enemy += armies[j];
        border = 1;
      }
    }
    territory[at(i, 'continent_held_by_owner')] = o !== NONE && holder[i] === o ? 1 : 0;
    territory[at(i, 'border')] = o === NONE ? 0 : border;
    territory[at(i, 'enemy_adjacent_log')] = log1(enemy);
    territory[at(i, 'own_adjacent_log')] = log1(own);
  }
  let total = 0;
  for (let i = 0; i < T; i++) total += armies[i];
  total = total || 1;
  for (let k = 0; k < MAX_SLOTS; k++) {
    if (global[GI[`slot${k}_present`]] !== 1) continue;
    let terr = 0;
    let arm = 0;
    for (let i = 0; i < T; i++)
      if (owner[i] === k) {
        terr++;
        arm += armies[i];
      }
    global[GI[`slot${k}_territory_share`]] = terr / open;
    global[GI[`slot${k}_army_share`]] = arm / total;
  }
  let neutral = 0;
  for (let i = 0; i < T; i++) if (owner[i] === NEUTRAL) neutral = 1;
  global[GI.neutral_present] = neutral;
  global[GF] = open ? nHidden / open : 0;
  return { territory, global };
}
