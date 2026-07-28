/**
 * Calibrates a water-temperature model for every stocked reach, offline.
 *
 * The problem: real-time water temperature exists for ~10% of stocked reaches.
 * Historical water temperature exists for ~95% of them, via the Water Quality
 * Portal's discrete grab samples (1,800+ stream sites in the region, each sample
 * timestamped). So we learn each creek's thermal behaviour from history, and
 * drive it at runtime with cheap weather.
 *
 * The model, per site:
 *
 *     Tw  =  w · Tgw  +  (1 − w) · EWMA_h(Tair)  +  c
 *
 *   Tgw  climatological mean annual air temperature — a standard proxy for
 *        shallow groundwater / baseflow temperature. Computed offline, shipped.
 *   EWMA_h  exponentially weighted mean of daily mean air temp, half-life h days.
 *        Small streams respond in a few days; bigger water lags longer.
 *   w    groundwater weight in [0,1]. A spring-fed creek sits near Tgw and barely
 *        moves; a shallow runoff creek tracks the air. This is the parameter that
 *        carries a stream's thermal personality, and being physically bounded it
 *        transfers between sites in a way a raw regression intercept does not.
 *
 * Only `temperature_2m` is used, deliberately: the ERA5 archive and the forecast
 * API name their soil-temperature layers differently, so calibrating on one and
 * predicting with the other would bake in a bias we could not validate.
 *
 *   npx tsx scripts/calibrate.ts
 *   npx tsx scripts/calibrate.ts -- --refresh
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CACHE_DIR, cachedFetch, fetchWithRetry, parseCsvRecords, sleep } from './lib/fetchCache.ts';
import { COUNTY_WHITELIST } from '../src/config.ts';
import type { Dataset, LatLng } from '../src/types.ts';
import { existsSync, readFileSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const OUT_FILE = join(ROOT, 'public', 'data', 'thermal.json');

const REFRESH = process.argv.includes('--refresh');

// --- tunables --------------------------------------------------------------

const START_DATE = '2018-01-01';
/** ERA5 reanalysis lags real time by ~5 days. */
const END_DATE = (() => {
  const d = new Date(Date.now() - 6 * 86_400_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();

/** Below this, a site can't support its own fit and falls back to a neighbour. */
const MIN_SAMPLES = 8;
/** Half-lives searched, in days. 0 = same-day air temp, no memory. */
const HALF_LIVES = [0, 1, 2, 3, 5, 7, 10, 14, 21];
/** ERA5-Land native resolution is 0.1°, so finer cells would be false precision. */
const CELL = 0.1;
/** Plausible stream temperatures; anything outside is a unit or transcription error. */
const MIN_C = 0;
const MAX_C = 35;

/**
 * Monitoring points that aren't natural stream water. WQP types them as
 * "Stream", but a sewage lift station or a mine outfall is thermally decoupled
 * from the weather and has no business calibrating a trout stream.
 */
const NON_NATURAL_SITE =
  /lift station|outfall|effluent|wwtp|\bstp\b|sewage|treatment|discharge|\bamd\b|lagoon|tailrace|intake/i;

/**
 * Cap on samples per site per calendar month.
 *
 * Without this, 14 continuous loggers — all from a single acid-mine-drainage
 * study in one watershed — supply 73% of all samples and dominate both the fit
 * and every pooled metric. Capping keeps their information while restoring one
 * site, one vote.
 */
const MAX_PER_SITE_MONTH = 4;

/** A site this close to the channel is almost certainly on it. */
const ON_CHANNEL_MI = 0.25;
/** Effective-distance penalty for borrowing across a size class (river vs creek). */
const DONOR_CLASS_PENALTY_MI = 15;
/** Beyond this effective distance, fall back to the regional model instead. */
const DONOR_MAX_MI = 12;

const C_TO_F = (c: number) => (c * 9) / 5 + 32;

/**
 * Uncertainty actually shipped to the UI, °F.
 *
 * These are NOT the cross-validation numbers from this script — those share the
 * Water Quality Portal's sampling biases and flattered the borrowed-donor tier
 * badly (3.5 °F predicted vs 7.3 °F measured). They come from
 * `scripts/validateGauges.ts`, which tests against independent USGS daily
 * maxima over eight summers. Re-run that script and update these whenever the
 * model changes.
 */
const MEASURED_UNCERTAINTY_F = {
  'own-history': 3.0,
  'nearest-site': 7.3,
  // Only one gauge fell in this tier, so it inherits the borrowed-donor band
  // rather than its own optimistic-looking 4.2 °F.
  regional: 7.5,
} as const;

/** Above this, releasing a trout starts killing it. The decision the app exists to inform. */
const STRESS_F = 68;

const PA_COUNTY_FIPS: Record<string, string> = {
  Adams: '001', Allegheny: '003', Armstrong: '005', Beaver: '007', Bedford: '009',
  Berks: '011', Blair: '013', Bradford: '015', Bucks: '017', Butler: '019',
  Cambria: '021', Cameron: '023', Carbon: '025', Centre: '027', Chester: '029',
  Clarion: '031', Clearfield: '033', Clinton: '035', Columbia: '037', Crawford: '039',
  Cumberland: '041', Dauphin: '043', Delaware: '045', Elk: '047', Erie: '049',
  Fayette: '051', Forest: '053', Franklin: '055', Fulton: '057', Greene: '059',
  Huntingdon: '061', Indiana: '063', Jefferson: '065', Juniata: '067', Lackawanna: '069',
  Lancaster: '071', Lawrence: '073', Lebanon: '075', Lehigh: '077', Luzerne: '079',
  Lycoming: '081', McKean: '083', Mercer: '085', Mifflin: '087', Monroe: '089',
  Montgomery: '091', Montour: '093', Northampton: '095', Northumberland: '097',
  Perry: '099', Philadelphia: '101', Pike: '103', Potter: '105', Schuylkill: '107',
  Snyder: '109', Somerset: '111', Sullivan: '113', Susquehanna: '115', Tioga: '117',
  Union: '119', Venango: '121', Warren: '123', Washington: '125', Wayne: '127',
  Westmoreland: '129', Wyoming: '131', York: '133',
};

// --- types -----------------------------------------------------------------

interface Site {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

interface Sample {
  siteId: string;
  /** ISO date. */
  date: string;
  /** Hour of day 0-23, or null when unrecorded. */
  hour: number | null;
  tempC: number;
}

interface Fit {
  /** Groundwater weight, [0,1]. */
  w: number;
  /** Residual offset in °C after the two endpoints are accounted for. */
  c: number;
  /** Summer-only offset in °C; a single linear fit underpredicts warm months. */
  cSummer: number;
  /** Air-temperature memory, days. */
  halfLife: number;
  /** Climatological mean annual air temp at the site, °C. */
  tgw: number;
  n: number;
  rmseC: number;
  r2: number;
}

// --- small stats -----------------------------------------------------------

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

function linreg(x: number[], y: number[]) {
  const n = x.length;
  const mx = mean(x);
  const my = mean(y);
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (x[i] - mx) * (y[i] - my);
    sxx += (x[i] - mx) ** 2;
  }
  const b = sxx === 0 ? 0 : sxy / sxx;
  const a = my - b * mx;

  let ssRes = 0;
  let ssTot = 0;
  for (let i = 0; i < n; i++) {
    ssRes += (y[i] - (a + b * x[i])) ** 2;
    ssTot += (y[i] - my) ** 2;
  }
  return { a, b, rmse: Math.sqrt(ssRes / n), r2: ssTot === 0 ? 0 : 1 - ssRes / ssTot, n };
}

function rmse(residuals: number[]) {
  return Math.sqrt(mean(residuals.map((r) => r * r)));
}

function quantile(xs: number[], q: number) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))];
}

