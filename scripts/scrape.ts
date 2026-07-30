/**
 * ETL: builds `public/data/stockings.json` from two PFBC sources.
 *
 *   1. ArcGIS `TroutStockedSections_<year>` — real polyline geometry for each
 *      stocked reach, plus county, length, regulations and season fish totals.
 *   2. `TroutStocking_ATW_GIS_RFP.aspx?RFP_WaterID=N` — the dated stocking
 *      events (date, species, meeting place, time, hatchery) for one water.
 *
 * The two are joined on (RFP_WaterID, section number).
 *
 * This is deliberately run by hand, not by the app at runtime. Every fetched
 * page is cached under `scripts/.cache/`, so re-running is free and PFBC only
 * ever sees one pass. Use `--refresh` to bypass the cache when the schedule
 * actually changes (they publish it once a year, with occasional reschedules).
 *
 *   npm run scrape              # use cache where present
 *   npm run scrape -- --refresh # re-fetch everything
 *   npm run scrape -- --limit 5 # only the first 5 waters, for a smoke test
 */
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  COUNTY_WHITELIST,
  STOCKING_YEAR,
  canonicalCounty,
  preferredCounty,
  reachInScope,
} from '../src/config.ts';
import { cachedFetch, discardCached } from './lib/fetchCache.ts';
import { getElevationsFt, samplePoints } from './lib/elevation.ts';
import { maxDeviationM, simplifyPaths } from './lib/simplify.ts';
import type { Dataset, LatLng, Path, Section, StockingEvent, Species } from '../src/types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const CACHE_DIR = join(HERE, '.cache');
const OUT_FILE = join(ROOT, 'public', 'data', 'stockings.json');

const ARCGIS_LAYER =
  `https://fbweb.pa.gov/arcgis/rest/services/PFBC_Map_Services/TroutStockedSections_${STOCKING_YEAR}/MapServer/0`;
const SCHEDULE_PAGE = 'https://fbweb.pa.gov/stocking/TroutStocking_ATW_GIS_RFP.aspx';

/** Be a good citizen: identify ourselves and leave a gap between requests. */
const USER_AGENT =
  'pfbc-stocking-map/0.1 (personal, non-commercial trout stocking map; one pass, results cached locally)';
const DELAY_MS = 800;

/**
 * Points sampled along each reach for the elevation range.
 *
 * Three, not five: stream elevation falls monotonically downstream, so the two
 * limits plus the midpoint already bracket the range. Statewide that is ~2,000
 * fewer lookups against a public USGS service for negligible extra information.
 */
const ELEVATION_SAMPLES = 3;

/**
 * Polyline simplification tolerance, metres.
 *
 * The entire dataset loads on first paint and stream vertices dominate it. PFBC's
 * digitising leaves a third of its vertices within ~0.7 m of the line through
 * their neighbours, so 3 m is shape-preserving compaction, not a quality trade —
 * it is under one screen pixel at any zoom the app uses. Larger tolerances get
 * diminishing returns (10 m buys only another 6%).
 */
const SIMPLIFY_TOLERANCE_M = 3;

const args = process.argv.slice(2);
const REFRESH = args.includes('--refresh');
/** Permits a run that shrinks the dataset, e.g. a deliberate scope reduction. */
const ALLOW_SHRINK = args.includes('--allow-shrink');
const LIMIT = (() => {
  const i = args.indexOf('--limit');
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : Infinity;
})();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// HTML helpers
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", ndash: '–', mdash: '—',
};

function unescapeHtml(s: string): string {
  return s.replace(/&(#?\w+);/g, (m, e: string) => {
    if (ENTITIES[e]) return ENTITIES[e];
    if (e.startsWith('#')) {
      const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return m;
  });
}

/** Visible text of an HTML fragment, with tag boundaries collapsed to single spaces. */
function textOf(html: string): string {
  return unescapeHtml(html.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Cell contents of a single `<tr>` fragment, for `td` or `th`. */
function cellsOf(rowHtml: string, tag: 'td' | 'th'): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(rowHtml))) out.push(m[1]);
  return out;
}

/** Rows of a table fragment. Assumes the fragment has no nested tables. */
function rowsOf(tableHtml: string): string[] {
  return tableHtml.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
}

/**
 * PFBC links each section limit to Google Maps, which is where the endpoint
 * coordinates live: `maps?q=40.62222300,-79.90889000+(Deer Creek - Section 2)`.
 */
