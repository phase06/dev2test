import type { ReactNode } from 'react';

const SCREEN = '#1c1a2b', PINK = '#ff7aa2', WHITE = '#ffffff', BLACK = '#000000';
const GLOWS = ['#7cf3ff', '#b6f03c', '#ffd166', '#ff9ad5'];

export type RobotTraits = {
  head: 'box' | 'round' | 'tv';
  eyes: 'dot' | 'bar' | 'happy' | 'big' | 'heart';
  mouth: 'smile' | 'flat' | 'o' | 'none';
  top: 'antenna' | 'double' | 'dome' | 'none';
  bolts: boolean;
  cheeks: boolean;
  glow: string;
};

export const newAvatarSeed = () => Math.random().toString(36).slice(2, 10);

function rng(seed: string) {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  const next = () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
  return { pick: <T,>(a: readonly T[]) => a[Math.floor(next() * a.length)], chance: (p: number) => next() < p };
}

export function robotTraits(seed: string): RobotTraits {
  const r = rng(seed);
  return {
    head: r.pick(['box', 'round', 'tv'] as const),
    eyes: r.pick(['dot', 'bar', 'happy', 'big', 'heart'] as const),
    mouth: r.pick(['smile', 'flat', 'o', 'none'] as const),
    top: r.pick(['antenna', 'double', 'dome', 'none'] as const),
    bolts: r.chance(0.5),
    glow: r.pick(GLOWS),
    cheeks: r.chance(0.5),
  };
}

function mix(a: string, b: string, t: number) {
  const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}
