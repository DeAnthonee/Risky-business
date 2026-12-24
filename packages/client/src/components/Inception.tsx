import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getMap, type MapDef, type NestNode } from '@risk/engine';
import { continentColor } from './Map';
import { cameraFor, layoutNest, lerpCamera, pathTo } from '../inception';
import { hasGlobe, loadGlobe, preferFlat, setPreferFlat, webglAvailable, type GlobeData } from '../globeData';
import { liveDepth } from '../globeLayout';

const LiveGlobe = lazy(() => import('./GlobeMap').then((m) => ({ default: m.LiveGlobe })));

export interface TableSnapshot {
  owners?: Record<string, number | null>;
  armies?: Record<string, number | null>;
  lastAttack?: { from: string; to: string; at: number };
  players: { name: string; color: string; alive: boolean }[];
  status: 'waiting' | 'playing' | 'finished' | 'decided';
  gameId?: string;
  leader?: number;
}

const ZOOM_MS = 600;
const SLICE_MS = 12;

function useReadyBoards(nodes: NestNode[]): number {
  const [ready, setReady] = useState(() => (nodes.length ? (getMap(nodes[0].map), 1) : 0));
  useEffect(() => {
    let i = 1;
    let timer = 0;
    setReady(Math.min(1, nodes.length));
    const work = () => {
      const until = performance.now() + SLICE_MS;
      while (i < nodes.length && performance.now() < until) getMap(nodes[i++].map);
      setReady(i);
      if (i < nodes.length) timer = window.setTimeout(work, 0);
    };
    if (nodes.length > 1) timer = window.setTimeout(work, 0);
    return () => window.clearTimeout(timer);
  }, [nodes]);
  return ready;
}