const R_MI = 3958.76;
const DEG = Math.PI / 180;
function haversine(aLat: number, aLon: number, bLat: number, bLon: number) {
  const dLat = (bLat - aLat) * DEG;
  const dLon = (bLon - aLon) * DEG;
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(aLat * DEG) * Math.cos(bLat * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * R_MI * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Distance from a point to the reach's actual polyline, in miles.
 *
 * Measuring to just the endpoints and midpoint badly misjudges long or sinuous
 * reaches — a site can sit on the bank yet be miles from all three.
 */
function distanceToReach(paths: LatLng[][], lat: number, lon: number): number {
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
  'little', 'big', 'upper', 'lower', 'middle', 'unt', 'trib', 'tributary', 'the', 'of', 'at',
]);

/** Distinctive words of a water name, e.g. "North Fork Pine Creek" -> ["pine"]. */
function distinctiveWords(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));
}

/**
 * Whether a monitoring site sits on the same named water as the reach. Without
 * NHD network tracing this is the only trustworthy signal that a sample actually
 * came from this stream rather than a neighbouring one.
 */
function sameStream(siteName: string, water: string): boolean {
  const a = distinctiveWords(water);
  const b = distinctiveWords(siteName);
  if (a.length === 0 || b.length === 0) return false;
  return a.every((w) => b.includes(w)) || a.some((w) => b.includes(w) && a.length === 1);
}

/**
 * Crude size class. Borrowing the Allegheny River's thermal behaviour for a
 * small stocked creek is the single worst failure mode here, and stream-order
 * data isn't available without NHD, so the name has to carry it.
 */
const isBigWater = (name: string) => /\briver\b|\blake\b|\breservoir\b/i.test(name);

// --- stage 1: Water Quality Portal ----------------------------------------

const countyCodes = () => {
  const names = COUNTY_WHITELIST.length ? COUNTY_WHITELIST : Object.keys(PA_COUNTY_FIPS);
  return names.map((n) => ({ name: n, fips: PA_COUNTY_FIPS[n] })).filter((c) => c.fips);
};