const hex = (c: string) => (/^#[0-9a-f]{6}$/i.test(c) ? c : '#8a8478');

function SmoothRobot({ t, color }: { t: RobotTraits; color: string }) {
  const shade = mix(color, BLACK, 0.3), light = mix(color, WHITE, 0.35), g = t.glow;
  const rx = t.head === 'round' ? 17 : t.head === 'tv' ? 5 : 10;
  const eye = (x: number, y: number): ReactNode => ({
    dot: <circle cx={x} cy={y} r={3.2} fill={g} />,
    bar: <rect x={x - 3.4} y={y - 1.4} width={6.8} height={2.8} rx={1.4} fill={g} />,
    happy: <path d={`M${x - 3.4} ${y + 1.4}Q${x} ${y - 3.6} ${x + 3.4} ${y + 1.4}`} fill="none" stroke={g} strokeWidth={2.4} strokeLinecap="round" />,
    big: <><circle cx={x} cy={y} r={4.3} fill={g} /><circle cx={x + 0.6} cy={y + 0.4} r={2} fill={SCREEN} /></>,
    heart: <path d={`M${x} ${y + 3.2}l-3.4-3.4a2 2 0 0 1 3.4-2.6a2 2 0 0 1 3.4 2.6z`} fill={g} />,
  })[t.eyes];
  return (
    <svg viewBox="0 0 64 64" width="100%" height="100%" aria-hidden>
      {t.top === 'antenna' && <><path d="M32 20V9.5" stroke={shade} strokeWidth={2.6} strokeLinecap="round" /><circle cx={32} cy={8} r={3.6} fill={g} /></>}
      {t.top === 'double' && <><path d="M26 20L22 10M38 20L42 10" stroke={shade} strokeWidth={2.4} strokeLinecap="round" /><circle cx={21.5} cy={9} r={2.8} fill={g} /><circle cx={42.5} cy={9} r={2.8} fill={g} /></>}
      {t.top === 'dome' && <path d="M23 20a9 9 0 0 1 18 0z" fill={light} />}
      {t.bolts && <><rect x={6} y={31} width={7} height={13} rx={2.5} fill={shade} /><rect x={51} y={31} width={7} height={13} rx={2.5} fill={shade} /></>}
      <rect x={11} y={19} width={42} height={36} rx={rx} fill={color} />
      {t.head === 'tv' && <><rect x={20} y={55} width={5} height={6} fill={shade} /><rect x={39} y={55} width={5} height={6} fill={shade} /></>}
      <rect x={16.5} y={25} width={31} height={22} rx={Math.max(4, rx - 4)} fill={SCREEN} />
      {eye(25, 34)}
      {eye(39, 34)}
      {t.cheeks && <><circle cx={20.5} cy={41} r={1.7} fill={PINK} /><circle cx={43.5} cy={41} r={1.7} fill={PINK} /></>}
      {t.mouth === 'smile' && <path d="M29 40.6Q32 43.6 35 40.6" fill="none" stroke={g} strokeWidth={2} strokeLinecap="round" />}
      {t.mouth === 'flat' && <path d="M29.5 41.5h5" stroke={g} strokeWidth={2} strokeLinecap="round" />}
      {t.mouth === 'o' && <circle cx={32} cy={41.6} r={1.8} fill={g} />}
    </svg>
  );
}

type Cell = 'body' | 'shade' | 'light' | 'screen' | 'glow' | 'pink' | 'outline';

export function pixelRobot(t: RobotTraits): (Cell | null)[][] {
  const g: (Cell | null)[][] = Array.from({ length: 16 }, () => Array(16).fill(null));
  const put = (r: number, c: number, v: Cell) => { if (r >= 0 && r < 16 && c >= 0 && c < 16) g[r][c] = v; };
  const mirror = (r: number, c: number, v: Cell) => { put(r, c, v); put(r, 15 - c, v); };
  const cut = t.head === 'round' ? 2 : t.head === 'box' ? 1 : 0;
  for (let r = 4; r <= 13; r++) for (let c = 2; c <= 13; c++) {
    const dr = Math.min(r - 4, 13 - r), dc = Math.min(c - 2, 13 - c);
    if (dr + dc >= cut) put(r, c, 'body');
  }
  for (let r = 6; r <= 11; r++) for (let c = 4; c <= 11; c++) {
    const dr = Math.min(r - 6, 11 - r), dc = Math.min(c - 4, 11 - c);
    if (dr + dc >= (t.head === 'round' ? 1 : 0)) put(r, c, 'screen');
  }
  if (t.head === 'tv') for (const r of [14, 15]) { mirror(r, 4, 'shade'); mirror(r, 5, 'shade'); }
  if (t.bolts) for (let r = 7; r <= 10; r++) { mirror(r, 0, 'shade'); mirror(r, 1, 'shade'); }
  if (t.top === 'antenna') { mirror(2, 7, 'shade'); mirror(3, 7, 'shade'); mirror(0, 7, 'glow'); mirror(1, 7, 'glow'); }
  if (t.top === 'double') { mirror(3, 5, 'shade'); mirror(2, 4, 'shade'); mirror(0, 3, 'glow'); mirror(1, 3, 'glow'); mirror(0, 2, 'glow'); mirror(1, 2, 'glow'); }
  if (t.top === 'dome') { for (let c = 5; c <= 7; c++) mirror(3, c, 'light'); mirror(2, 6, 'light'); mirror(2, 7, 'light'); }
  const eye = { dot: [[7, 5], [7, 6], [8, 5], [8, 6]], bar: [[8, 5], [8, 6]], happy: [[8, 4], [7, 5], [8, 6]], big: [[6, 5], [6, 6], [7, 5], [7, 6], [8, 5], [8, 6]], heart: [[7, 4], [7, 6], [8, 4], [8, 5], [8, 6], [9, 5]] }[t.eyes];
  for (const [r, c] of eye) mirror(r, c, 'glow');
  if (t.cheeks) mirror(10, 4, 'pink');
  const mouth = { smile: [[10, 6], [11, 7]], flat: [[10, 7]], o: [[10, 7], [11, 7]], none: [] }[t.mouth];
  for (const [r, c] of mouth) mirror(r, c, 'glow');
  return g.map((row, r) => row.map((v, c) => v ?? ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dr, dc]) => g[r + dr]?.[c + dc]) ? 'outline' : null)));
}

function PixelRobot({ t, color }: { t: RobotTraits; color: string }) {
  const pal: Record<Cell, string> = { body: color, shade: mix(color, BLACK, 0.35), light: mix(color, WHITE, 0.35), outline: mix(color, BLACK, 0.55), screen: SCREEN, glow: t.glow, pink: PINK };
  return (
    <svg viewBox="0 0 16 16" width="100%" height="100%" shapeRendering="crispEdges" aria-hidden>
      {pixelRobot(t).flatMap((row, r) => row.map((v, c) => v && <rect key={`${r}-${c}`} x={c} y={r} width={1} height={1} fill={pal[v]} />))}
    </svg>
  );
}

export function Robot({ seed, color, pixel }: { seed: string; color: string; pixel: boolean }) {
  const t = robotTraits(seed);
  return pixel ? <PixelRobot t={t} color={hex(color)} /> : <SmoothRobot t={t} color={hex(color)} />;
}
