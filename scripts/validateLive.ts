/**
 * End-to-end reality check.
 *
 * Takes the shipped coefficients, fetches today's weather exactly as the browser
 * will, predicts water temperature for every reach that happens to have a
 * real-time USGS gauge on it, and compares against what the gauge actually reads
 * right now.
 *
 * This is stronger than the cross-validation in `calibrate.ts`: it uses the real
 * runtime code path (`src/lib/thermal.ts`), live forecast-model air temperature
 * rather than ERA5 reanalysis, and instantaneous gauge readings that were never
 * part of the Water Quality Portal training data.
 *
 *   npx tsx scripts/validateLive.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fetchWithRetry, sleep } from './lib/fetchCache.ts';
import { distanceToPaths, isBigWater, sameStream } from './lib/streams.ts';
import type { Dataset } from '../src/types.ts';
import {
  cToF,
  ewmaLatest,
  predictWaterC,
  verdictFor,
  type ThermalData,
} from '../src/lib/thermal.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Enough history to warm up the longest half-life we fit. */
const PAST_DAYS = 60;

interface Gauge {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

async function activeTempGauges(): Promise<Gauge[]> {
  const url =
    'https://waterservices.usgs.gov/nwis/site/?format=rdb&stateCd=pa' +
    '&parameterCd=00010&hasDataTypeCd=iv&siteStatus=active&siteType=ST';
  const body = await fetchWithRetry(url);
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
    .filter((g) => g.id && Number.isFinite(g.lat) && Number.isFinite(g.lon));
}

async function currentTemps(ids: string[]): Promise<Map<string, { tempC: number; when: string }>> {
  const out = new Map<string, { tempC: number; when: string }>();
  for (let i = 0; i < ids.length; i += 40) {
    const batch = ids.slice(i, i + 40);
    const url =
      'https://waterservices.usgs.gov/nwis/iv/?format=json' +
      `&sites=${batch.join(',')}&parameterCd=00010&siteStatus=active`;
    const json = JSON.parse(await fetchWithRetry(url));
    for (const ts of json.value?.timeSeries ?? []) {
      const values = ts.values?.[0]?.value ?? [];
      if (values.length === 0) continue;
      const last = values[values.length - 1];
      const v = Number(last.value);
      if (!Number.isFinite(v) || v <= -99) continue;
      out.set(ts.sourceInfo.siteCode[0].value, { tempC: v, when: last.dateTime });
    }
    if (i + 40 < ids.length) await sleep(500);
  }
  return out;
}

/** Recent daily mean air temperature per grid cell, from the live forecast API. */
async function recentAir(cells: string[]): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  for (let i = 0; i < cells.length; i += 10) {
    const batch = cells.slice(i, i + 10);
    const coords = batch.map((k) => k.split(',').map(Number));
    const url =
      'https://api.open-meteo.com/v1/forecast' +
      `?latitude=${coords.map((c) => c[0].toFixed(2)).join(',')}` +
      `&longitude=${coords.map((c) => c[1].toFixed(2)).join(',')}` +
      `&daily=temperature_2m_mean&past_days=${PAST_DAYS}&forecast_days=1` +
      '&timezone=America%2FNew_York';
    const parsed = JSON.parse(await fetchWithRetry(url));
    const locs: any[] = Array.isArray(parsed) ? parsed : [parsed];
    locs.forEach((loc, j) => {
      // Drop the trailing forecast day so only observed history is used.
      const series: number[] = (loc.daily.temperature_2m_mean ?? []).filter(
        (v: number | null) => v !== null,
      );
      out.set(batch[j], series.slice(0, -1));
    });
    if (i + 10 < cells.length) await sleep(1500);
  }
  return out;
}

