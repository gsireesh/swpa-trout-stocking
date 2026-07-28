/**
 * Does this approach actually predict real water temperature?
 *
 * `calibrate.ts` cross-validates against the same Water Quality Portal samples
 * it trains on. That shares every bias those samples have — in particular, WQP
 * grab samples cluster between 09:00 and 15:00, so a model fitted to them learns
 * late-morning temperature rather than the afternoon peak that actually kills
 * released trout.
 *
 * This script tests against a completely independent source: USGS daily values
 * for water temperature (daily mean AND daily max) at gauges in the region, over
 * every summer in the calibration window. Thousands of gauge-days rather than the
 * handful of instantaneous readings `validateLive.ts` can reach.
 *
 * It answers two separate questions:
 *   1. Does the model track daily MEAN water temperature?  (is the model sound)
 *   2. Does it track daily MAX water temperature?           (is it useful for fishability)
 *
 *   npx tsx scripts/validateGauges.ts
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CACHE_DIR, fetchWithRetry, sleep } from './lib/fetchCache.ts';
import { haversineMiles, isBigWater, sameStream } from './lib/streams.ts';
import { cToF, predictWaterC, verdictFor, type ReachFit } from '../src/lib/thermal.ts';


const START = '2018-01-01';
const END = (() => {
  const d = new Date(Date.now() - 6 * 86_400_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();

/** Region of interest, so we don't fetch archive cells for the whole state. */
const BBOX = { minLat: 39.6, maxLat: 41.3, minLon: -80.6, maxLon: -78.4 };
const CELL = 0.1;
const HALF_LIVES = [0, 1, 2, 3, 5, 7, 10, 14, 21];
const SUMMER = new Set(['06', '07', '08', '09']);

interface SiteFit {
  id: string;
  name: string;
  lat: number;
  lon: number;
  cell: string;
  w: number;
  c: number;
  cSummer: number;
  halfLife: number;
  tgw: number;
  n: number;
  rmseC: number;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const rmse = (xs: number[]) => Math.sqrt(mean(xs.map((x) => x * x)));
function quantile(xs: number[], q: number) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))];
}
const cellOf = (lat: number, lon: number) =>
  `${(Math.round(lat / CELL) * CELL).toFixed(2)},${(Math.round(lon / CELL) * CELL).toFixed(2)}`;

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

interface Gauge {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

async function gaugesInRegion(): Promise<Gauge[]> {
  const file = join(CACHE_DIR, 'usgs-temp-sites.rdb');
  let body: string;
  if (existsSync(file)) body = readFileSync(file, 'utf8');
  else {
    body = await fetchWithRetry(
      'https://waterservices.usgs.gov/nwis/site/?format=rdb&stateCd=pa' +
        '&parameterCd=00010&hasDataTypeCd=dv&siteStatus=all&siteType=ST',
    );
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(file, body, 'utf8');
  }
  const lines = body.split('\n').filter((l) => l && !l.startsWith('#'));
  const header = lines[0].split('\t');
  const col = (n: string) => header.indexOf(n);
  return lines
    .slice(2)
    .map((l) => l.split('\t'))
    .map((c) => ({
      id: c[col('site_no')],
      name: c[col('station_nm')] ?? '',
      lat: Number(c[col('dec_lat_va')]),
      lon: Number(c[col('dec_long_va')]),
    }))
    .filter(
      (g) =>
        g.id &&
        Number.isFinite(g.lat) &&
        g.lat >= BBOX.minLat &&
        g.lat <= BBOX.maxLat &&
        g.lon >= BBOX.minLon &&
        g.lon <= BBOX.maxLon,
    );
}

/** Daily mean and daily max water temperature per gauge. */
async function dailyValues(ids: string[]) {
  const out = new Map<string, Map<string, { mean?: number; max?: number }>>();
  for (let i = 0; i < ids.length; i += 10) {
    const batch = ids.slice(i, i + 10);
    const name = `usgs/dv-${batch[0]}-${batch.length}-${START}-${END}.json`;
    const file = join(CACHE_DIR, name);
    let body: string;
    if (existsSync(file)) body = readFileSync(file, 'utf8');
    else {
      body = await fetchWithRetry(
        'https://waterservices.usgs.gov/nwis/dv/?format=json' +
          `&sites=${batch.join(',')}&parameterCd=00010&statCd=00001,00003` +
          `&startDT=${START}&endDT=${END}`,
      );
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, body, 'utf8');
      await sleep(800);
    }
    const json = JSON.parse(body);
    for (const ts of json.value?.timeSeries ?? []) {
      const id = ts.sourceInfo.siteCode[0].value;
      const stat = ts.variable?.options?.option?.[0]?.value ?? '';
      const which = /max/i.test(stat) ? 'max' : /mean/i.test(stat) ? 'mean' : null;
      if (!which) continue;
      if (!out.has(id)) out.set(id, new Map());
      const byDate = out.get(id)!;
      for (const v of ts.values?.[0]?.value ?? []) {
        const t = Number(v.value);
        if (!Number.isFinite(t) || t <= -99 || t < 0 || t > 40) continue;
        const date = v.dateTime.slice(0, 10);
        const rec = byDate.get(date) ?? {};
        rec[which] = t;
        byDate.set(date, rec);
      }
    }
  }
  return out;
}