function coordsFromCell(cellHtml: string): { lat: number | null; lon: number | null } {
  const m = cellHtml.match(/maps\?q=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (m) return { lat: Number(m[1]), lon: Number(m[2]) };
  // Fall back to the visible "Lat: 40.6222, Long: -79.9089" label.
  const t = textOf(cellHtml).match(/Lat:\s*(-?\d+(?:\.\d+)?),\s*Long:\s*(-?\d+(?:\.\d+)?)/i);
  return t ? { lat: Number(t[1]), lon: Number(t[2]) } : { lat: null, lon: null };
}

/** The label before the coordinate link, e.g. "SR 0910 bridge at Martin Road intersection". */
function limitDescription(cellHtml: string): string | null {
  const span = cellHtml.match(/<span\b[^>]*>([\s\S]*?)<\/span>/i);
  const raw = textOf(span ? span[1] : cellHtml).replace(/:$/, '').trim();
  return raw || null;
}

/** `03/03/26` -> `2026-03-03`. Returns null for anything unparseable. */
function parseDate(s: string): string | null {
  const m = s.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (!m) return null;
  const [, mm, dd, yy] = m;
  const year = yy.length === 2 ? 2000 + Number(yy) : Number(yy);
  const pad = (n: string) => n.padStart(2, '0');
  return `${year}-${pad(mm)}-${pad(dd)}`;
}

// ---------------------------------------------------------------------------
// Schedule page parsing
// ---------------------------------------------------------------------------

/**
 * The nested "Stocking Events" grid has a *variable* column set — PFBC omits
 * "Revisions" and "Week Of" when no row in that grid needs them, so four
 * distinct header layouts appear across the site. Columns are therefore located
 * by header label rather than by fixed index.
 */
const SPECIES_HEADERS: ReadonlyArray<[string, Species]> = [
  ['brk', 'brook'],
  ['brn', 'brown'],
  ['rbow', 'rainbow'],
  ['gld', 'golden'],
];

/** Maps normalised header label -> column index for one grid. */
type ColumnMap = Map<string, number>;

function headerMap(cells: string[]): ColumnMap {
  const map: ColumnMap = new Map();
  cells.forEach((c, i) => map.set(textOf(c).toLowerCase(), i));
  return map;
}

/** Cell text for a header label, or '' when that column is absent. */
function cell(td: string[], cols: ColumnMap, label: string): string {
  const i = cols.get(label);
  return i === undefined || i >= td.length ? '' : textOf(td[i]);
}

export interface ParsedSection {
  water: string;
  secNum: number;
  upperDesc: string | null;
  upperLat: number | null;
  upperLon: number | null;
  lowerDesc: string | null;
  lowerLat: number | null;
  lowerLon: number | null;
  regulation: string | null;
  events: StockingEvent[];
}

/**
 * Parses one `TroutStocking_ATW_GIS_RFP.aspx` page.
 *
 * The page is an ASP.NET GridView (`GridView1`) with one row per section, each
 * carrying a nested child GridView of stocking events. ASP.NET names the child
 * grids `GridView1_ChildGridView1_<parentRowIndex>`, which is what lets us pair
 * events to the right section. Child grids are lifted out first so the nested
 * `<tr>`s don't confuse parsing of the parent rows.
 */
export function parseSchedulePage(html: string): ParsedSection[] {
  // 1. Pull out the child grids, remembering their parent row index.
  const childEvents = new Map<number, StockingEvent[]>();
  const childRe =
    /<table\b[^>]*id="GridView1_ChildGridView1_(\d+)"[^>]*>([\s\S]*?)<\/table>/gi;
  let cm: RegExpExecArray | null;
  const childSpans: Array<[number, number]> = [];
  while ((cm = childRe.exec(html))) {
    const parentIndex = Number(cm[1]);
    childEvents.set(parentIndex, parseEventRows(cm[2]));
    childSpans.push([cm.index, cm.index + cm[0].length]);
  }

  // 2. Blank the child grids out of the document (back-to-front to keep offsets valid).
  let stripped = html;
  for (const [start, end] of childSpans.reverse()) {
    stripped = stripped.slice(0, start) + stripped.slice(end);
  }

  // 3. Parse the parent grid. Data rows are those with `td`s, in document order.
  const parentTable = stripped.match(
    /<table\b[^>]*id="GridView1"[^>]*>([\s\S]*?)<\/table>/i,
  );
  if (!parentTable) return [];

  const out: ParsedSection[] = [];
  let cols: ColumnMap | null = null;
  let dataRowIndex = 0;

  for (const row of rowsOf(parentTable[1])) {
    const th = cellsOf(row, 'th');
    if (th.length) {
      cols = headerMap(th);
      continue;
    }
    const td = cellsOf(row, 'td');
    if (!cols || td.length < 4) continue;

    // The grid ends with a blank footer row (all &nbsp;). ASP.NET does not count
    // it as a data item, so it must not consume a child-grid index either —
    // otherwise every subsequent row's events would attach to the wrong reach.
    const water = cell(td, cols, 'body of water');
    if (!water) continue;
    const index = dataRowIndex++;

    const upperCell = td[cols.get('upper limit') ?? 2] ?? '';
    const lowerCell = td[cols.get('lower limit') ?? 3] ?? '';
    const upper = coordsFromCell(upperCell);
    const lower = coordsFromCell(lowerCell);
    const secNum = Number(cell(td, cols, 'sec'));

    out.push({
      water,
      secNum: Number.isFinite(secNum) ? secNum : 0,
      upperDesc: limitDescription(upperCell),
      upperLat: upper.lat,
      upperLon: upper.lon,
      lowerDesc: limitDescription(lowerCell),
      lowerLat: lower.lat,
      lowerLon: lower.lon,
      regulation: cell(td, cols, 'regulation') || null,
      events: childEvents.get(index) ?? [],
    });
  }
  return out;
}

function parseEventRows(childTableHtml: string): StockingEvent[] {
  const events: StockingEvent[] = [];
  let cols: ColumnMap | null = null;

  for (const row of rowsOf(childTableHtml)) {
    const th = cellsOf(row, 'th');
    if (th.length) {
      cols = headerMap(th);
      continue;
    }
    const td = cellsOf(row, 'td');
    if (!cols || td.length < 4) continue;
    const c = cols;

    // A trip is dated either exactly ("Date") or loosely ("Week Of"). Rows in a
    // week-of grid leave "Date" blank, so both have to be checked.
    const exact = parseDate(cell(td, c, 'date'));
    const week = parseDate(cell(td, c, 'week of'));
    const date = exact ?? week;
    if (!date) continue;

    const species = SPECIES_HEADERS.filter(([h]) => /x/i.test(cell(td, c, h))).map(([, s]) => s);

    events.push({
      date,
      precision: exact ? 'day' : 'week',
      county: cell(td, c, 'county') || null,
      species,
      meetingPlace: cell(td, c, 'meeting place') || null,
      time: cell(td, c, 'time') || null,
      hatchery: cell(td, c, 'hatchery') || null,
      note: cell(td, c, 'revisions') || null,
    });
  }
  return events;
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

async function fetchWithRetry(url: string, attempts = 3): Promise<string> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        const backoff = DELAY_MS * Math.pow(3, i);
        console.warn(`    retry ${i + 1}/${attempts - 1} after ${backoff}ms: ${String(err)}`);
        await sleep(backoff);
      }
    }
  }
  throw lastErr;
}