async function main() {
  const dataset: Dataset = JSON.parse(
    readFileSync(join(ROOT, 'public', 'data', 'stockings.json'), 'utf8'),
  );
  const thermal: ThermalData = JSON.parse(
    readFileSync(join(ROOT, 'public', 'data', 'thermal.json'), 'utf8'),
  );

  console.log('Live validation against real-time USGS gauges');
  console.log(`  coefficients generated ${thermal.generatedAt}`);

  const gauges = await activeTempGauges();
  console.log(`  ${gauges.length} active PA stream gauges reporting water temperature`);

  // Pair reaches with gauges that are genuinely on the same water.
  const pairs: Array<{ reachId: string; water: string; gauge: Gauge; distMi: number }> = [];
  for (const s of dataset.sections) {
    if (s.paths.length === 0) continue;
    const reachBig = isBigWater(s.water);
    for (const g of gauges) {
      const d = distanceToPaths(s.paths, g.lat, g.lon);
      const named = sameStream(g.name, s.water);
      if ((named && d < 6) || (d < 0.25 && isBigWater(g.name) === reachBig)) {
        pairs.push({ reachId: s.id, water: `${s.water} Sec ${s.secNum}`, gauge: g, distMi: d });
      }
    }
  }
  // Keep the closest gauge per reach.
  const best = new Map<string, (typeof pairs)[number]>();
  for (const p of pairs) {
    const cur = best.get(p.reachId);
    if (!cur || p.distMi < cur.distMi) best.set(p.reachId, p);
  }
  const matched = [...best.values()];
  console.log(`  ${matched.length} stocked reaches have a gauge on the same water\n`);
  if (matched.length === 0) return;

  const temps = await currentTemps([...new Set(matched.map((m) => m.gauge.id))]);
  const cells = [...new Set(matched.map((m) => thermal.reaches[m.reachId]?.cell).filter(Boolean))];
  const air = await recentAir(cells as string[]);

  const rows: Array<{
    label: string;
    obsF: number;
    predF: number;
    errF: number;
    tier: string;
    distMi: number;
    agree: boolean;
  }> = [];

  for (const m of matched) {
    const fit = thermal.reaches[m.reachId];
    const obs = temps.get(m.gauge.id);
    if (!fit || !obs) continue;
    const tgw = thermal.cells[fit.cell]?.tgw;
    const series = air.get(fit.cell);
    if (tgw === undefined || !series) continue;

    const airEwma = ewmaLatest(series, fit.halfLife);
    if (airEwma === null) continue;

    // Gauge readings here are instantaneous and mostly late afternoon, i.e. near
    // the daily peak — so compare against the peak prediction, with the seasonal
    // offset applied. This is exactly the call the app will make.
    const month = Number(obs.when.slice(5, 7));
    const predF = cToF(predictWaterC(fit, tgw, airEwma, { month, peak: true }));
    const obsF = cToF(obs.tempC);
    const band = thermal.uncertaintyF[fit.tier];
    rows.push({
      label: `${m.water} <- ${m.gauge.name.slice(0, 34)}`,
      obsF,
      predF,
      errF: predF - obsF,
      tier: fit.tier,
      distMi: m.distMi,
      // Does the predicted verdict match the verdict the gauge implies?
      agree: verdictFor(predF, band) === verdictFor(obsF, 0.01),
    });
  }

  rows.sort((a, b) => Math.abs(b.errF) - Math.abs(a.errF));
  console.log('  reach <- gauge'.padEnd(58) + 'gauge   model    err  tier');
  for (const r of rows) {
    console.log(
      `  ${r.label.padEnd(56)}${r.obsF.toFixed(1).padStart(5)}F ${r.predF.toFixed(1).padStart(6)}F ` +
        `${(r.errF >= 0 ? '+' : '') + r.errF.toFixed(1)}F`.padStart(7) +
        `  ${r.tier}`,
    );
  }

  const errs = rows.map((r) => r.errF);
  const absErrs = errs.map(Math.abs);
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const rmse = Math.sqrt(mean(errs.map((e) => e * e)));
  const agree = rows.filter((r) => r.agree).length;

  console.log(`\n  n=${rows.length}  RMSE ${rmse.toFixed(2)}F  MAE ${mean(absErrs).toFixed(2)}F  ` +
    `bias ${(mean(errs) >= 0 ? '+' : '') + mean(errs).toFixed(2)}F  ` +
    `max|err| ${Math.max(...absErrs).toFixed(1)}F`);
  console.log(`  fishability verdict agreed with the gauge on ${agree}/${rows.length} reaches`);
}

main().catch((err) => {
  console.error('\nLive validation failed:', err);
  process.exit(1);
});