interface CellAir {
  index: Map<string, number>;
  ewma: Map<number, number[]>;
  tgw: number;
}

async function archiveAir(cells: string[]): Promise<Map<string, CellAir>> {
  const out = new Map<string, CellAir>();
  const cellFile = (k: string) => `meteo/cell-${START}_${END}-${k.replace(/[,.]/g, '_')}.json`;
  const missing: string[] = [];
  for (const k of cells) {
    const f = join(CACHE_DIR, cellFile(k));
    if (existsSync(f)) out.set(k, buildAir(JSON.parse(readFileSync(f, 'utf8'))));
    else missing.push(k);
  }
  console.log(`  air: ${out.size} cells cached, ${missing.length} to fetch`);

  for (let i = 0; i < missing.length; i += 5) {
    const batch = missing.slice(i, i + 5);
    const coords = batch.map((k) => k.split(',').map(Number));
    const body = await fetchWithRetry(
      'https://archive-api.open-meteo.com/v1/archive' +
        `?latitude=${coords.map((c) => c[0].toFixed(2)).join(',')}` +
        `&longitude=${coords.map((c) => c[1].toFixed(2)).join(',')}` +
        `&start_date=${START}&end_date=${END}` +
        '&daily=temperature_2m_mean&timezone=America%2FNew_York',
    );
    const parsed = JSON.parse(body);
    const locs: any[] = Array.isArray(parsed) ? parsed : [parsed];
    await mkdir(join(CACHE_DIR, 'meteo'), { recursive: true });
    for (const [j, loc] of locs.entries()) {
      await writeFile(join(CACHE_DIR, cellFile(batch[j])), JSON.stringify(loc), 'utf8');
      out.set(batch[j], buildAir(loc));
    }
    if (i + 5 < missing.length) await sleep(2500);
  }
  return out;
}

function buildAir(loc: any): CellAir {
  const dates: string[] = loc.daily.time;
  const raw: Array<number | null> = loc.daily.temperature_2m_mean;
  const values: number[] = [];
  let last = raw.find((v) => v !== null) ?? 10;
  for (const v of raw) {
    last = v === null ? last : v;
    values.push(last);
  }
  return {
    index: new Map(dates.map((d, i) => [d, i])),
    ewma: new Map(HALF_LIVES.map((h) => [h, ewmaOf(values, h)])),
    tgw: mean(values),
  };
}

