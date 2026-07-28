/**
 * Is the historical record deep enough on SMALL creeks for this to be
 * predictive — or is the approach only working on big rivers?
 *
 * The headline "2.93 °F same-stream RMSE" from validateGauges.ts is measured at
 * USGS gauges, and those skew heavily toward large water. Large rivers have big
 * thermal mass and stable flow, so they are intrinsically easier to predict than
 * a two-mile stocked creek. This script separates the two, and asks whether more
 * data actually buys accuracy on small water.
 *
 * The fitting here deliberately mirrors calibrate.ts rather than importing it,
 * so the cross-validation can be sliced by size class without disturbing the
 * production path.
 *
 *   npx tsx scripts/analyzeCoverage.ts
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { CACHE_DIR, parseCsvRecords } from './lib/fetchCache.ts';
import { distanceToPaths, haversineMiles, isBigWater, sameStream } from './lib/streams.ts';
import type { Dataset } from '../src/types.ts';

const START_DATE = '2018-01-01';
const HALF_LIVES = [0, 1, 2, 3, 5, 7, 10, 14, 21];
const CELL = 0.1;
const MAX_PER_SITE_MONTH = 4;
const SUMMER = new Set(['06', '07', '08', '09']);
const NON_NATURAL =
  /lift station|outfall|effluent|wwtp|\bstp\b|sewage|treatment|discharge|\bamd\b|lagoon|tailrace|intake/i;

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const rmse = (xs: number[]) => Math.sqrt(mean(xs.map((x) => x * x)));
function quantile(xs: number[], q: number) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))];
}
const cellOf = (lat: number, lon: number) =>
  `${(Math.round(lat / CELL) * CELL).toFixed(2)},${(Math.round(lon / CELL) * CELL).toFixed(2)}`;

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

interface Site { id: string; name: string; lat: number; lon: number }
interface Sample { siteId: string; date: string; tempC: number }
interface Cell { index: Map<string, number>; ewma: Map<number, number[]>; tgw: number }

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
        if (!sites.has(id)) sites.set(id, { id, name, lat, lon });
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
  // Same per-site-month cap as production.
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
  return { sites, samples, rawCount: raw.length };
}

function loadCells(): Map<string, Cell> {
  const dir = join(CACHE_DIR, 'meteo');
  const out = new Map<string, Cell>();
  if (!existsSync(dir)) return out;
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
    });
  }
  return out;
}

/** Fit (w, halfLife, c, cSummer) exactly as production does. */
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
    const mx = mean(x);
    const my = mean(y);
    let sxy = 0;
    let sxx = 0;
    for (let i = 0; i < x.length; i++) {
      sxy += (x[i] - mx) * (y[i] - my);
      sxx += (x[i] - mx) ** 2;
    }
    const b = sxx === 0 ? 0 : sxy / sxx;
    const w = Math.min(1, Math.max(0, 1 - b));
    const c = my - (w * cell.tgw + (1 - w) * mx);
    const r = rmse(y.map((yy, i) => w * cell.tgw + (1 - w) * x[i] + c - yy));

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

/** Leave-one-year-out CV for one site, returning summer errors in °F. */
function cvSummerErrorsF(samples: Sample[], cell: Cell): number[] {
  const years = [...new Set(samples.map((s) => s.date.slice(0, 4)))];
  if (years.length < 2) return [];
  const errs: number[] = [];
  for (const held of years) {
    const train = samples.filter((s) => s.date.slice(0, 4) !== held);
    const test = samples.filter((s) => s.date.slice(0, 4) === held && SUMMER.has(s.date.slice(5, 7)));
    if (train.length < 8 || test.length === 0) continue;
    const f = fit(train, cell);
    if (!f) continue;
    for (const s of test) {
      const k = cell.index.get(s.date);
      if (k === undefined) continue;
      const air = cell.ewma.get(f.h)![k];
      const pred = f.w * cell.tgw + (1 - f.w) * air + f.cSummer;
      errs.push((pred - s.tempC) * 1.8);
    }
  }
  return errs;
}

