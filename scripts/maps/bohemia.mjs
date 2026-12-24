import pc from 'polygon-clipping';

const P = ([x, y]) => [x, y + 15];

function rng(key) {
  let a = 2166136261 >>> 0;
  for (let i = 0; i < key.length; i++) a = Math.imul(a ^ key.charCodeAt(i), 16777619) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function meander(pts, key, amount) {
  const r = rng(key);
  const out = [pts[0]];
  const split = (a, b) => {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 10) return out.push(b);
    const n = [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
    const off = (r() * 2 - 1) * amount * len;
    const m = [(a[0] + b[0]) / 2 + n[0] * off, (a[1] + b[1]) / 2 + n[1] * off];
    split(a, m);
    split(m, b);
  };
  for (let i = 1; i < pts.length; i++) split(pts[i - 1], pts[i]);
  return out;
}
function channel(pts, width) {
  const h = width / 2;
  const parts = [];
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = [pts[i - 1], pts[i]];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-6) continue;
    const n = [(-(b[1] - a[1]) / len) * h, ((b[0] - a[0]) / len) * h];
    parts.push([[[a[0] + n[0], a[1] + n[1]], [b[0] + n[0], b[1] + n[1]], [b[0] - n[0], b[1] - n[1]], [a[0] - n[0], a[1] - n[1]], [a[0] + n[0], a[1] + n[1]]]]);
  }
  for (const p of pts) {
    const ring = [];
    for (let k = 0; k <= 8; k++) ring.push([p[0] + h * Math.cos((k * Math.PI) / 4), p[1] + h * Math.sin((k * Math.PI) / 4)]);
    parts.push([ring]);
  }
  return pc.union(...parts);
}
function densify(ring, step) {
  const out = [];
  for (let i = 0; i < ring.length - 1; i++) {
    const [a, b] = [ring[i], ring[i + 1]];
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
    for (let k = 0; k < n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  return out;
}

const KINGDOM = [[35, 38], [250, 34], [420, 40], [600, 34], [800, 38], [804, 300], [798, 600], [802, 888], [600, 893], [380, 886], [200, 892], [35, 888], [31, 600], [36, 300]];
const RIVER = 20, BROOK = 11;
const WATERWAYS = [
  [RIVER, [[10, 335], [90, 338], [165, 350], [230, 385], [300, 390], [345, 398], [335, 460], [325, 530], [332, 600], [350, 655]]],
  [RIVER, [[350, 655], [420, 668], [465, 640], [482, 585], [540, 556], [620, 550], [700, 556], [745, 525], [770, 490], [830, 475]]],
  [RIVER, [[350, 655], [375, 720], [395, 790], [380, 850], [378, 910]]],
  [RIVER, [[5, 652], [90, 655], [170, 650], [250, 660], [350, 655]]],
  [BROOK, [[255, 10], [250, 80], [245, 150], [240, 215]]],
  [BROOK, [[240, 215], [205, 260], [175, 320], [165, 350]]],
  [BROOK, [[240, 215], [300, 230], [380, 245], [460, 240], [545, 225]]],
  [BROOK, [[545, 225], [555, 170], [570, 120], [590, 70], [600, 10]]],
  [BROOK, [[545, 225], [540, 290], [545, 340], [560, 385]]],
  [BROOK, [[345, 398], [420, 395], [490, 385], [560, 385]]],
  [BROOK, [[560, 385], [620, 430], [700, 455], [770, 490]]],
];

const REGIONS = [
  { id: 'skalice', name: 'Skalice Uplands', bonus: 3, inside: [140, 200], label: [140, 30] },
  { id: 'northern_woods', name: 'Northern Woods', bonus: 3, inside: [400, 150], label: [400, 30] },
  { id: 'talmberk', name: 'Talmberk Marches', bonus: 4, inside: [680, 250], label: [690, 30] },
  { id: 'mrchojedy', name: 'Mrchojedy Lands', bonus: 3, inside: [400, 310], label: [395, 252] },
  { id: 'sazava', name: 'Sázava Valley', bonus: 3, inside: [150, 500], label: [120, 362] },
  { id: 'ledec', name: 'Ledeč Heartland', bonus: 4, inside: [480, 480], label: [470, 410] },
  { id: 'vranik', name: 'Vraník Forests', bonus: 2, inside: [150, 780], label: [150, 925] },
  { id: 'rataje', name: 'Rataje Domain', bonus: 4, inside: [600, 750], label: [600, 925] },
];

const pointIn = ([x, y], ring) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
const water = pc.union(...WATERWAYS.map(([w, pts], i) => channel(meander(pts, `bohemia-water-${i}`, w === RIVER ? 0.2 : 0.15), w)));
const land = pc.difference([[...KINGDOM, KINGDOM[0]]], water);
const outlineOf = (inside) => {
  const poly = land.find((p) => pointIn(inside, p[0]));
  if (!poly) throw new Error(`bohemia: no land around ${inside}`);
  return densify(poly[0], 8).map(P);
};

const T = (id, name, continent, x, y) => ({ id, name, continent, land: continent, site: P([x, y]) });

export default {
  id: 'bohemia',
  kind: 'authored',
  name: 'Bohemia (42)',
  maxPlayers: 6,
  size: [835, 940],
  seed: 'bohemia-1',
  coast: { roughness: 0.25, fine: 0.12, detail: 4, smoothing: 1 },
  continents: REGIONS.map((r) => ({ id: r.id, name: r.name, bonus: r.bonus, label: r.label })),
  landmasses: REGIONS.map((r) => ({ id: r.id, outline: outlineOf(r.inside) })),
  territories: [
    T('stone_hollow', 'Stone Hollow', 'skalice', 75, 100),
    T('skalice', 'Skalice', 'skalice', 175, 105),
    T('pine_hills', 'Pine Hills', 'skalice', 70, 225),
    T('rovna', 'Rovná', 'skalice', 165, 200),
    T('mill_fields', 'Mill Fields', 'skalice', 130, 292),
    T('charcoal_glen', 'Charcoal Glen', 'northern_woods', 305, 85),
    T('deep_forest', 'Deep Forest', 'northern_woods', 305, 170),
    T('pribyslavice', 'Přibyslavice', 'northern_woods', 425, 100),
    T('hunters_woods', "Hunter's Woods", 'northern_woods', 425, 190),
    T('north_glade', 'North Glade', 'northern_woods', 505, 140),
    T('uzice', 'Úžice', 'talmberk', 700, 100),
    T('hill_farms', 'Hill Farms', 'talmberk', 625, 175),
    T('uzice_fields', 'Úžice Fields', 'talmberk', 755, 205),
    T('talmberk', 'Talmberk', 'talmberk', 640, 280),
    T('talmberk_woods', 'Talmberk Woods', 'talmberk', 615, 365),
    T('eastern_fields', 'Eastern Fields', 'talmberk', 760, 395),
    T('samopse', 'Samopše', 'mrchojedy', 245, 330),
    T('mrchojedy', 'Mrchojedy', 'mrchojedy', 330, 285),
    T('open_fields', 'Open Fields', 'mrchojedy', 430, 345),
    T('ridge_farms', 'Ridge Farms', 'mrchojedy', 485, 295),
    T('west_woodlands', 'West Woodlands', 'sazava', 90, 400),
    T('sazava', 'Sázava', 'sazava', 245, 450),
    T('monastery_fields', 'Monastery Fields', 'sazava', 95, 510),
    T('sazava_hills', 'Sázava Hills', 'sazava', 95, 600),
    T('lower_meadows', 'Lower Meadows', 'sazava', 250, 585),
    T('wooded_slopes', 'Wooded Slopes', 'ledec', 390, 440),
    T('green_hills', 'Green Hills', 'ledec', 520, 435),
    T('ledec', 'Ledeč', 'ledec', 455, 510),
    T('ledec_fields', 'Ledeč Fields', 'ledec', 385, 545),
    T('south_fields', 'South Fields', 'ledec', 400, 615),
    T('hop_gardens', 'Hop Gardens', 'ledec', 650, 500),
    T('black_pond', 'Black Pond', 'vranik', 270, 710),
    T('vranik', 'Vraník', 'vranik', 125, 730),
    T('vranik_woods', 'Vraník Woods', 'vranik', 175, 840),
    T('river_forests', 'River Forests', 'vranik', 305, 830),
    T('orchard_hills', 'Orchard Hills', 'rataje', 495, 665),
    T('upper_fields', 'Upper Fields', 'rataje', 630, 605),
    T('vineyards', 'Vineyards', 'rataje', 780, 585),
    T('rataje', 'Rataje', 'rataje', 610, 710),
    T('eastern_woods', 'Eastern Woods', 'rataje', 755, 730),
    T('southern_hills', 'Southern Hills', 'rataje', 480, 820),
    T('cattle_fields', 'Cattle Fields', 'rataje', 640, 815),
  ],
  seaLanes: [
    ['skalice', 'charcoal_glen'],
    ['mill_fields', 'samopse'],
    ['mill_fields', 'west_woodlands'],
    ['hunters_woods', 'ridge_farms'],
    ['north_glade', 'hill_farms'],
    ['ridge_farms', 'talmberk'],
    ['samopse', 'sazava'],
    ['open_fields', 'wooded_slopes'],
    ['sazava', 'wooded_slopes'],
    ['lower_meadows', 'black_pond'],
    ['eastern_fields', 'hop_gardens'],
    ['eastern_fields', 'vineyards'],
    ['south_fields', 'orchard_hills'],
    ['river_forests', 'southern_hills'],
  ],
};
