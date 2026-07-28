import type { LatLng, Path, Section } from '../types.ts';

const EARTH_RADIUS_MI = 3958.7613;
const DEG = Math.PI / 180;

/** Great-circle distance in miles. */
export function haversineMiles(a: LatLng, b: LatLng): number {
  const [lat1, lon1] = a;
  const [lat2, lon2] = b;
  const dLat = (lat2 - lat1) * DEG;
  const dLon = (lon2 - lon1) * DEG;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_MI * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Distance from `p` to the closest point on segment `a`-`b`.
 *
 * Works in a local equirectangular projection centred on `p`: over the few
 * dozen miles that matter here the distortion is far below the precision of
 * the underlying stream geometry, and it avoids the cost of a proper geodesic
 * solve on every vertex of every section.
 */
function distanceToSegmentMiles(p: LatLng, a: LatLng, b: LatLng): number {
  const kLat = EARTH_RADIUS_MI * DEG;
  const kLon = kLat * Math.cos(p[0] * DEG);

  const px = 0;
  const py = 0;
  const ax = (a[1] - p[1]) * kLon;
  const ay = (a[0] - p[0]) * kLat;
  const bx = (b[1] - p[1]) * kLon;
  const by = (b[0] - p[0]) * kLat;

  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(ax - px, ay - py);

  // Projection parameter of p onto the segment, clamped to the segment.
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(ax + t * dx - px, ay + t * dy - py);
}

/**
 * Shortest distance in miles from `from` to any point along the section's
 * stream geometry — i.e. "how far to the nearest water I could fish", which is
 * what an angler actually wants, rather than distance to an arbitrary midpoint.
 * Falls back to the midpoint for sections with no polyline.
 */
export function distanceToSectionMiles(from: LatLng, section: Section): number {
  if (section.paths.length === 0) return haversineMiles(from, section.midpoint);

  let best = Infinity;
  for (const path of section.paths) {
    for (let i = 1; i < path.length; i++) {
      const d = distanceToSegmentMiles(from, path[i - 1], path[i]);
      if (d < best) best = d;
    }
  }
  return best;
}

/** Bounding box of a set of paths as `[[south, west], [north, east]]`. */
export function boundsOf(paths: Path[]): [LatLng, LatLng] | null {
  let s = Infinity;
  let w = Infinity;
  let n = -Infinity;
  let e = -Infinity;
  for (const path of paths) {
    for (const [lat, lon] of path) {
      if (lat < s) s = lat;
      if (lat > n) n = lat;
      if (lon < w) w = lon;
      if (lon > e) e = lon;
    }
  }
  return Number.isFinite(s) ? [[s, w], [n, e]] : null;
}