export function Inception({
  nodes,
  tables,
  onWatch,
  follow,
  onManualZoom,
  request,
}: {
  nodes: NestNode[];
  tables: Record<number, TableSnapshot>;
  onWatch?: (gameId: string) => void;
  follow?: { node: number; caption: string } | null;
  onManualZoom?: () => void;
  request?: { node: number; name: string; seq: number } | null;
}) {
  const ready = useReadyBoards(nodes);
  const shown = useMemo(() => nodes.slice(0, ready), [nodes, ready]);
  const maps = useMemo(() => shown.map((n) => getMap(n.map)), [shown]);
  const places = useMemo(() => layoutNest(shown, getMap), [shown]);
  const children = useMemo(() => {
    const by: number[][] = nodes.map(() => []);
    nodes.forEach((n, i) => n.parent !== null && by[n.parent].push(i));
    return by;
  }, [nodes]);
  const [focus, setFocus] = useState(0);
  const [camera, setCamera] = useState(() => cameraFor(places[0]));
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const anim = useRef<number | null>(null);

  const zoomTo = useCallback(
    (index: number) => {
      setFocus(index);
      const from = cameraRef.current;
      const to = cameraFor(places[index]);
      if (anim.current !== null) cancelAnimationFrame(anim.current);
      anim.current = null;
      if (document.hidden) return setCamera(to);
      const start = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / ZOOM_MS);
        setCamera(lerpCamera(from, to, t));
        anim.current = t < 1 ? requestAnimationFrame(step) : null;
      };
      anim.current = requestAnimationFrame(step);
    },
    [places],
  );
  useEffect(() => () => void (anim.current !== null && cancelAnimationFrame(anim.current)), []);
  const followNode = follow?.node;
  useEffect(() => {
    if (followNode !== undefined && followNode < places.length && followNode !== focus) zoomTo(followNode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followNode, places.length]);
  const zoomByHand = (index: number) => {
    onManualZoom?.();
    zoomTo(index);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && nodes[focus].parent !== null) {
        onManualZoom?.();
        zoomTo(nodes[focus].parent!);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focus, nodes, zoomTo, onManualZoom]);

  const depthLimit = nodes[focus].depth + 2;
  const trail = pathTo(nodes, focus);
  const label = (i: number) => (nodes[i].parent === null ? 'Final' : (maps[nodes[i].parent!]?.territoryById[nodes[i].portal!]?.name ?? nodes[i].portal!));
  const table = tables[focus];
  const strokeW = camera[2] / 900;

  const webgl = webglAvailable();
  const [flat, setFlat] = useState(preferFlat);
  const chooseFlat = (toFlat: boolean) => {
    setFlat(toFlat);
    setPreferFlat(toFlat);
  };
  const depth = useMemo(() => liveDepth(nodes, (i) => tables[i]?.status), [nodes, tables]);
  const rootMap = nodes[0].map;
  const finalOnGlobe = depth === 0 && hasGlobe(rootMap);
  const [globe, setGlobe] = useState<GlobeData | null>(null);
  useEffect(() => {
    if (!webgl || flat || !finalOnGlobe || globe?.id === rootMap) return;
    let current = true;
    loadGlobe(rootMap)
      .then((g) => current && setGlobe(g))
      .catch(() => {
      });
    return () => {
      current = false;
    };
  }, [rootMap, webgl, flat, finalOnGlobe, globe]);
  const [glow, setGlow] = useState<{ node: number; seat: number } | null>(null);
  const requestSeq = request?.seq;
  useEffect(() => {
    if (!request) return;
    onManualZoom?.();
    if (webgl) setFlat(false);
    zoomTo(request.node);
    const seat = tables[request.node]?.players.findIndex((p) => p.name === request.name) ?? -1;
    if (seat < 0) return;
    setGlow({ node: request.node, seat });
    const timer = window.setTimeout(() => setGlow(null), 3000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestSeq]);
  const colourIn = useCallback(
    (node: number, t: string) => {
      const board = getMap(nodes[node].map);
      const snap = tables[node];
      const owner = snap?.owners?.[t];
      if (glow && glow.node === node && owner !== undefined && owner !== null && owner === glow.seat) {
        const c = snap!.players[owner]?.color ?? '#999';
        return mixWhite(c, 0.5);
      }
      if (owner === undefined) {
        const inside = children[node].find((c) => nodes[c].portal === t);
        const below = inside !== undefined ? tables[inside] : undefined;
        if (below?.leader !== undefined && (below.status === 'finished' || below.status === 'decided')) return below.players[below.leader]?.color ?? '#999';
        return continentColor(board, board.territoryById[t]?.continent ?? '');
      }
      return owner === null ? '#cfc6b8' : (snap!.players[owner]?.color ?? '#999');
    },
    [nodes, tables, children, glow],
  );
  const mode = !webgl || flat || ready < nodes.length || (finalOnGlobe && globe?.id !== rootMap) ? 'flat' : 'live';

  return (
    <div className="inception">
      <nav className="inception-trail" aria-label="Where you are">
        {trail.map((i, k) => (
          <span key={i}>
            {k > 0 && ' › '}
            {i === focus ? <strong>{label(i)}</strong> : <button onClick={() => zoomByHand(i)}>{label(i)}</button>}
          </span>
        ))}
        {follow && <span className="inception-follow">{follow.caption}</span>}
        {webgl && (
          <button className="inception-out" onClick={() => chooseFlat(!flat)} title={flat ? 'Show the round in play on a globe' : 'Show the flat boards'}>
            {flat ? 'Globe' : 'Flat'}
          </button>
        )}
        {nodes[focus].parent !== null && (
          <button className="inception-out" onClick={() => zoomByHand(nodes[focus].parent!)} title="Zoom out (Esc)">
            Zoom out
          </button>
        )}
      </nav>
      <div className="inception-body">
        {mode === 'live' ? (
          <Suspense fallback={<div className="inception-globe" />}>
            <LiveGlobe
              nodes={nodes}
              depth={depth}
              mapOf={getMap}
              fill={colourIn}
              armiesOf={(node, t) => tables[node]?.armies?.[t] ?? null}
              attackOf={(node) => tables[node]?.lastAttack ?? null}
              focus={focus}
              labelOf={label}
              onPick={zoomByHand}
              version={tables}
              globe={finalOnGlobe ? globe : null}
            />
          </Suspense>
        ) : (
          <svg className="inception-svg" viewBox={camera.join(' ')} preserveAspectRatio="xMidYMid meet" role="img" aria-label={`Nested tournament, ${label(focus)}`}>
            {shown.map((n, i) =>
              n.depth > depthLimit ? null : (
                <g key={i} transform={`translate(${places[i].x} ${places[i].y}) scale(${places[i].scale})`}>
                  {n.parent !== null && <rect className="inception-frame" width={places[i].w} height={places[i].h} rx={places[i].w / 40} />}
                  <Board map={maps[i]} table={tables[i]} portals={n.portals} />
                  {i !== focus && n.parent !== null && (
                    <rect
                      className="inception-hit"
                      width={places[i].w}
                      height={places[i].h}
                      onClick={() => zoomByHand(i)}
                      style={{ strokeWidth: strokeW / places[i].scale }}
                    >
                      <title>Zoom into {label(i)}</title>
                    </rect>
                  )}
                </g>
              ),
            )}
          </svg>
        )}
        <aside className="inception-side">
          <h3>{label(focus)}</h3>
          <p className="muted">
            {nodes[focus].seats} seats · {children[focus].length ? `${children[focus].length} tables inside` : 'a first-round table'} · {table ? statusText(table) : 'not started'}
          </p>
          {table && (
            <ul className="inception-players">
              {table.players.map((p, k) => (
                <li key={k} className={p.alive ? '' : 'dead'}>
                  <span className="swatch" style={{ background: p.color }} /> {p.name}
                  {table.leader === k && (table.status === 'finished' || table.status === 'decided' ? ' 🏆' : ' ▲')}
                </li>
              ))}
            </ul>
          )}
          {table?.gameId && onWatch && <button onClick={() => onWatch(table.gameId!)}>Watch table</button>}
          {children[focus].length > 0 && <p className="muted">Click a board inside a territory to zoom in.</p>}
        </aside>
      </div>
    </div>
  );
}

function statusText(t: TableSnapshot): string {
  if (t.status === 'decided') return 'decided on standing';
  return t.status;
}

const Board = memo(function Board({ map, table, portals }: { map: MapDef; table?: TableSnapshot; portals: string[] }) {
  const portalSet = new Set(portals);
  return (
    <g className="inception-board">
      <rect width={map.viewBox[0]} height={map.viewBox[1]} className="ocean" />
      {map.territories.map((t) => {
        const owner = table?.owners?.[t.id];
        const fill = owner === undefined ? continentColor(map, t.continent) : owner === null ? '#cfc6b8' : (table!.players[owner]?.color ?? '#999');
        return <path key={t.id} d={t.path} fill={fill} className={portalSet.has(t.id) ? 'inception-portal' : 'inception-territory'} />;
      })}
    </g>
  );
});

function mixWhite(hex: string, k: number): string {
  const n = parseInt(hex.slice(1, 7), 16);
  if (Number.isNaN(n)) return hex;
  const ch = (shift: number) => Math.round(((n >> shift) & 255) + (255 - ((n >> shift) & 255)) * k);
  return `#${[16, 8, 0].map((x) => ch(x).toString(16).padStart(2, '0')).join('')}`;
}