async function main() {
  const dumpPath = join(CACHE_DIR, 'site-fits.json');
  if (!existsSync(dumpPath)) {
    console.error('Run `npx tsx scripts/calibrate.ts` first to produce site-fits.json');
    process.exit(1);
  }
  const dump = JSON.parse(readFileSync(dumpPath, 'utf8')) as {
    sites: SiteFit[];
    pooled: SiteFit | null;
  };
  console.log('Independent validation against USGS daily values');
  console.log(`  ${dump.sites.length} calibrated WQP site fits available`);

  const gauges = await gaugesInRegion();
  console.log(`  ${gauges.length} regional gauges with daily water-temperature records`);

  // Assign each gauge the fit our pipeline would give it: same-named WQP site
  // first, then a size-compatible neighbour, else the pooled regional model.
  const assigned: Array<{ gauge: Gauge; fit: SiteFit; tier: string }> = [];
  for (const g of gauges) {
    const gaugeBig = isBigWater(g.name);
    const ranked = dump.sites
      .map((s) => {
        const d = haversineMiles(g.lat, g.lon, s.lat, s.lon);
        const named = sameStream(s.name, g.name);
        const penalty = isBigWater(s.name) === gaugeBig ? 0 : 15;
        return { s, d, named, effective: d * (named ? 0.25 : 1) + penalty };
      })
      // Never let a gauge be "validated" by its own co-located WQP record.
      .filter((r) => r.d > 0.05)
      .sort((a, b) => a.effective - b.effective);
    const top = ranked[0];
    if (top && top.named && top.d < 8) assigned.push({ gauge: g, fit: top.s, tier: 'same-stream' });
    else if (top && top.effective < 12) assigned.push({ gauge: g, fit: top.s, tier: 'nearest' });
    else if (dump.pooled) assigned.push({ gauge: g, fit: dump.pooled, tier: 'regional' });
  }
  console.log(`  ${assigned.length} gauges assigned a fit`);

  const dv = await dailyValues([...new Set(assigned.map((a) => a.gauge.id))]);
  const withData = assigned.filter((a) => (dv.get(a.gauge.id)?.size ?? 0) > 0);
  console.log(`  ${withData.length} gauges actually have daily temperature data`);

  const air = await archiveAir([...new Set(withData.map((a) => cellOf(a.gauge.lat, a.gauge.lon)))]);

  interface Row {
    errMean?: number;
    errMax?: number;
    predMaxF?: number;
    month: string;
    gaugeId: string;
    tier: string;
  }
  const rows: Row[] = [];

  for (const a of withData) {
    const cell = cellOf(a.gauge.lat, a.gauge.lon);
    const ca = air.get(cell);
    const series = dv.get(a.gauge.id);
    if (!ca || !series) continue;
    // Use the donor's shape but this location's own climatology.
    const fit: ReachFit = {
      w: a.fit.w,
      c: a.fit.c,
      cSummer: a.fit.cSummer,
      halfLife: a.fit.halfLife,
      tier: 'nearest-site',
      cell,
      nSamples: a.fit.n,
    };
    for (const [date, rec] of series) {
      const k = ca.index.get(date);
      if (k === undefined) continue;
      const airE = ca.ewma.get(a.fit.halfLife)![k];
      const month = Number(date.slice(5, 7));
      // Compare like with like: daily mean against the mean prediction, daily
      // max against the peak prediction.
      const predMeanF = cToF(predictWaterC(fit, ca.tgw, airE, { month }));
      const predMaxF = cToF(predictWaterC(fit, ca.tgw, airE, { month, peak: true }));
      rows.push({
        errMean: rec.mean !== undefined ? predMeanF - cToF(rec.mean) : undefined,
        errMax: rec.max !== undefined ? predMaxF - cToF(rec.max) : undefined,
        predMaxF,
        month: date.slice(5, 7),
        gaugeId: a.gauge.id,
        tier: a.tier,
      });
    }
  }

  const summarise = (label: string, errs: number[], byGauge: Map<string, number[]>) => {
    if (errs.length === 0) return console.log(`  ${label.padEnd(40)} (no data)`);
    const perGauge = [...byGauge.values()].filter((v) => v.length >= 30).map(rmse);
    console.log(
      `  ${label.padEnd(40)} n=${String(errs.length).padStart(6)}  RMSE ${rmse(errs).toFixed(2)}F  ` +
        `bias ${(mean(errs) >= 0 ? '+' : '') + mean(errs).toFixed(2)}F  ` +
        `p90|err| ${quantile(errs.map(Math.abs), 0.9).toFixed(1)}F  ` +
        (perGauge.length
          ? `perGauge med ${quantile(perGauge, 0.5).toFixed(1)}F p90 ${quantile(perGauge, 0.9).toFixed(1)}F`
          : ''),
    );
  };

  const collect = (rs: Row[], pick: (r: Row) => number | undefined) => {
    const errs: number[] = [];
    const byGauge = new Map<string, number[]>();
    for (const r of rs) {
      const e = pick(r);
      if (e === undefined) continue;
      errs.push(e);
      const a = byGauge.get(r.gaugeId);
      if (a) a.push(e);
      else byGauge.set(r.gaugeId, [e]);
    }
    return { errs, byGauge };
  };

  const summerRows = rows.filter((r) => SUMMER.has(r.month));

  console.log('\nAll months:');
  let g = collect(rows, (r) => r.errMean);
  summarise('vs gauge daily MEAN', g.errs, g.byGauge);
  g = collect(rows, (r) => r.errMax);
  summarise('vs gauge daily MAX', g.errs, g.byGauge);

  console.log('\nJune-September (fishability season):');
  g = collect(summerRows, (r) => r.errMean);
  summarise('vs gauge daily MEAN', g.errs, g.byGauge);
  g = collect(summerRows, (r) => r.errMax);
  summarise('vs gauge daily MAX', g.errs, g.byGauge);

  console.log('\nBy assignment tier, summer, vs daily MAX:');
  for (const tier of ['same-stream', 'nearest', 'regional']) {
    const t = collect(summerRows.filter((r) => r.tier === tier), (r) => r.errMax);
    summarise(tier, t.errs, t.byGauge);
  }

  // The decision metric. RMSE is not what matters — what matters is how often a
  // reach would be called fishable when the water is actually lethal, because
  // that is the error that kills released trout. The uncertainty band is
  // deliberately wide enough to turn most wrong point estimates into
  // "borderline" rather than a confident wrong answer.
  {
    const BANDS: Record<string, number> = {
      'same-stream': 3.0,
      nearest: 7.3,
      regional: 7.5,
    };
    const counts = new Map<string, number>();
    let dangerous = 0;
    let overCautious = 0;
    let total = 0;

    for (const r of summerRows) {
      if (r.errMax === undefined) continue;
      const band = BANDS[r.tier] ?? 7.5;
      // Reconstruct predicted and observed from the error.
      const obsF = r.predMaxF! - r.errMax;
      const predVerdict = verdictFor(r.predMaxF!, band);
      const trueVerdict = verdictFor(obsF, 0.01);
      counts.set(`${predVerdict} | ${trueVerdict}`, (counts.get(`${predVerdict} | ${trueVerdict}`) ?? 0) + 1);
      total++;
      if (predVerdict === 'good' && trueVerdict === 'too-warm') dangerous++;
      if (predVerdict === 'too-warm' && trueVerdict === 'good') overCautious++;
    }

    console.log('\nSummer verdict accuracy, using the shipped uncertainty bands:');
    const pctOf = (n: number) => `${((100 * n) / total).toFixed(2)}%`;
    for (const [k, v] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  said ${k.padEnd(30)} ${String(v).padStart(6)}  ${pctOf(v)}`);
    }
    console.log(
      `\n  DANGEROUS (said fishable, actually too warm): ${dangerous} / ${total} = ${pctOf(dangerous)}`,
    );
    console.log(
      `  over-cautious (said too warm, actually fine):  ${overCautious} / ${total} = ${pctOf(overCautious)}`,
    );
  }

  // Confirm the peak offset is doing its job: with it applied, error against
  // daily max should be no more biased than error against daily mean.
  const both = summerRows.filter((r) => r.errMean !== undefined && r.errMax !== undefined);
  if (both.length) {
    console.log(
      `
  summer bias vs mean ${mean(both.map((r) => r.errMean!)).toFixed(2)}F, ` +
        `vs max ${mean(both.map((r) => r.errMax!)).toFixed(2)}F (n=${both.length}) — ` +
        'the peak offset should keep these comparable',
    );
  }
}

main().catch((err) => {
  console.error('\nValidation failed:', err);
  process.exit(1);
});
