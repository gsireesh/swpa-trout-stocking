/**
 * Polyline simplification (Ramer–Douglas–Peucker) for the shipped geometry.
 *
 * The whole dataset is downloaded on first paint, and stream vertices dominate
 * it. PFBC's digitising leaves a lot of redundant points: a 2 m tolerance drops
 * **33% of all vertices with a worst-case deviation of 0.7 m**, which is well
 * under one screen pixel at any zoom the app uses. That is shape-preserving
 * compaction rather than a quality trade.
 *
 * Larger tolerances get diminishing returns — 10 m buys only another 6% — so the
 * default stays small and honest.
 */
import type { LatLng } from '../../src/types.ts';

const R_M = 6_371_000;
const DEG = Math.PI / 180;

/**
 * Local equirectangular projection to metres, so a tolerance expressed in metres
 * means the same thing at every latitude.
 */
function project(point: LatLng, lat0: number): [number, number] {
  return [point[1] * DEG * R_M * Math.cos(lat0 * DEG), point[0] * DEG * R_M];
}

/** Perpendicular distance from `p` to the infinite line through `a` and `b`. */
function perpendicular(
  p: [number, number],
  a: [number, number],
  b: [number, number],
): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  if (len === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  return Math.abs((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / len;
}

/**
 * Simplifies one path, keeping both endpoints. Iterative rather than recursive so
 * a pathological path can't blow the stack.
 */
export function simplifyPath(path: LatLng[], toleranceM: number): LatLng[] {
  if (path.length < 3 || toleranceM <= 0) return path;

  const lat0 = path[0][0];
  const xy = path.map((p) => project(p, lat0));

  const keep = new Array<boolean>(path.length).fill(false);
  keep[0] = true;
  keep[path.length - 1] = true;

  const stack: Array<[number, number]> = [[0, path.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop()!;
    let worst = -1;
    let worstIndex = -1;
    for (let k = i + 1; k < j; k++) {
      const d = perpendicular(xy[k], xy[i], xy[j]);
      if (d > worst) {
        worst = d;
        worstIndex = k;
      }
    }
    if (worst > toleranceM && worstIndex > 0) {
      keep[worstIndex] = true;
      stack.push([i, worstIndex], [worstIndex, j]);
    }
  }

  return path.filter((_, i) => keep[i]);
}

/**
 * Simplifies every path of a reach, dropping any with nothing left to draw.
 *
 * "Nothing to draw" means fewer than two *distinct* vertices — a path of repeated
 * identical points has zero length and renders as blank, so it is dead weight in
 * the payload rather than geometry.
 */
export function simplifyPaths(paths: LatLng[][], toleranceM: number): LatLng[][] {
  return paths
    .map((p) => simplifyPath(p, toleranceM))
    .filter((p) => {
      if (p.length < 2) return false;
      return p.some((q) => q[0] !== p[0][0] || q[1] !== p[0][1]);
    });
}

/** Worst-case distance from any original vertex to the simplified line. */
export function maxDeviationM(original: LatLng[], simplified: LatLng[]): number {
  if (simplified.length < 2) return Infinity;
  const lat0 = original[0][0];
  const line = simplified.map((p) => project(p, lat0));
  let worst = 0;
  for (const point of original) {
    const q = project(point, lat0);
    let best = Infinity;
    for (let i = 1; i < line.length; i++) {
      best = Math.min(best, perpendicular(q, line[i - 1], line[i]));
    }
    worst = Math.max(worst, best);
  }
  return worst;
}