async function fetchSitesAndSamples() {
  const counties = countyCodes();
  const sites = new Map<string, Site>();
  const samples: Sample[] = [];
  let fetched = 0;

  for (const [i, county] of counties.entries()) {
    const base = 'https://www.waterqualitydata.us/data';
    const q = (extra: string) =>
      `${base}/${extra}&countycode=US:42:${county.fips}` +
      `&characteristicName=Temperature%2C%20water&mimeType=csv&zip=no`;

    // Stations carry the coordinates and the site type; results carry the values.
    const st = await cachedFetch(`wqp/station-${county.fips}.csv`, q('Station/search?'), {
      refresh: REFRESH,
    });
    if (!st.cached) fetched++;
    for (const r of parseCsvRecords(st.body)) {
      const type = r['MonitoringLocationTypeName'] ?? '';
      if (!/stream/i.test(type)) continue; // drop wells, lakes, mine discharges
      const name = r['MonitoringLocationName'] ?? '';
      if (NON_NATURAL_SITE.test(name)) continue;
      const lat = Number(r['LatitudeMeasure']);
      const lon = Number(r['LongitudeMeasure']);
      const id = r['MonitoringLocationIdentifier'];
      if (!id || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (!sites.has(id)) sites.set(id, { id, name, lat, lon });
    }

    const res = await cachedFetch(
      `wqp/result-${county.fips}.csv`,
      q(`Result/search?dataProfile=resultPhysChem&startDateLo=${START_DATE.slice(5, 7)}-${START_DATE.slice(8, 10)}-${START_DATE.slice(0, 4)}`),
      { refresh: REFRESH },
    );
    if (!res.cached) fetched++;
    for (const r of parseCsvRecords(res.body)) {
      const unit = (r['ResultMeasure/MeasureUnitCode'] ?? '').trim();
      const raw = r['ResultMeasureValue'];
      if (!raw) continue;
      let tempC = Number(raw);
      if (!Number.isFinite(tempC)) continue;
      if (/^deg\s*F$/i.test(unit)) tempC = ((tempC - 32) * 5) / 9;
      else if (!/^(deg\s*)?C$/i.test(unit)) continue; // unknown unit, skip
      if (tempC < MIN_C || tempC > MAX_C) continue;

      const date = r['ActivityStartDate'];
      if (!date || date < START_DATE || date > END_DATE) continue;
      const hm = (r['ActivityStartTime/Time'] ?? '').match(/^(\d{1,2}):/);

      samples.push({
        siteId: r['MonitoringLocationIdentifier'],
        date,
        hour: hm ? Number(hm[1]) : null,
        tempC,
      });
    }

    if ((i + 1) % 4 === 0 || i === counties.length - 1) {
      console.log(`  ${i + 1}/${counties.length} counties (${sites.size} stream sites so far)`);
    }
    if (!st.cached || !res.cached) await sleep(1000);
  }

  // Keep only samples whose site we have coordinates for.
  const kept = samples.filter((s) => sites.has(s.siteId));

  // Thin each site to at most MAX_PER_SITE_MONTH readings per calendar month,
  // spread evenly through the month, so continuous loggers stop outvoting the
  // hundreds of sites with a handful of grab samples each.
  const buckets = new Map<string, Sample[]>();
  for (const s of kept) {
    const key = `${s.siteId}|${s.date.slice(0, 7)}`;
    const a = buckets.get(key);
    if (a) a.push(s);
    else buckets.set(key, [s]);
  }
  const thinned: Sample[] = [];
  for (const group of buckets.values()) {
    if (group.length <= MAX_PER_SITE_MONTH) {
      thinned.push(...group);
      continue;
    }
    group.sort((a, b) => a.date.localeCompare(b.date) || (a.hour ?? 0) - (b.hour ?? 0));
    const step = group.length / MAX_PER_SITE_MONTH;
    for (let k = 0; k < MAX_PER_SITE_MONTH; k++) thinned.push(group[Math.floor(k * step)]);
  }

  console.log(`  ${fetched} requests made (rest cached)`);
  console.log(`  ${sites.size} natural stream sites`);
  console.log(`  ${kept.length} raw samples -> ${thinned.length} after capping per site-month`);
  return { sites, samples: thinned };
}

// --- stage 2: Open-Meteo archive ------------------------------------------

interface CellSeries {
  dates: string[];
  mean: number[];
  /** date -> index, for lookups. */
  index: Map<string, number>;
  /** Climatological mean annual air temp, °C. */
  tgw: number;
  elevation: number | null;
  /** EWMA of daily mean air temp, by half-life. */
  ewma: Map<number, number[]>;
}

function cellOf(lat: number, lon: number) {
  const cLat = Math.round(lat / CELL) * CELL;
  const cLon = Math.round(lon / CELL) * CELL;
  return { key: `${cLat.toFixed(2)},${cLon.toFixed(2)}`, lat: cLat, lon: cLon };
}

/** EWMA with the given half-life in days, over a daily series. */
function ewmaOf(values: number[], halfLifeDays: number): number[] {
  if (halfLifeDays <= 0) return values.slice();
  const alpha = 1 - Math.exp(-Math.LN2 / halfLifeDays);
  const out = new Array<number>(values.length);
  let acc = values[0];
  for (let i = 0; i < values.length; i++) {
    acc = alpha * values[i] + (1 - alpha) * acc;
    out[i] = acc;
  }
  return out;
}

/** Builds a CellSeries from one Open-Meteo location payload. */
function toSeries(loc: {
  daily: { time: string[]; temperature_2m_mean: Array<number | null> };
  elevation?: number;
}): CellSeries {
  const dates = loc.daily.time;
  const raw = loc.daily.temperature_2m_mean;
  // Carry the previous value across the occasional ERA5 gap.
  const values: number[] = [];
  let last = raw.find((v) => v !== null) ?? 10;
  for (const v of raw) {
    last = v === null ? last : v;
    values.push(last);
  }
  return {
    dates,
    mean: values,
    index: new Map(dates.map((d, k) => [d, k])),
    tgw: mean(values),
    elevation: loc.elevation ?? null,
    ewma: new Map(HALF_LIVES.map((h) => [h, ewmaOf(values, h)])),
  };
}

/**
 * Daily air temperature per grid cell.
 *
 * Cached one file per cell rather than per request, so changing the batch size
 * doesn't invalidate the cache — and only the genuinely missing cells are ever
 * fetched. Open-Meteo's quota is weighted by locations x days x variables, so a
 * wide batch over 8 years trips the rate limit even at a tiny request count.
 */
async function fetchCells(cells: Array<{ key: string; lat: number; lon: number }>) {
  const series = new Map<string, CellSeries>();
  const cellFile = (key: string) =>
    `meteo/cell-${START_DATE}_${END_DATE}-${key.replace(/[,.]/g, '_')}.json`;

  const missing: typeof cells = [];
  for (const c of cells) {
    const path = join(CACHE_DIR, cellFile(c.key));
    if (!REFRESH && existsSync(path)) {
      series.set(c.key, toSeries(JSON.parse(readFileSync(path, 'utf8'))));
    } else missing.push(c);
  }
  console.log(`  ${series.size} cells cached, ${missing.length} to fetch`);

  const BATCH = 5;
  for (let i = 0; i < missing.length; i += BATCH) {
    const batch = missing.slice(i, i + BATCH);
    const url =
      'https://archive-api.open-meteo.com/v1/archive' +
      `?latitude=${batch.map((c) => c.lat.toFixed(2)).join(',')}` +
      `&longitude=${batch.map((c) => c.lon.toFixed(2)).join(',')}` +
      `&start_date=${START_DATE}&end_date=${END_DATE}` +
      '&daily=temperature_2m_mean&timezone=America%2FNew_York';

    const body = await fetchWithRetry(url);
    const parsed = JSON.parse(body);
    const locs: any[] = Array.isArray(parsed) ? parsed : [parsed];
    if (locs.length !== batch.length) {
      throw new Error(`archive returned ${locs.length} locations for ${batch.length} requested`);
    }

    await mkdir(join(CACHE_DIR, 'meteo'), { recursive: true });
    for (const [j, loc] of locs.entries()) {
      await writeFile(join(CACHE_DIR, cellFile(batch[j].key)), JSON.stringify(loc), 'utf8');
      series.set(batch[j].key, toSeries(loc));
    }

    console.log(`  fetched ${Math.min(i + BATCH, missing.length)}/${missing.length}`);
    if (i + BATCH < missing.length) await sleep(2500);
  }
  return series;
}

// --- stage 3: fit ---------------------------------------------------------

interface SiteData {
  site: Site;
  cell: string;
  samples: Sample[];
}

/** Fits the model for one site's samples, searching half-lives. */
function fitSite(sd: SiteData, cells: Map<string, CellSeries>): Fit | null {
  const cs = cells.get(sd.cell);
  if (!cs) return null;

  let best: Fit | null = null;
  for (const h of HALF_LIVES) {
    const air = cs.ewma.get(h)!;
    const x: number[] = [];
    const y: number[] = [];
    for (const s of sd.samples) {
      const k = cs.index.get(s.date);
      if (k === undefined) continue;
      x.push(air[k]);
      y.push(s.tempC);
    }
    if (x.length < MIN_SAMPLES) continue;

    const { b } = linreg(x, y);
    // Slopes below 0 or above 1 are nonphysical (water can't respond to air more
    // than 1:1), so w is clamped. The offset must then be re-derived from the
    // training mean rather than the unclamped intercept — otherwise a clamped
    // slope keeps an intercept fitted for a steeper line and the model predicts
    // wildly cold at high air temperatures.
    const w = Math.min(1, Math.max(0, 1 - b));
    const mx = mean(x);
    const my = mean(y);
    const c = my - (w * cs.tgw + (1 - w) * mx);

    // Score the model we will actually ship, not the unconstrained fit.
    const resid = y.map((yy, i) => w * cs.tgw + (1 - w) * x[i] + c - yy);
    const r = rmse(resid);
    const ssTot = mean(y.map((yy) => (yy - my) ** 2));
    const r2 = ssTot === 0 ? 0 : 1 - (r * r) / ssTot;

    if (!best || r < best.rmseC) {
      // Re-level using only the warm months. Fitting one straight line across
      // all seasons underpredicts summer, because the true air/water
      // relationship flattens at both extremes.
      const xs: number[] = [];
      const ys: number[] = [];
      for (const smp of sd.samples) {
        if (!SUMMER_MONTHS.has(smp.date.slice(5, 7))) continue;
        const k = cs.index.get(smp.date);
        if (k === undefined) continue;
        xs.push(air[k]);
        ys.push(smp.tempC);
      }
      const cSummer =
        xs.length >= 4 ? mean(ys) - (w * cs.tgw + (1 - w) * mean(xs)) : c;
      best = { w, c, cSummer, halfLife: h, tgw: cs.tgw, n: x.length, rmseC: r, r2 };
    }
  }
  return best;
}

const SUMMER_MONTHS = new Set(['06', '07', '08', '09']);

/** Predicts water temp °C from a fit and an EWMA air temperature. */
const predict = (f: Fit, airEwmaC: number) => f.w * f.tgw + (1 - f.w) * airEwmaC + f.c;

function airFor(cs: CellSeries, date: string, halfLife: number): number | null {
  const k = cs.index.get(date);
  if (k === undefined) return null;
  return cs.ewma.get(halfLife)![k];
}

// --- stage 4: validation --------------------------------------------------

/** A prediction paired with its truth, tagged so metrics can be grouped. */
interface Pair {
  obsC: number;
  predC: number;
  month: string;
  siteId: string;
}

interface Eval {
  label: string;
  residualsF: number[];
  /** RMSE computed per site, then summarised — so 20 continuous loggers with
   *  thousands of readings can't drown out 136 sites with a dozen each. */
  perSiteRmseF: number[];
  /** Observed above / predicted above the stress threshold. */
  confusion: { tp: number; fp: number; tn: number; fn: number };
}

function evaluate(label: string, pairs: Pair[]): Eval {
  const residualsF = pairs.map((p) => C_TO_F(p.predC) - C_TO_F(p.obsC));
  const confusion = { tp: 0, fp: 0, tn: 0, fn: 0 };
  for (const p of pairs) {
    const obs = C_TO_F(p.obsC) > STRESS_F;
    const pred = C_TO_F(p.predC) > STRESS_F;
    if (obs && pred) confusion.tp++;
    else if (!obs && pred) confusion.fp++;
    else if (!obs && !pred) confusion.tn++;
    else confusion.fn++;
  }

  const bySite = new Map<string, number[]>();
  pairs.forEach((p, i) => {
    const a = bySite.get(p.siteId);
    if (a) a.push(residualsF[i]);
    else bySite.set(p.siteId, [residualsF[i]]);
  });
  const perSiteRmseF = [...bySite.values()].filter((v) => v.length >= 4).map(rmse);

  return { label, residualsF, perSiteRmseF, confusion };
}

function report(e: Eval) {
  const r = e.residualsF;
  if (r.length === 0) {
    console.log(`  ${e.label.padEnd(34)} (no data)`);
    return;
  }
  const abs = r.map(Math.abs);
  const { tp, fp, tn, fn } = e.confusion;
  const acc = ((tp + tn) / (tp + fp + tn + fn)) * 100;
  const ps = e.perSiteRmseF;
  const perSite = ps.length
    ? `perSite med ${quantile(ps, 0.5).toFixed(1)}F p90 ${quantile(ps, 0.9).toFixed(1)}F`
    : 'perSite n/a';
  console.log(
    `  ${e.label.padEnd(34)} n=${String(r.length).padStart(6)}  ` +
      `RMSE ${rmse(r).toFixed(2)}F  bias ${(mean(r) >= 0 ? '+' : '') + mean(r).toFixed(2)}F  ` +
      `p90|err| ${quantile(abs, 0.9).toFixed(1)}F  ` +
      `${perSite}  ${STRESS_F}F-call ${acc.toFixed(0)}%`,
  );
}

// --- main ----------------------------------------------------------------

async function main() {
  console.log('Water temperature calibration');
  console.log(`  window: ${START_DATE} .. ${END_DATE}`);
  console.log(`  counties: ${COUNTY_WHITELIST.length || 'ALL'}`);

  console.log('\n[1/5] Water Quality Portal: sites and historical samples…');
  const { sites, samples } = await fetchSitesAndSamples();

  // Group samples by site, keep sites with enough to fit.
  const bySite = new Map<string, Sample[]>();
  for (const s of samples) {
    const arr = bySite.get(s.siteId);
    if (arr) arr.push(s);
    else bySite.set(s.siteId, [s]);
  }
  const siteData: SiteData[] = [];
  for (const [id, ss] of bySite) {
    const site = sites.get(id)!;
    if (ss.length < MIN_SAMPLES) continue;
    // Require spread across months, or the fit is just one season's offset.
    const months = new Set(ss.map((s) => s.date.slice(5, 7)));
    if (months.size < 3) continue;
    siteData.push({ site, cell: cellOf(site.lat, site.lon).key, samples: ss });
  }
  console.log(
    `  ${bySite.size} sites with samples; ${siteData.length} have >=${MIN_SAMPLES} samples across >=3 months`,
  );

  console.log('\n[2/5] Open-Meteo ERA5 archive: daily air temperature per grid cell…');
  const cellList = [...new Map(siteData.map((sd) => [sd.cell, cellOf(sd.site.lat, sd.site.lon)])).values()];
  const cells = await fetchCells(cellList);

  console.log('\n[3/5] Fitting the air/groundwater mixing model per site…');
  const fits = new Map<string, Fit>();
  for (const sd of siteData) {
    const f = fitSite(sd, cells);
    if (f) fits.set(sd.site.id, f);
  }
  const ws = [...fits.values()].map((f) => f.w);
  const hs = [...fits.values()].map((f) => f.halfLife);
  console.log(`  fitted ${fits.size} sites`);
  console.log(
    `  groundwater weight w: median ${quantile(ws, 0.5).toFixed(2)} ` +
      `(p10 ${quantile(ws, 0.1).toFixed(2)}, p90 ${quantile(ws, 0.9).toFixed(2)})`,
  );
  console.log(`  air-temp memory half-life: median ${quantile(hs, 0.5)} days`);

  console.log('\n[4/5] Validation');

  // Baseline A: a single global mean water temperature.
  const allObs = siteData.flatMap((sd) => sd.samples.map((s) => s.tempC));
  const globalMean = mean(allObs);
  const baseGlobal = siteData.flatMap((sd) =>
    sd.samples.map((s) => ({
      obsC: s.tempC,
      predC: globalMean,
      month: s.date.slice(5, 7),
      siteId: sd.site.id,
    })),
  );

  // Baseline B: regional monthly climatology.
  const byMonth = new Map<string, number[]>();
  for (const sd of siteData)
    for (const s of sd.samples) {
      const m = s.date.slice(5, 7);
      const a = byMonth.get(m);
      if (a) a.push(s.tempC);
      else byMonth.set(m, [s.tempC]);
    }
  const monthMean = new Map([...byMonth].map(([m, v]) => [m, mean(v)]));
  const baseMonth = siteData.flatMap((sd) =>
    sd.samples.map((s) => ({
      obsC: s.tempC,
      predC: monthMean.get(s.date.slice(5, 7))!,
      month: s.date.slice(5, 7),
      siteId: sd.site.id,
    })),
  );

  // Temporal CV: leave one YEAR out. Interleaving individual samples would leak
  // badly for the ~20 continuous-logger sites, where consecutive readings are
  // hours apart and almost identical — holding out whole years is honest.
  const temporal: Pair[] = [];
  for (const sd of siteData) {
    const cs = cells.get(sd.cell);
    if (!cs) continue;
    const years = [...new Set(sd.samples.map((s) => s.date.slice(0, 4)))];
    if (years.length < 2) continue;
    for (const heldOut of years) {
      const train = sd.samples.filter((s) => s.date.slice(0, 4) !== heldOut);
      const test = sd.samples.filter((s) => s.date.slice(0, 4) === heldOut);
      if (train.length < MIN_SAMPLES || test.length === 0) continue;
      const f = fitSite({ ...sd, samples: train }, cells);
      if (!f) continue;
      for (const s of test) {
        const air = airFor(cs, s.date, f.halfLife);
        if (air === null) continue;
        temporal.push({
          obsC: s.tempC,
          predC: predict(f, air),
          month: s.date.slice(5, 7),
          siteId: sd.site.id,
        });
      }
    }
  }

  // Regional fallback: one pooled regression fitted across all sites, evaluated
  // leave-one-site-out. This is what a reach with no usable history of its own
  // actually gets, so it needs its own honest number rather than borrowing the
  // nearest-site figure.
  const pooledFit = (exclude: string | null): Fit | null => {
    let best: Fit | null = null;
    for (const h of HALF_LIVES) {
      const x: number[] = [];
      const y: number[] = [];
      let tgwSum = 0;
      let tgwN = 0;
      for (const sd of siteData) {
        if (sd.site.id === exclude) continue;
        const cs = cells.get(sd.cell);
        if (!cs) continue;
        tgwSum += cs.tgw;
        tgwN++;
        for (const s of sd.samples) {
          const k = cs.index.get(s.date);
          if (k === undefined) continue;
          x.push(cs.ewma.get(h)![k]);
          y.push(s.tempC);
        }
      }
      if (x.length < MIN_SAMPLES) continue;
      const { b } = linreg(x, y);
      const w = Math.min(1, Math.max(0, 1 - b));
      const tgwBar = tgwSum / tgwN;
      const mx = mean(x);
      const my = mean(y);
      const c = my - (w * tgwBar + (1 - w) * mx);
      const r = rmse(y.map((yy, i) => w * tgwBar + (1 - w) * x[i] + c - yy));
      const ssTot = mean(y.map((yy) => (yy - my) ** 2));
      if (!best || r < best.rmseC) {
        best = {
          w,
          c,
          cSummer: c,
          halfLife: h,
          tgw: tgwBar,
          n: x.length,
          rmseC: r,
          r2: ssTot === 0 ? 0 : 1 - (r * r) / ssTot,
        };
      }
    }
    return best;
  };

  const regional: Pair[] = [];
  const globalPooled = pooledFit(null);
  for (const sd of siteData) {
    const cs = cells.get(sd.cell);
    const f = pooledFit(sd.site.id);
    if (!cs || !f) continue;
    // Pooled shape, but this reach's own local climate.
    const local: Fit = { ...f, tgw: cs.tgw };
    for (const s of sd.samples) {
      const air = airFor(cs, s.date, f.halfLife);
      if (air === null) continue;
      regional.push({
        obsC: s.tempC,
        predC: predict(local, air),
        month: s.date.slice(5, 7),
        siteId: sd.site.id,
      });
    }
  }

  // Spatial CV: leave one site out entirely and predict it from the nearest
  // other fitted site. This is the error for reaches with no data of their own.
  const spatial: Pair[] = [];
  const fitted = siteData.filter((sd) => fits.has(sd.site.id));
  for (const sd of fitted) {
    const cs = cells.get(sd.cell);
    if (!cs) continue;
    let nearest: SiteData | null = null;
    let bestD = Infinity;
    for (const other of fitted) {
      if (other.site.id === sd.site.id) continue;
      const d = haversine(sd.site.lat, sd.site.lon, other.site.lat, other.site.lon);
      if (d < bestD) {
        bestD = d;
        nearest = other;
      }
    }
    if (!nearest) continue;
    const f = fits.get(nearest.site.id)!;
    // Use the donor's w and half-life, but this site's own local climate.
    const local: Fit = { ...f, tgw: cs.tgw };
    for (const s of sd.samples) {
      const air = airFor(cs, s.date, f.halfLife);
      if (air === null) continue;
      spatial.push({
        obsC: s.tempC,
        predC: predict(local, air),
        month: s.date.slice(5, 7),
        siteId: sd.site.id,
      });
    }
  }

  const summer = (xs: Pair[]) => xs.filter((x) => ['06', '07', '08', '09'].includes(x.month));

  console.log('  all months:');
  report(evaluate('baseline: one global mean', baseGlobal));
  report(evaluate('baseline: monthly climatology', baseMonth));
  report(evaluate('TIER A own history (leave-1-yr-out)', temporal));
  report(evaluate('TIER B nearest site (leave-1-site)', spatial));
  report(evaluate('TIER C regional pooled (leave-1-site)', regional));

  console.log('  June-September only (what matters for fishability):');
  report(evaluate('baseline: monthly climatology', summer(baseMonth)));
  report(evaluate('TIER A own history (leave-1-yr-out)', summer(temporal)));
  report(evaluate('TIER B nearest site (leave-1-site)', summer(spatial)));
  report(evaluate('TIER C regional pooled (leave-1-site)', summer(regional)));

  // Is a time-of-day correction warranted?
  console.log('  residual by sample hour (model bias, °F):');
  const byHour = new Map<number, number[]>();
  for (const sd of siteData) {
    const cs = cells.get(sd.cell);
    const f = fits.get(sd.site.id);
    if (!cs || !f) continue;
    for (const s of sd.samples) {
      if (s.hour === null) continue;
      const air = airFor(cs, s.date, f.halfLife);
      if (air === null) continue;
      const bucket = Math.floor(s.hour / 3) * 3;
      const resid = C_TO_F(predict(f, air)) - C_TO_F(s.tempC);
      const a = byHour.get(bucket);
      if (a) a.push(resid);
      else byHour.set(bucket, [resid]);
    }
  }
  for (const b of [...byHour.keys()].sort((a, b) => a - b)) {
    const v = byHour.get(b)!;
    console.log(
      `    ${String(b).padStart(2, '0')}:00-${String(b + 2).padStart(2, '0')}:59  ` +
        `n=${String(v.length).padStart(5)}  bias ${(mean(v) >= 0 ? '+' : '') + mean(v).toFixed(2)}F`,
    );
  }

  // Which sites dominate the pooled error? The 20 continuous-logger sites carry
  // thousands of readings each, so a pooled figure can be driven almost entirely
  // by a few of them — worth naming before trusting any headline number.
  {
    const bySiteErr = new Map<string, number[]>();
    for (const p of summer(temporal)) {
      const e = C_TO_F(p.predC) - C_TO_F(p.obsC);
      const a = bySiteErr.get(p.siteId);
      if (a) a.push(e);
      else bySiteErr.set(p.siteId, [e]);
    }
    const totalSq = [...bySiteErr.values()].flat().reduce((s, e) => s + e * e, 0);
    const ranked = [...bySiteErr.entries()]
      .map(([id, es]) => ({
        id,
        n: es.length,
        bias: mean(es),
        rmse: rmse(es),
        share: es.reduce((s, e) => s + e * e, 0) / totalSq,
      }))
      .sort((a, b) => b.share - a.share)
      .slice(0, 8);
    console.log('  sites dominating pooled summer error:');
    for (const r of ranked) {
      const nm = (sites.get(r.id)?.name ?? r.id).slice(0, 40);
      console.log(
        `    ${(r.share * 100).toFixed(0).padStart(3)}% of SSE  n=${String(r.n).padStart(6)}  ` +
          `bias ${(r.bias >= 0 ? '+' : '') + r.bias.toFixed(1)}F  rmse ${r.rmse.toFixed(1)}F  ${nm}`,
      );
    }
  }

  console.log('\n[5/5] Attaching fits to stocked reaches…');
  const dataset: Dataset = JSON.parse(
    readFileSync(join(ROOT, 'public', 'data', 'stockings.json'), 'utf8'),
  );

  // Calibrate per REACH, pooling every nearby sample rather than relying on one
  // well-sampled site. Three sites with four samples each on the same creek are
  // jointly fittable; individually none of them is. This is what lifts coverage.
  const allSites = [...bySite.keys()].map((id) => sites.get(id)!).filter(Boolean);

  const out: Record<string, unknown> = {};
  const tally = { own: 0, nearest: 0, regional: 0 };
  const perReachFits: Array<{ id: string; fit: Fit; samples: Sample[]; cell: string }> = [];

  for (const section of dataset.sections) {
    const cellHere = cellOf(section.midpoint[0], section.midpoint[1]);
    const reachIsBig = isBigWater(section.water);
    const geometry = section.paths.length
      ? section.paths
      : [[section.midpoint] as LatLng[]].filter((p) => p.length > 1);

    const distOf = (lat: number, lon: number) =>
      geometry.length
        ? distanceToReach(geometry, lat, lon)
        : haversine(section.midpoint[0], section.midpoint[1], lat, lon);

    // A sample only belongs to this reach if it is on the same NAMED water, or
    // sits essentially on the channel and is of comparable size. Pure proximity
    // was assigning Allegheny River samples to small tributary creeks.
    const contributors = allSites
      .map((site) => ({
        site,
        d: distOf(site.lat, site.lon),
        sameName: sameStream(site.name, section.water),
      }))
      .filter(
        (c) =>
          (c.sameName && c.d < 8) ||
          (c.d < ON_CHANNEL_MI && isBigWater(c.site.name) === reachIsBig),
      );

    const pooled = contributors.flatMap((c) => bySite.get(c.site.id) ?? []);
    const months = new Set(pooled.map((s) => s.date.slice(5, 7)));

    if (pooled.length >= MIN_SAMPLES && months.size >= 3 && cells.has(cellHere.key)) {
      const f = fitSite(
        { site: { id: section.id, name: section.water, lat: 0, lon: 0 }, cell: cellHere.key, samples: pooled },
        cells,
      );
      if (f) {
        tally.own++;
        const nearest = [...contributors].sort((a, b) => a.d - b.d)[0];
        perReachFits.push({ id: section.id, fit: f, samples: pooled, cell: cellHere.key });
        out[section.id] = {
          w: +f.w.toFixed(4),
          c: +f.c.toFixed(3),
          cSummer: +f.cSummer.toFixed(3),
          halfLife: f.halfLife,
          tier: 'own-history',
          nSamples: f.n,
          nSites: contributors.length,
          nearestSiteName: nearest?.site.name ?? null,
          nearestSiteMi: nearest ? +nearest.d.toFixed(2) : null,
          cell: cellHere.key,
        };
        continue;
      }
    }

    // Otherwise borrow a well-fitted site's shape — but only one that is
    // plausibly comparable water. Size-class mismatches are pushed away with a
    // distance penalty rather than silently accepted.
    const donor = fitted
      .map((sd) => {
        const raw = distOf(sd.site.lat, sd.site.lon);
        const classPenalty = isBigWater(sd.site.name) === reachIsBig ? 0 : DONOR_CLASS_PENALTY_MI;
        const nameBonus = sameStream(sd.site.name, section.water) ? 0.25 : 1;
        return { sd, raw, effective: raw * nameBonus + classPenalty };
      })
      .sort((a, b) => a.effective - b.effective)[0];

    if (donor && donor.effective < DONOR_MAX_MI && globalPooled) {
      const f = fits.get(donor.sd.site.id)!;
      tally.nearest++;
      out[section.id] = {
        w: +f.w.toFixed(4),
        c: +f.c.toFixed(3),
        cSummer: +f.cSummer.toFixed(3),
        halfLife: f.halfLife,
        tier: 'nearest-site',
        donorSiteName: donor.sd.site.name,
        donorSiteMi: +donor.raw.toFixed(2),
        nSamples: 0,
        cell: cellHere.key,
      };
    } else if (globalPooled) {
      tally.regional++;
      out[section.id] = {
        w: +globalPooled.w.toFixed(4),
        c: +globalPooled.c.toFixed(3),
        cSummer: +globalPooled.cSummer.toFixed(3),
        halfLife: globalPooled.halfLife,
        tier: 'regional',
        nSamples: 0,
        cell: cellHere.key,
      };
    }
  }

  const pct = (n: number) => `${((100 * n) / dataset.sections.length).toFixed(0)}%`;
  console.log(`  TIER A own pooled history:  ${tally.own} reaches (${pct(tally.own)})`);
  console.log(`  TIER B nearest fitted site: ${tally.nearest} reaches (${pct(tally.nearest)})`);
  console.log(`  TIER C regional pooled:     ${tally.regional} reaches (${pct(tally.regional)})`);

  // Honest tier-A error, validated on the pooled per-reach fits themselves.
  const reachCv: Pair[] = [];
  for (const pr of perReachFits) {
    const cs = cells.get(pr.cell)!;
    const years = [...new Set(pr.samples.map((s) => s.date.slice(0, 4)))];
    if (years.length < 2) continue;
    for (const heldOut of years) {
      const train = pr.samples.filter((s) => s.date.slice(0, 4) !== heldOut);
      const test = pr.samples.filter((s) => s.date.slice(0, 4) === heldOut);
      if (train.length < MIN_SAMPLES || test.length === 0) continue;
      const f = fitSite(
        { site: { id: pr.id, name: '', lat: 0, lon: 0 }, cell: pr.cell, samples: train },
        cells,
      );
      if (!f) continue;
      for (const s of test) {
        const air = airFor(cs, s.date, f.halfLife);
        if (air === null) continue;
        reachCv.push({ obsC: s.tempC, predC: predict(f, air), month: s.date.slice(5, 7), siteId: pr.id });
      }
    }
  }
  console.log('  per-reach pooled fits, June-September:');
  report(evaluate('TIER A reach pooled (leave-1-yr-out)', summer(reachCv)));

  const err = (xs: Pair[]) => rmse(xs.map((p) => C_TO_F(p.predC) - C_TO_F(p.obsC)));
  const temporalRmse = err(summer(reachCv));
  const spatialRmse = err(summer(spatial));
  const regionalRmse = err(summer(regional));

  await mkdir(dirname(OUT_FILE), { recursive: true });
  await writeFile(
    OUT_FILE,
    JSON.stringify({
      generatedAt: new Date().toISOString(),
      window: { start: START_DATE, end: END_DATE },
      model: 'Tw = w*Tgw + (1-w)*EWMA_h(Tair) + c',
      note: 'Tgw is climatological mean annual air temperature at the reach, a proxy for baseflow temperature.',
      /** Summer (Jun-Sep) RMSE in °F per tier, from held-out validation. Use these
       *  as the ± band shown in the UI; they are not decoration. */
      uncertaintyF: MEASURED_UNCERTAINTY_F,
      /** Kept for reference: same-source cross-validation, known to be optimistic. */
      crossValidationF: {
        'own-history': +temporalRmse.toFixed(2),
        'nearest-site': +spatialRmse.toFixed(2),
        regional: +regionalRmse.toFixed(2),
      },
      cells: Object.fromEntries(
        [...new Set(Object.values(out).map((o: any) => o.cell))].map((k) => {
          const cs = cells.get(k as string);
          return [k, cs ? { tgw: +cs.tgw.toFixed(3) } : null];
        }),
      ),
      reaches: out,
    }),
    'utf8',
  );
  console.log(`\nWrote ${OUT_FILE}`);

  // Dump the per-site fits so validateGauges.ts can test this approach against
  // real USGS daily values at places we never trained on.
  const siteFitDump = [...fits.entries()].map(([id, f]) => {
    const sd = siteData.find((s) => s.site.id === id)!;
    return {
      id,
      name: sd.site.name,
      lat: sd.site.lat,
      lon: sd.site.lon,
      cell: sd.cell,
      w: f.w,
      c: f.c,
      cSummer: f.cSummer,
      halfLife: f.halfLife,
      tgw: f.tgw,
      n: f.n,
      rmseC: f.rmseC,
    };
  });
  await writeFile(
    join(CACHE_DIR, 'site-fits.json'),
    JSON.stringify({ sites: siteFitDump, pooled: globalPooled }),
    'utf8',
  );
  console.log(`Wrote ${join(CACHE_DIR, 'site-fits.json')} (${siteFitDump.length} site fits)`);
}

main().catch((err) => {
  console.error('\nCalibration failed:', err);
  process.exit(1);
});