function main() {
  const { sites, samples, rawCount } = loadWqp();
  const cells = loadCells();
  console.log('Historical coverage and predictability, by stream size\n');
  console.log(`  ${sites.size} natural stream sites; ${rawCount} raw samples -> ${samples.length} after capping`);
  console.log(`  ${cells.size} air-temperature grid cells cached\n`);

  const bySite = new Map<string, Sample[]>();
  for (const s of samples) {
    const a = bySite.get(s.siteId);
    if (a) a.push(s);
    else bySite.set(s.siteId, [s]);
  }

  // --- 1. How deep is the record, per site, split by size class? ---
  console.log('1. Sample depth per site (after capping)');
  for (const [label, pick] of [
    ['small creeks', (s: Site) => !isBigWater(s.name)],
    ['rivers/lakes', (s: Site) => isBigWater(s.name)],
  ] as const) {
    const counts = [...bySite.entries()]
      .filter(([id]) => sites.has(id) && pick(sites.get(id)!))
      .map(([, v]) => v.length);
    if (!counts.length) continue;
    const ge = (n: number) => counts.filter((c) => c >= n).length;
    console.log(
      `   ${label.padEnd(13)} sites=${String(counts.length).padStart(4)}  ` +
        `median=${quantile(counts, 0.5)}  p90=${quantile(counts, 0.9)}  ` +
        `>=8: ${ge(8)}  >=20: ${ge(20)}  >=50: ${ge(50)}`,
    );
  }

  // --- 2. Does more data buy accuracy on small creeks? ---
  console.log('\n2. Leave-one-year-out summer CV error, by size class and sample depth');
  console.log('   (this is the ceiling: a site predicting ITS OWN future from its own history)');
  const rows: Array<{ big: boolean; n: number; errs: number[]; name: string }> = [];
  for (const [id, ss] of bySite) {
    const site = sites.get(id);
    if (!site) continue;
    const cell = cells.get(cellOf(site.lat, site.lon));
    if (!cell) continue;
    const months = new Set(ss.map((s) => s.date.slice(5, 7)));
    if (ss.length < 8 || months.size < 3) continue;
    const errs = cvSummerErrorsF(ss, cell);
    if (errs.length >= 3) rows.push({ big: isBigWater(site.name), n: ss.length, errs, name: site.name });
  }

  const buckets: Array<[string, (n: number) => boolean]> = [
    ['8-19', (n) => n >= 8 && n < 20],
    ['20-49', (n) => n >= 20 && n < 50],
    ['50+', (n) => n >= 50],
  ];
  for (const big of [false, true]) {
    console.log(`   ${big ? 'rivers/lakes' : 'small creeks'}:`);
    for (const [label, test] of buckets) {
      const group = rows.filter((r) => r.big === big && test(r.n));
      if (!group.length) {
        console.log(`     n=${label.padEnd(6)} (no sites)`);
        continue;
      }
      const perSite = group.map((g) => rmse(g.errs));
      const pooled = rmse(group.flatMap((g) => g.errs));
      console.log(
        `     n=${label.padEnd(6)} sites=${String(group.length).padStart(3)}  ` +
          `pooled RMSE ${pooled.toFixed(2)}F  perSite median ${quantile(perSite, 0.5).toFixed(2)}F  ` +
          `perSite p90 ${quantile(perSite, 0.9).toFixed(2)}F`,
      );
    }
  }

  // --- 3. Which water backed the same-stream validation figure? ---
  console.log('\n3. What the 2.93F "same-stream" gauge figure was actually measured on');
  const dvDir = join(CACHE_DIR, 'usgs');
  const gaugeNames = new Map<string, string>();
  if (existsSync(dvDir)) {
    for (const f of readdirSync(dvDir)) {
      const json = JSON.parse(readFileSync(join(dvDir, f), 'utf8'));
      for (const ts of json.value?.timeSeries ?? []) {
        const id = ts.sourceInfo.siteCode[0].value;
        if ((ts.values?.[0]?.value ?? []).length > 0) gaugeNames.set(id, ts.sourceInfo.siteName);
      }
    }
  }
  const fitsPath = join(CACHE_DIR, 'site-fits.json');
  if (existsSync(fitsPath) && gaugeNames.size) {
    const dump = JSON.parse(readFileSync(fitsPath, 'utf8')) as { sites: any[] };
    const rdb = join(CACHE_DIR, 'usgs-temp-sites.rdb');
    const coords = new Map<string, { lat: number; lon: number }>();
    if (existsSync(rdb)) {
      const lines = readFileSync(rdb, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
      const hdr = lines[0].split('\t');
      const ci = (n: string) => hdr.indexOf(n);
      for (const l of lines.slice(2)) {
        const c = l.split('\t');
        coords.set(c[ci('site_no')], {
          lat: Number(c[ci('dec_lat_va')]),
          lon: Number(c[ci('dec_long_va')]),
        });
      }
    }
    let sameStreamBig = 0;
    let sameStreamSmall = 0;
    const smallNames: string[] = [];
    for (const [id, name] of gaugeNames) {
      const co = coords.get(id);
      if (!co) continue;
      const gaugeBig = isBigWater(name);
      const top = dump.sites
        .map((s) => ({ s, d: haversineMiles(co.lat, co.lon, s.lat, s.lon), named: sameStream(s.name, name) }))
        .filter((r) => r.d > 0.05)
        .sort((a, b) => (a.named === b.named ? a.d - b.d : a.named ? -1 : 1))[0];
      if (top?.named && top.d < 8) {
        if (gaugeBig) sameStreamBig++;
        else {
          sameStreamSmall++;
          smallNames.push(name.slice(0, 44));
        }
      }
    }
    console.log(`   gauges in the same-stream tier: ${sameStreamBig} rivers/lakes, ${sameStreamSmall} small creeks`);
    if (smallNames.length) console.log(`   small ones: ${smallNames.join('; ')}`);
  }

  // --- 4. What do the actual stocked reaches have? ---
  console.log('\n4. Historical depth available to each stocked reach');
  const dataset: Dataset = JSON.parse(
    readFileSync(join(process.cwd(), 'public', 'data', 'stockings.json'), 'utf8'),
  );
  const allSites = [...bySite.keys()].map((id) => sites.get(id)!).filter(Boolean);
  const depths: Array<{ id: string; water: string; n: number; years: number; big: boolean }> = [];
  for (const section of dataset.sections) {
    if (!section.paths.length) continue;
    const reachBig = isBigWater(section.water);
    const contributors = allSites.filter((site) => {
      const d = distanceToPaths(section.paths, site.lat, site.lon);
      return (sameStream(site.name, section.water) && d < 8) ||
        (d < 0.25 && isBigWater(site.name) === reachBig);
    });
    const pooled = contributors.flatMap((c) => bySite.get(c.id) ?? []);
    const summerPooled = pooled.filter((s) => SUMMER.has(s.date.slice(5, 7)));
    depths.push({
      id: section.id,
      water: `${section.water} Sec ${section.secNum}`,
      n: pooled.length,
      years: new Set(pooled.map((s) => s.date.slice(0, 4))).size,
      big: reachBig,
    });
    void summerPooled;
  }
  const small = depths.filter((d) => !d.big);
  const ge = (arr: typeof depths, n: number) => arr.filter((d) => d.n >= n).length;
  console.log(`   ${depths.length} reaches with geometry; ${small.length} are small creeks`);
  console.log(
    `   samples available:  0: ${depths.filter((d) => d.n === 0).length}   ` +
      `1-7: ${depths.filter((d) => d.n > 0 && d.n < 8).length}   ` +
      `>=8: ${ge(depths, 8)}   >=20: ${ge(depths, 20)}   >=50: ${ge(depths, 50)}`,
  );
  console.log(
    `   spanning >=2 calendar years: ${depths.filter((d) => d.years >= 2).length}, ` +
      `>=4 years: ${depths.filter((d) => d.years >= 4).length}`,
  );
  console.log('\n   deepest-record reaches:');
  for (const d of [...depths].sort((a, b) => b.n - a.n).slice(0, 10)) {
    console.log(`     ${d.water.padEnd(34)} n=${String(d.n).padStart(4)}  years=${d.years}`);
  }
}

main();
