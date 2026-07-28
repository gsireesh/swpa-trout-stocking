/**
 * Ground elevation lookups for points, in feet, cached per coordinate.
 *
 * Primary source is USGS 3DEP (`epqs.nationalmap.gov`), which serves 1-metre
 * resolution. Resolution matters more than you'd expect for streams: a 90 m DEM
 * averages the streambed together with the valley walls, and reads Deer Creek's
 * upper limit at 1,004 ft where 3DEP gives 930 ft. In a narrow valley the coarse
 * figure is systematically too high.
 *
 * 3DEP is one point per request, so Open-Meteo's batched 90 m DEM is the
 * fallback when 3DEP is unavailable — better than nothing, and flagged in the
 * returned source so callers can tell.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { CACHE_DIR, fetchWithRetry, sleep } from './fetchCache.ts';

const M_TO_FT = 3.280839895;

export type ElevationSource = '3dep' | 'dem90' | 'unavailable';

export interface ElevationPoint {
  lat: number;
  lon: number;
  ft: number | null;
  source: ElevationSource;
}

/** Coordinates are rounded to 5 dp (~1 m) so nearby lookups share a cache slot. */
const keyOf = (lat: number, lon: number) => `${lat.toFixed(5)},${lon.toFixed(5)}`;

const CACHE_FILE = join(CACHE_DIR, 'elevation.json');

type Cache = Record<string, { ft: number | null; source: ElevationSource }>;

async function loadCache(): Promise<Cache> {
  if (!existsSync(CACHE_FILE)) return {};
  try {
    return JSON.parse(await readFile(CACHE_FILE, 'utf8')) as Cache;
  } catch {
    return {};
  }
}

async function saveCache(cache: Cache) {
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(CACHE_FILE, JSON.stringify(cache), 'utf8');
}

async function fetch3dep(lat: number, lon: number): Promise<number | null> {
  const url =
    `https://epqs.nationalmap.gov/v1/json?x=${lon}&y=${lat}` +
    '&units=Feet&wkid=4326&includeDate=false';
  const body = await fetchWithRetry(url, { attempts: 2, delayMs: 500 });
  const json = JSON.parse(body) as { value?: number | string };
  const v = typeof json.value === 'string' ? Number(json.value) : json.value;
  // 3DEP returns a large negative sentinel outside its coverage.
  if (!Number.isFinite(v) || (v as number) < -1000 || (v as number) > 20000) return null;
  return Math.round(v as number);
}

/** Open-Meteo's 90 m DEM, up to 100 coordinates per request. */
async function fetchDem90(points: Array<{ lat: number; lon: number }>): Promise<Array<number | null>> {
  const url =
    'https://api.open-meteo.com/v1/elevation' +
    `?latitude=${points.map((p) => p.lat.toFixed(5)).join(',')}` +
    `&longitude=${points.map((p) => p.lon.toFixed(5)).join(',')}`;
  const json = JSON.parse(await fetchWithRetry(url)) as { elevation?: Array<number | null> };
  const out = json.elevation ?? [];
  return points.map((_, i) => {
    const m = out[i];
    return typeof m === 'number' && Number.isFinite(m) ? Math.round(m * M_TO_FT) : null;
  });
}

/**
 * Elevations in feet for a list of points, in the order given.
 *
 * Results are cached on disk by coordinate, so re-running any analysis is free
 * and the two services only ever see each distinct point once.
 */
export async function getElevationsFt(
  points: Array<{ lat: number; lon: number }>,
  opts: { label?: string; use3dep?: boolean } = {},
): Promise<ElevationPoint[]> {
  const use3dep = opts.use3dep ?? true;
  const cache = await loadCache();

  const needed = [...new Set(points.map((p) => keyOf(p.lat, p.lon)))].filter((k) => !(k in cache));
  if (needed.length) {
    console.log(
      `  elevation: ${points.length} points, ${needed.length} uncached${opts.label ? ` (${opts.label})` : ''}`,
    );
  }

  let done = 0;
  let failed3dep = 0;

  if (use3dep) {
    for (const k of needed) {
      const [lat, lon] = k.split(',').map(Number);
      try {
        const ft = await fetch3dep(lat, lon);
        cache[k] = { ft, source: ft === null ? 'unavailable' : '3dep' };
      } catch {
        failed3dep++;
        // Leave uncached so the DEM fallback below picks it up.
      }
      done++;
      if (done % 200 === 0) {
        console.log(`    ${done}/${needed.length}`);
        await saveCache(cache);
      }
      await sleep(220);
    }
  }

  // Anything 3DEP could not answer falls back to the batched 90 m DEM.
  const stillMissing = needed.filter((k) => !(k in cache));
  if (stillMissing.length) {
    console.log(`    ${stillMissing.length} via 90m DEM fallback (3DEP errors: ${failed3dep})`);
    for (let i = 0; i < stillMissing.length; i += 100) {
      const batch = stillMissing.slice(i, i + 100).map((k) => {
        const [lat, lon] = k.split(',').map(Number);
        return { lat, lon };
      });
      try {
        const fts = await fetchDem90(batch);
        batch.forEach((p, j) => {
          cache[keyOf(p.lat, p.lon)] = {
            ft: fts[j],
            source: fts[j] === null ? 'unavailable' : 'dem90',
          };
        });
      } catch {
        for (const p of batch) cache[keyOf(p.lat, p.lon)] = { ft: null, source: 'unavailable' };
      }
      await sleep(800);
    }
  }

  if (needed.length) await saveCache(cache);

  return points.map((p) => {
    const hit = cache[keyOf(p.lat, p.lon)];
    return {
      lat: p.lat,
      lon: p.lon,
      ft: hit?.ft ?? null,
      source: hit?.source ?? 'unavailable',
    };
  });
}

/** Evenly spaced sample points along a reach's longest path, endpoints included. */
export function samplePoints(
  paths: Array<Array<[number, number]>>,
  count: number,
): Array<{ lat: number; lon: number }> {
  const longest = paths.reduce<Array<[number, number]>>((a, b) => (b.length > a.length ? b : a), []);
  if (longest.length === 0) return [];
  if (longest.length <= count) return longest.map(([lat, lon]) => ({ lat, lon }));

  const out: Array<{ lat: number; lon: number }> = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.round((i * (longest.length - 1)) / (count - 1));
    out.push({ lat: longest[idx][0], lon: longest[idx][1] });
  }
  return out;
}
