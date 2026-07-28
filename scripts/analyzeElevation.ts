/**
 * Does altitude make a stream colder, and by how much?
 *
 * Three separate questions, which are easy to conflate:
 *
 *   1. Do higher streams actually run colder?  (the raw relationship)
 *   2. How much of that is just colder air at altitude?  (the lapse rate)
 *   3. Is there anything LEFT once the model already knows the local air
 *      temperature?  (i.e. would adding elevation as a term improve anything)
 *
 * Question 3 is the one that matters for the model. Open-Meteo already
 * downscales air temperature by elevation, and `Tgw` is derived from it, so the
 * altitude effect may already be baked in. If the residuals show no elevation
 * trend, elevation is redundant — not unimportant, just already accounted for.
 *
 *   npx tsx scripts/analyzeElevation.ts
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { CACHE_DIR, parseCsvRecords } from './lib/fetchCache.ts';
import { getElevationsFt } from './lib/elevation.ts';
import { isBigWater } from './lib/streams.ts';

const START_DATE = '2018-01-01';
const HALF_LIVES = [0, 1, 2, 3, 5, 7, 10, 14, 21];
const CELL = 0.1;
const MAX_PER_SITE_MONTH = 4;
const SUMMER = new Set(['06', '07', '08', '09']);
const NON_NATURAL =
  /lift station|outfall|effluent|wwtp|\bstp\b|sewage|treatment|discharge|\bamd\b|lagoon|tailrace|intake/i;

const M_PER_FT = 0.3048;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const cToF = (c: number) => (c * 9) / 5 + 32;
const cellOf = (lat: number, lon: number) =>
  `${(Math.round(lat / CELL) * CELL).toFixed(2)},${(Math.round(lon / CELL) * CELL).toFixed(2)}`;

/** Least-squares slope, intercept and Pearson r. */
function regress(x: number[], y: number[]) {
  const n = x.length;
  const mx = mean(x);
  const my = mean(y);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (x[i] - mx) * (y[i] - my);
    sxx += (x[i] - mx) ** 2;
    syy += (y[i] - my) ** 2;
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  return {
    slope,
    intercept: my - slope * mx,
    r: sxx === 0 || syy === 0 ? 0 : sxy / Math.sqrt(sxx * syy),
    n,
  };
}

function ewmaOf(values: number[], h: number): number[] {
  if (h <= 0) return values.slice();
  const alpha = 1 - Math.exp(-Math.LN2 / h);
  const out = new Array<number>(values.length);
  let acc = values[0];
  for (let i = 0; i < values.length; i++) {
    acc = alpha * values[i] + (1 - alpha) * acc;
    out[i] = acc;
  }
  return out;
}

interface Site { id: string; name: string; lat: number; lon: number; elevM: number | null }
interface Sample { siteId: string; date: string; tempC: number }
interface Cell { index: Map<string, number>; ewma: Map<number, number[]>; tgw: number; elevM: number | null }

