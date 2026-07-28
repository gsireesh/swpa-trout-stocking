/**
 * Matching a monitoring site to a stream reach, without NHD network tracing.
 *
 * Proximity alone is not enough: a Water Quality Portal site 1.8 miles from
 * Cowanshannock Creek turned out to be on the Allegheny River, and using it
 * assigned big-river thermal behaviour to a small stocked creek. The name is the
 * only trustworthy signal that a sample came from *this* water.
 */
import type { LatLng } from '../../src/types.ts';

const R_MI = 3958.76;
const DEG = Math.PI / 180;

export function haversineMiles(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const dLat = (bLat - aLat) * DEG;
  const dLon = (bLon - aLon) * DEG;
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(aLat * DEG) * Math.cos(bLat * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * R_MI * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Distance from a point to a reach's polyline, in miles. Measuring only to the
 * endpoints and midpoint badly misjudges long or sinuous reaches — a site can
 * sit on the bank yet be miles from all three.
 */
export function distanceToPaths(paths: LatLng[][], lat: number, lon: number): number {
  const kLat = R_MI * DEG;
  const kLon = kLat * Math.cos(lat * DEG);
  let best = Infinity;
  for (const path of paths) {
    for (let i = 1; i < path.length; i++) {
      const ax = (path[i - 1][1] - lon) * kLon;
      const ay = (path[i - 1][0] - lat) * kLat;
      const bx = (path[i][1] - lon) * kLon;
      const by = (path[i][0] - lat) * kLat;
      const dx = bx - ax;
      const dy = by - ay;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, (-ax * dx - ay * dy) / lenSq));
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best) best = d;
    }
  }
  return best;
}

const STOP_WORDS = new Set([
  'creek', 'run', 'river', 'branch', 'fork', 'brook', 'north', 'south', 'east', 'west',
  'little', 'big', 'upper', 'lower', 'middle', 'unt', 'trib', 'tributary', 'the', 'of',
  'at', 'near', 'above', 'below', 'ab', 'bl', 'nr', 'mouth', 'bridge', 'road', 'rd',
]);

/** Distinctive words of a water name: "North Fork Pine Creek" -> ["pine"]. */
export function distinctiveWords(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));
}

/** Whether a site name refers to the same named water as `water`. */
export function sameStream(siteName: string, water: string): boolean {
  const a = distinctiveWords(water);
  const b = distinctiveWords(siteName);
  if (a.length === 0 || b.length === 0) return false;
  return a.every((w) => b.includes(w)) || (a.length === 1 && b.includes(a[0]));
}

/**
 * Crude size class. Lending the Allegheny River's thermal behaviour to a small
 * stocked creek is the worst failure mode available here, and stream order isn't
 * obtainable without NHD, so the name has to carry it. Shared with the app,
 * which uses the same distinction to decide whether the elevation bands apply.
 */
export { isBigWater } from '../../src/lib/elevation.ts';