/** Fetches a water's schedule page, reading from / writing to the on-disk cache. */
async function getSchedulePage(waterId: number): Promise<{ html: string; cached: boolean }> {
  const file = join(CACHE_DIR, `water-${waterId}.html`);
  if (!REFRESH && existsSync(file)) {
    return { html: await readFile(file, 'utf8'), cached: true };
  }
  const html = await fetchWithRetry(`${SCHEDULE_PAGE}?RFP_WaterID=${waterId}`);
  await writeFile(file, html, 'utf8');
  return { html, cached: false };
}

interface ArcRow {
  attributes: Record<string, string | number | null>;
  geometry?: { paths?: number[][][] };
}

/** Pages through the ArcGIS layer, honouring the county whitelist. */
/**
 * Every stocked section in the state, cached to disk.
 *
 * Always queried statewide and filtered locally, for three reasons: it is a
 * single request either way (1,031 rows fits one page), one cached response then
 * serves any county whitelist, and re-running the ETL after a code change stops
 * hitting PFBC at all. Previously this was the one uncached source, so every run
 * re-queried them.
 */
async function fetchSections(): Promise<ArcRow[]> {
  const rows: ArcRow[] = [];
  const pageSize = 1000;

  for (let offset = 0; ; offset += pageSize) {
    const params = new URLSearchParams({
      where: '1=1',
      outFields: '*',
      returnGeometry: 'true',
      outSR: '4326',
      f: 'json',
      resultOffset: String(offset),
      resultRecordCount: String(pageSize),
    });
    const { body, cached } = await cachedFetch(
      `arcgis-sections-${STOCKING_YEAR}-${offset}.json`,
      `${ARCGIS_LAYER}/query?${params}`,
      { refresh: REFRESH },
    );

    const json = JSON.parse(body) as {
      features?: ArcRow[];
      exceededTransferLimit?: boolean;
      error?: { message?: string };
      status?: string;
      messages?: string[];
    };

    /*
     * PFBC serves outages as HTTP 200 with `{status:"error", messages:[...]}` —
     * not the `{error:{...}}` shape ArcGIS documents. Missing that once meant a
     * server outage parsed as "zero sections" and quietly overwrote a good
     * dataset with an empty one, so both shapes are checked and an empty first
     * page is treated as a failure rather than a result.
     */
    if (json.error || json.status === 'error') {
      await discardCached(`arcgis-sections-${STOCKING_YEAR}-${offset}.json`);
      throw new Error(
        `ArcGIS error: ${json.error?.message ?? json.messages?.join('; ') ?? 'unknown'}`,
      );
    }

    const batch = json.features ?? [];
    if (offset === 0 && batch.length === 0) {
      await discardCached(`arcgis-sections-${STOCKING_YEAR}-${offset}.json`);
      throw new Error(
        'ArcGIS returned no sections at all. The layer is empty or the service is ' +
          'unavailable; refusing to continue rather than emit an empty dataset.',
      );
    }

    rows.push(...batch);
    if (batch.length < pageSize && !json.exceededTransferLimit) break;
    if (!cached) await sleep(DELAY_MS);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const str = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.trim() : v == null ? '' : String(v);
  return s ? s : null;
};

/**
 * ArcGIS returns `[lon, lat]` at full float precision; the app wants
 * `[lat, lon]`. Rounded to 5 decimals (~1 m), which is well inside the accuracy
 * of the source geometry and roughly halves the size of the shipped JSON.
 */
const round5 = (n: number) => Math.round(n * 1e5) / 1e5;

function toPaths(geometry: ArcRow['geometry']): Path[] {
  if (!geometry?.paths) return [];
  return geometry.paths
    .map((path) =>
      path
        .filter((pt) => Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
        .map((pt): LatLng => [round5(pt[1]), round5(pt[0])]),
    )
    .filter((p) => p.length >= 2);
}

/** Pennsylvania's extent, padded. Used to reject corrupt source coordinates. */
const PA_BOUNDS = { minLat: 39.5, maxLat: 42.5, minLon: -81.0, maxLon: -74.5 };

function inPennsylvania(lat: number | null, lon: number | null): boolean {
  if (lat === null || lon === null) return false;
  return (
    lat >= PA_BOUNDS.minLat &&
    lat <= PA_BOUNDS.maxLat &&
    lon >= PA_BOUNDS.minLon &&
    lon <= PA_BOUNDS.maxLon
  );
}

/** The point half way along the longest path, by cumulative distance. */
function geometricMidpoint(paths: Path[]): LatLng | null {
  const longest = paths.reduce<Path>((a, b) => (b.length > a.length ? b : a), []);
  if (longest.length === 0) return null;
  if (longest.length === 1) return longest[0];

  const step = (a: LatLng, b: LatLng) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  let total = 0;
  for (let i = 1; i < longest.length; i++) total += step(longest[i - 1], longest[i]);

  let walked = 0;
  for (let i = 1; i < longest.length; i++) {
    const d = step(longest[i - 1], longest[i]);
    if (walked + d >= total / 2) {
      const t = d === 0 ? 0 : (total / 2 - walked) / d;
      const a = longest[i - 1];
      const b = longest[i];
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
    walked += d;
  }
  return longest[longest.length - 1];
}

/**
 * A representative point for the reach.
 *
 * PFBC's own `Mid_Lat`/`Mid_Long` columns are corrupt on at least one row (a
 * longitude of 259.66), so the geometry is trusted first and the published
 * midpoint is only a fallback — and only when it actually lands in the state.
 */
function midpointOf(paths: Path[], attrs: Record<string, unknown>): LatLng | null {
  const fromGeometry = geometricMidpoint(paths);
  if (fromGeometry) return [round5(fromGeometry[0]), round5(fromGeometry[1])];

  const candidates: Array<[number | null, number | null]> = [
    [num(attrs.Mid_Lat), num(attrs.Mid_Long)],
    [num(attrs.WtrLatDD), num(attrs.WtrLonDD)],
  ];
  for (const [lat, lon] of candidates) {
    if (inPennsylvania(lat, lon)) return [round5(lat!), round5(lon!)];
  }
  return null;
}

/** True when the whitelist differs from the one that produced the file on disk. */
function countyChanged(previous: Dataset): boolean {
  const before = [...(previous.counties ?? [])].sort().join('|');
  const now = [...COUNTY_WHITELIST].sort().join('|');
  return before !== now;
}

const eventKey = (e: StockingEvent) =>
  `${e.date}|${e.precision}|${e.time ?? ''}|${e.meetingPlace ?? ''}`;

async function main() {
  await mkdir(CACHE_DIR, { recursive: true });
  await mkdir(dirname(OUT_FILE), { recursive: true });

  const scope =
    COUNTY_WHITELIST.length === 0 ? 'ALL counties (statewide)' : COUNTY_WHITELIST.join(', ');
  console.log(`PFBC stocking ETL — ${STOCKING_YEAR}`);
  console.log(`  counties: ${scope}`);

  console.log('\n[1/4] Fetching stream section geometry from ArcGIS…');
  const arcRows = await fetchSections();
  console.log(`  ${arcRows.length} section rows statewide`);

  // PFBC's layer holds several rows per reach — one per regulation designation
  // covering it — with slightly different digitised geometry. Group by GIS key,
  // then take the richest geometry and the union of the regulations.
  const grouped = new Map<string, ArcRow[]>();
  for (const row of arcRows) {
    const a = row.attributes;
    if (num(a.RFP_WaterID) === null || num(a.SecNum) === null || !str(a.WtrName)) continue;
    const id = `${num(a.RFP_WaterID)}-${num(a.SecNum)}`;
    const bucket = grouped.get(id);
    if (bucket) bucket.push(row);
    else grouped.set(id, [row]);
  }

  const sections = new Map<string, Section>();
  let droppedNoLocation = 0;
  let droppedOutOfScope = 0;

  for (const [id, rows] of grouped) {
    // Scope is decided from every label a reach carries, not just whichever row
    // wins on geometry: some creeks cross a county line and PFBC labels the
    // duplicate rows differently.
    const countyLabels = rows.map((r) => canonicalCounty(str(r.attributes.County)));
    if (!reachInScope(countyLabels)) {
      droppedOutOfScope++;
      continue;
    }
    const vertices = (r: ArcRow) => toPaths(r.geometry).reduce((n, p) => n + p.length, 0);
    const best = rows.reduce((a, b) => (vertices(b) > vertices(a) ? b : a));
    const a = best.attributes;
    const paths = toPaths(best.geometry);

    const midpoint = midpointOf(paths, a);
    if (!midpoint) {
      droppedNoLocation++;
      continue;
    }

    const regulations: Section['regulations'] = [];
    for (const r of rows) {
      const name = str(r.attributes.Reg_Name);
      if (!name || regulations.some((x) => x.name === name)) continue;
      regulations.push({ name, link: str(r.attributes.Reg_Link) });
    }
    regulations.sort((x, y) => x.name.localeCompare(y.name));

    const limit = (
      desc: unknown,
      lat: unknown,
      lon: unknown,
    ): Section['upper'] => {
      const la = num(lat);
      const lo = num(lon);
      const valid = inPennsylvania(la, lo);
      return { description: str(desc), lat: valid ? la : null, lon: valid ? lo : null };
    };

    sections.set(id, {
      id,
      waterId: num(a.RFP_WaterID)!,
      water: str(a.WtrName)!,
      secNum: num(a.SecNum)!,
      county: preferredCounty(countyLabels),
      upper: limit(a.SecUpper_1, a.UL_Lat_GIS, a.UL_Long_GI),
      lower: limit(a.SecLower_1, a.LL_Lat_GIS, a.LL_Long_GI),
      lengthMiles: num(a.Length_MI_),
      elevationFt: null, // filled in by step 3
      midpoint,
      paths,
      regulations,
      specialRegs: rows.some((r) => str(r.attributes.SpecReg)?.toUpperCase() === 'Y'),
      totals: {
        adult: num(a.TotalAdultStocked_minusBrood),
        brook: num(a.TotalBrookStocked),
        brown: num(a.TotalBrownStocked),
        rainbow: num(a.TotalRainbowStocked),
        golden: num(a.TotalGoldenStocked),
        brood: num(a.TotalBroodStocked),
      },
      events: [],
    });
  }
  console.log(`  ${sections.size} distinct reaches (from ${arcRows.length} rows)`);
  if (droppedOutOfScope) console.log(`  ${droppedOutOfScope} reaches outside the whitelist`);
  if (droppedNoLocation) console.log(`  ${droppedNoLocation} dropped: no usable location`);

  const waterIds = [...new Set([...sections.values()].map((s) => s.waterId))]
    .sort((a, b) => a - b)
    .slice(0, LIMIT);

  console.log(`\n[2/4] Fetching stocking schedules for ${waterIds.length} waters…`);
  let fetched = 0;
  let cachedCount = 0;
  let matched = 0;
  let orphaned = 0;

  for (const [i, waterId] of waterIds.entries()) {
    const { html, cached } = await getSchedulePage(waterId);
    if (cached) cachedCount++;
    else fetched++;

    const parsed = parseSchedulePage(html);
    for (const ps of parsed) {
      const section = sections.get(`${waterId}-${ps.secNum}`);
      if (!section) {
        // Either outside the county whitelist, or a section the schedule page
        // lists that the year's geometry layer has no polyline for.
        orphaned += ps.events.length;
        continue;
      }
      // Fill in endpoint detail from the schedule page where ArcGIS lacks it.
      if (section.upper.lat === null && inPennsylvania(ps.upperLat, ps.upperLon)) {
        section.upper = { description: ps.upperDesc, lat: ps.upperLat, lon: ps.upperLon };
      }
      if (section.lower.lat === null && inPennsylvania(ps.lowerLat, ps.lowerLon)) {
        section.lower = { description: ps.lowerDesc, lat: ps.lowerLat, lon: ps.lowerLon };
      }
      const seen = new Set(section.events.map(eventKey));
      for (const e of ps.events) {
        if (seen.has(eventKey(e))) continue;
        seen.add(eventKey(e));
        section.events.push(e);
        matched++;
      }
    }

    const n = i + 1;
    if (n % 20 === 0 || n === waterIds.length) {
      console.log(`  ${n}/${waterIds.length} waters (${fetched} fetched, ${cachedCount} cached)`);
    }
    if (!cached && n < waterIds.length) await sleep(DELAY_MS);
  }

  console.log(`  ${matched} stocking events matched to sections`);
  if (orphaned) {
    console.log(`  ${orphaned} events skipped (no matching reach in the geometry layer)`);
  }

  // Elevation is the strongest free predictor of how cold a small stream runs
  // (~7 F per 1000 ft), so it is worth a DEM lookup per reach. Sampled at
  // several points because a single midpoint says little about a six-mile reach.
  console.log('\n[3/4] Looking up reach elevations…');
  const keep = [...sections.values()].filter((s) => s.events.length > 0);
  const elevationRequests: Array<{ section: Section; points: Array<{ lat: number; lon: number }> }> = [];
  for (const section of keep) {
    const pts = section.paths.length
      ? samplePoints(section.paths, ELEVATION_SAMPLES)
      : [{ lat: section.midpoint[0], lon: section.midpoint[1] }];
    if (pts.length) elevationRequests.push({ section, points: pts });
  }
  const flat = elevationRequests.flatMap((r) => r.points);
  const elevations = await getElevationsFt(flat, { label: `${keep.length} reaches` });

  let cursor = 0;
  let withElevation = 0;
  const sourceCounts = new Map<string, number>();
  for (const req of elevationRequests) {
    const slice = elevations.slice(cursor, cursor + req.points.length);
    cursor += req.points.length;
    const fts = slice.map((p) => p.ft).filter((v): v is number => v !== null);
    for (const p of slice) sourceCounts.set(p.source, (sourceCounts.get(p.source) ?? 0) + 1);
    if (fts.length === 0) continue;
    // `mid` is the elevation at the reach's midpoint where available, since a
    // mean would be pulled around by uneven vertex spacing.
    const midPoint = slice[Math.floor(slice.length / 2)];
    req.section.elevationFt = {
      low: Math.min(...fts),
      high: Math.max(...fts),
      mid: midPoint.ft ?? Math.round(fts.reduce((a, b) => a + b, 0) / fts.length),
    };
    withElevation++;
  }
  console.log(`  ${withElevation}/${keep.length} reaches have an elevation`);
  console.log(`  point sources: ${[...sourceCounts].map(([k, v]) => `${k}=${v}`).join(', ')}`);

  console.log('\n[4/4] Simplifying geometry and writing dataset…');
  let verticesBefore = 0;
  let verticesAfter = 0;
  let worstDeviation = 0;
  for (const section of keep) {
    const before = section.paths;
    verticesBefore += before.reduce((n, p) => n + p.length, 0);
    const after = simplifyPaths(before, SIMPLIFY_TOLERANCE_M);
    for (const [i, path] of after.entries()) {
      if (before[i]) worstDeviation = Math.max(worstDeviation, maxDeviationM(before[i], path));
    }
    section.paths = after;
    verticesAfter += after.reduce((n, p) => n + p.length, 0);
  }
  console.log(
    `  ${verticesBefore} -> ${verticesAfter} vertices ` +
      `(-${(100 * (1 - verticesAfter / verticesBefore)).toFixed(0)}%), ` +
      `worst deviation ${worstDeviation.toFixed(1)} m`,
  );
  const all = keep;
  for (const s of all) s.events.sort((a, b) => a.date.localeCompare(b.date));
  all.sort((a, b) => a.water.localeCompare(b.water) || a.secNum - b.secNum);

  /*
   * Refuse to replace a good dataset with a collapsed one.
   *
   * A PFBC outage returned HTTP 200 with an error body, which parsed as "zero
   * sections" and overwrote a working 1,022-reach file with an empty one. The
   * error shape is now detected upstream, but this is the backstop: any run that
   * loses most of what is already on disk is a bug or an outage, not a result.
   * `--allow-shrink` is the escape hatch for a deliberate scope reduction.
   */
  // An empty dataset is never a legitimate result — the app would render nothing.
  // Checked unconditionally, because the run that caused this changed the county
  // whitelist at the same moment the service went down, so any "did the scope
  // change?" exemption would have waved it straight through.
  if (all.length === 0) {
    throw new Error(
      'refusing to write: 0 reaches. Either the whitelist matches nothing, or a ' +
        'source failed. Check the county names against PA_COUNTIES.',
    );
  }

  if (existsSync(OUT_FILE) && !ALLOW_SHRINK) {
    let previous: Dataset | null = null;
    try {
      previous = JSON.parse(await readFile(OUT_FILE, 'utf8')) as Dataset;
    } catch {
      // An unreadable previous file is not a reason to block a good write.
    }
    const before = previous?.sections?.length ?? 0;
    // A changed whitelist is expected to change the count, so only compare when
    // the scope is the same.
    if (previous && before > 0 && !countyChanged(previous) && all.length < before * 0.5) {
      throw new Error(
        `refusing to write: ${all.length} reaches would replace ${before} already on ` +
          'disk at the same scope. Re-run with --allow-shrink if that is intended.',
      );
    }
  }

  const dataset: Dataset = {
    generatedAt: new Date().toISOString(),
    stockingYear: STOCKING_YEAR,
    counties: COUNTY_WHITELIST,
    sections: all,
  };
  await writeFile(OUT_FILE, JSON.stringify(dataset), 'utf8');

  const withoutEvents = sections.size - all.length;
  const withoutGeometry = all.filter((s) => s.paths.length === 0).length;
  const bytes = (await readFile(OUT_FILE)).byteLength;

  console.log(`  ${all.length} sections, ${matched} events -> ${OUT_FILE}`);
  console.log(`  ${(bytes / 1024).toFixed(0)} KiB`);
  if (withoutEvents) console.log(`  (${withoutEvents} sections dropped: no scheduled stockings)`);
  if (withoutGeometry) console.log(`  (${withoutGeometry} sections have no polyline geometry)`);

  const cacheFiles = (await readdir(CACHE_DIR)).length;
  console.log(`\nDone. ${cacheFiles} pages cached in scripts/.cache — re-runs won't re-fetch.`);
}

// Only run when invoked directly, so the parser can be imported by tests.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('\nETL failed:', err);
    process.exit(1);
  });
}