function loadWqp() {
  const dir = join(CACHE_DIR, 'wqp');
  const sites = new Map<string, Site>();
  const raw: Sample[] = [];
  for (const f of readdirSync(dir)) {
    const recs = parseCsvRecords(readFileSync(join(dir, f), 'utf8'));
    if (f.startsWith('station-')) {
      for (const r of recs) {
        if (!/stream/i.test(r['MonitoringLocationTypeName'] ?? '')) continue;
        const name = r['MonitoringLocationName'] ?? '';
        if (NON_NATURAL.test(name)) continue;
        const lat = Number(r['LatitudeMeasure']);
        const lon = Number(r['LongitudeMeasure']);
        const id = r['MonitoringLocationIdentifier'];
        if (!id || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;

        // Station elevation is present for only ~40% of sites, in mixed units.
        const v = Number(r['VerticalMeasure/MeasureValue']);
        const unit = (r['VerticalMeasure/MeasureUnitCode'] ?? '').trim().toLowerCase();
        let elevM: number | null = null;
        if (Number.isFinite(v)) {
          if (unit === 'm' || unit === 'meters') elevM = v;
          else if (unit === 'ft' || unit === 'feet') elevM = v * M_PER_FT;
        }
        if (elevM !== null && (elevM < 100 || elevM > 1200)) elevM = null; // implausible for PA
        if (!sites.has(id)) sites.set(id, { id, name, lat, lon, elevM });
      }
    } else {
      for (const r of recs) {
        const unit = (r['ResultMeasure/MeasureUnitCode'] ?? '').trim();
        let t = Number(r['ResultMeasureValue']);
        if (!Number.isFinite(t)) continue;
        if (/^deg\s*F$/i.test(unit)) t = ((t - 32) * 5) / 9;
        else if (!/^(deg\s*)?C$/i.test(unit)) continue;
        if (t < 0 || t > 35) continue;
        const date = r['ActivityStartDate'];
        if (!date || date < START_DATE) continue;
        raw.push({ siteId: r['MonitoringLocationIdentifier'], date, tempC: t });
      }
    }
  }
  const buckets = new Map<string, Sample[]>();
  for (const s of raw) {
    if (!sites.has(s.siteId)) continue;
    const k = `${s.siteId}|${s.date.slice(0, 7)}`;
    const a = buckets.get(k);
    if (a) a.push(s);
    else buckets.set(k, [s]);
  }
  const samples: Sample[] = [];
  for (const g of buckets.values()) {
    if (g.length <= MAX_PER_SITE_MONTH) samples.push(...g);
    else {
      g.sort((a, b) => a.date.localeCompare(b.date));
      const step = g.length / MAX_PER_SITE_MONTH;
      for (let k = 0; k < MAX_PER_SITE_MONTH; k++) samples.push(g[Math.floor(k * step)]);
    }
  }
  return { sites, samples };
}

function loadCells(): Map<string, Cell> {
  const dir = join(CACHE_DIR, 'meteo');
  const out = new Map<string, Cell>();
  for (const f of readdirSync(dir)) {
    if (!f.startsWith('cell-')) continue;
    const loc = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    const dates: string[] = loc.daily.time;
    const rawv: Array<number | null> = loc.daily.temperature_2m_mean;
    const values: number[] = [];
    let last = rawv.find((v) => v !== null) ?? 10;
    for (const v of rawv) {
      last = v === null ? last : v;
      values.push(last);
    }
    out.set(cellOf(loc.latitude, loc.longitude), {
      index: new Map(dates.map((d, i) => [d, i])),
      ewma: new Map(HALF_LIVES.map((h) => [h, ewmaOf(values, h)])),
      tgw: mean(values),
      elevM: loc.elevation ?? null,
    });
  }
  return out;
}

/** Production fit, reproduced so residuals can be sliced by elevation. */
function fit(samples: Sample[], cell: Cell) {
  let best: { w: number; c: number; cSummer: number; h: number; rmse: number } | null = null;
  for (const h of HALF_LIVES) {
    const air = cell.ewma.get(h)!;
    const x: number[] = [];
    const y: number[] = [];
    for (const s of samples) {
      const k = cell.index.get(s.date);
      if (k === undefined) continue;
      x.push(air[k]);
      y.push(s.tempC);
    }
    if (x.length < 8) continue;
    const { slope } = regress(x, y);
    const w = Math.min(1, Math.max(0, 1 - slope));
    const mx = mean(x);
    const my = mean(y);
    const c = my - (w * cell.tgw + (1 - w) * mx);
    const resid = y.map((yy, i) => w * cell.tgw + (1 - w) * x[i] + c - yy);
    const r = Math.sqrt(mean(resid.map((e) => e * e)));

    const xs: number[] = [];
    const ys: number[] = [];
    for (const s of samples) {
      if (!SUMMER.has(s.date.slice(5, 7))) continue;
      const k = cell.index.get(s.date);
      if (k === undefined) continue;
      xs.push(air[k]);
      ys.push(s.tempC);
    }
    const cSummer = xs.length >= 4 ? mean(ys) - (w * cell.tgw + (1 - w) * mean(xs)) : c;
    if (!best || r < best.rmse) best = { w, c, cSummer, h, rmse: r };
  }
  return best;
}

async function main() {
  const { sites, samples } = loadWqp();
  const cells = loadCells();

  const bySite = new Map<string, Sample[]>();
  for (const s of samples) {
    const a = bySite.get(s.siteId);
    if (a) a.push(s);
    else bySite.set(s.siteId, [s]);
  }

  // Elevations come from USGS 3DEP, matching what the app stores per reach. The
  // 0.1deg weather grid was ~74 ft too high in narrow valleys, which would shift
  // the band boundaries relative to the reach figures they get compared against.
  const siteIds = [...bySite.keys()].filter((id) => sites.has(id));
  const siteElevs = await getElevationsFt(
    siteIds.map((id) => ({ lat: sites.get(id)!.lat, lon: sites.get(id)!.lon })),
    { label: `${siteIds.length} monitoring sites` },
  );
  const elevBysite = new Map(siteIds.map((id, i) => [id, siteElevs[i].ft]));

  interface Row {
    name: string;
    big: boolean;
    elevM: number;
    elevSource: 'station' | 'grid';
    summerMeanF: number;
    nSummer: number;
    tgwF: number;
    w: number | null;
    residF: number | null;
  }
  const rows: Row[] = [];

  for (const [id, ss] of bySite) {
    const site = sites.get(id);
    if (!site) continue;
    const cell = cells.get(cellOf(site.lat, site.lon));
    if (!cell) continue;

    const ft3dep = elevBysite.get(id);
    const elevM = ft3dep != null ? ft3dep * M_PER_FT : (site.elevM ?? cell.elevM);
    if (elevM === null || elevM === undefined) continue;

    const summer = ss.filter((s) => SUMMER.has(s.date.slice(5, 7)));
    if (summer.length < 4) continue;

    // Residual of the production model, summer only, at this site.
    let residF: number | null = null;
    let w: number | null = null;
    const months = new Set(ss.map((s) => s.date.slice(5, 7)));
    if (ss.length >= 8 && months.size >= 3) {
      const f = fit(ss, cell);
      if (f) {
        w = f.w;
        const errs: number[] = [];
        for (const s of summer) {
          const k = cell.index.get(s.date);
          if (k === undefined) continue;
          const air = cell.ewma.get(f.h)![k];
          errs.push((f.w * cell.tgw + (1 - f.w) * air + f.cSummer - s.tempC) * 1.8);
        }
        if (errs.length) residF = mean(errs);
      }
    }

    rows.push({
      name: site.name,
      big: isBigWater(site.name),
      elevM,
      elevSource: elevBysite.get(id) != null ? 'station' : 'grid',
      summerMeanF: cToF(mean(summer.map((s) => s.tempC))),
      nSummer: summer.length,
      tgwF: cToF(cell.tgw),
      w,
      residF,
    });
  }

  const ft = (m: number) => m / M_PER_FT;
  console.log('Altitude and stream temperature\n');
  console.log(`  ${rows.length} sites with >=4 summer samples and a known elevation`);
  console.log(
    `  elevation source: ${rows.filter((r) => r.elevSource === 'station').length} from USGS 3DEP, ` +
      `${rows.filter((r) => r.elevSource === 'grid').length} fallback`,
  );
  const elevs = rows.map((r) => ft(r.elevM));
  console.log(`  elevation range: ${Math.round(Math.min(...elevs))}-${Math.round(Math.max(...elevs))} ft\n`);

  // --- 1. Raw relationship ---
  console.log('1. Do higher streams run colder? (summer mean water temp vs elevation)');
  for (const [label, subset] of [
    ['all sites', rows],
    ['small creeks only', rows.filter((r) => !r.big)],
    ['rivers only', rows.filter((r) => r.big)],
  ] as const) {
    if (subset.length < 5) continue;
    const g = regress(subset.map((r) => ft(r.elevM)), subset.map((r) => r.summerMeanF));
    console.log(
      `   ${label.padEnd(20)} n=${String(g.n).padStart(4)}  ` +
        `${(g.slope * 1000).toFixed(2)} F per 1000 ft  r=${g.r.toFixed(2)}`,
    );
  }

  // --- 2. How much is just colder air? ---
  console.log('\n2. How much of that is simply colder air at altitude?');
  const air = regress(rows.map((r) => ft(r.elevM)), rows.map((r) => r.tgwF));
  console.log(
    `   mean annual AIR temp vs elevation:   ${(air.slope * 1000).toFixed(2)} F per 1000 ft  r=${air.r.toFixed(2)}`,
  );
  const water = regress(rows.map((r) => ft(r.elevM)), rows.map((r) => r.summerMeanF));
  console.log(
    `   summer WATER temp vs elevation:      ${(water.slope * 1000).toFixed(2)} F per 1000 ft  r=${water.r.toFixed(2)}`,
  );
  console.log(
    `   -> water cools ${(water.slope / (air.slope || 1)).toFixed(1)}x as fast with altitude as the annual air mean does`,
  );

  // --- 3. Anything left after the model? ---
  console.log('\n3. Residual model bias vs elevation (the question that matters)');
  const withResid = rows.filter((r) => r.residF !== null);
  if (withResid.length >= 5) {
    const res = regress(withResid.map((r) => ft(r.elevM)), withResid.map((r) => r.residF!));
    console.log(
      `   summer bias vs elevation: ${(res.slope * 1000).toFixed(2)} F per 1000 ft  ` +
        `r=${res.r.toFixed(2)}  n=${res.n}`,
    );
    const small = withResid.filter((r) => !r.big);
    if (small.length >= 5) {
      const rs = regress(small.map((r) => ft(r.elevM)), small.map((r) => r.residF!));
      console.log(
        `   small creeks only:        ${(rs.slope * 1000).toFixed(2)} F per 1000 ft  ` +
          `r=${rs.r.toFixed(2)}  n=${rs.n}`,
      );
    }
    console.log(
      '   (a slope near zero means the model already captures altitude via local air temperature)',
    );
  }

  // --- 4. Are high streams more groundwater-buffered? ---
  const withW = rows.filter((r) => r.w !== null);
  if (withW.length >= 5) {
    const g = regress(withW.map((r) => ft(r.elevM)), withW.map((r) => r.w!));
    console.log('\n4. Groundwater weight w vs elevation');
    console.log(`   ${(g.slope * 1000).toFixed(3)} per 1000 ft  r=${g.r.toFixed(2)}  n=${g.n}`);
  }

  // --- 5. Banded view ---
  console.log('\n5. Summer mean water temperature by elevation band');
  const bands: Array<[string, (f: number) => boolean]> = [
    ['<1000 ft', (f) => f < 1000],
    ['1000-1500', (f) => f >= 1000 && f < 1500],
    ['1500-2000', (f) => f >= 1500 && f < 2000],
    ['2000+ ft', (f) => f >= 2000],
  ];
  for (const [label, test] of bands) {
    const g = rows.filter((r) => test(ft(r.elevM)));
    if (!g.length) {
      console.log(`   ${label.padEnd(11)} (none)`);
      continue;
    }
    const small = g.filter((r) => !r.big);
    console.log(
      `   ${label.padEnd(11)} sites=${String(g.length).padStart(3)}  ` +
        `summer water ${mean(g.map((r) => r.summerMeanF)).toFixed(1)}F  ` +
        `annual air ${mean(g.map((r) => r.tgwF)).toFixed(1)}F` +
        (small.length ? `   (small creeks only: ${mean(small.map((r) => r.summerMeanF)).toFixed(1)}F, n=${small.length})` : ''),
    );
  }

  console.log(
    '\nCaveat: 0.1deg grid cells average over real relief, and elevation is confounded\n' +
      'with stream size and forest cover — headwaters are high, small and shaded at once.\n' +
      'These slopes are associations, not isolated causal effects of altitude.',
  );
}

main().catch((e) => { console.error(e); process.exit(1); });
