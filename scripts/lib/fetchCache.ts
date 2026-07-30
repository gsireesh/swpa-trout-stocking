/**
 * Polite, cached HTTP for the offline ETL and calibration scripts.
 *
 * Everything fetched is written to `scripts/.cache/`, so re-running an analysis
 * after a code change costs zero requests to anybody's server.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CACHE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '.cache');

export const USER_AGENT =
  'pfbc-stocking-map/0.1 (personal, non-commercial trout stocking map; results cached locally)';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fetchWithRetry(
  url: string,
  { attempts = 4, delayMs = 800 } = {},
): Promise<string> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
      // Rate limiting deserves a real pause, not the usual exponential nudge —
      // Open-Meteo's quota is weighted by response size, so a big archive
      // request can trip it even when the request count is tiny.
      if (res.status === 429 || res.status === 503) {
        const wait = 60_000 * (i + 1);
        if (i < attempts - 1) {
          console.warn(`    rate limited (${res.status}); waiting ${wait / 1000}s`);
          await sleep(wait);
          continue;
        }
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        const backoff = delayMs * Math.pow(3, i);
        console.warn(`    retry ${i + 1}/${attempts - 1} after ${backoff}ms: ${String(err)}`);
        await sleep(backoff);
      }
    }
  }
  throw lastErr ?? new Error('exhausted retries');
}

/**
 * Fetches `url`, caching the body under `scripts/.cache/<name>`.
 * Returns `{ body, cached }` so callers can pace only the real requests.
 */
export async function cachedFetch(
  name: string,
  url: string,
  opts: { refresh?: boolean; attempts?: number } = {},
): Promise<{ body: string; cached: boolean }> {
  await mkdir(dirname(join(CACHE_DIR, name)), { recursive: true });
  const file = join(CACHE_DIR, name);
  if (!opts.refresh && existsSync(file)) {
    return { body: await readFile(file, 'utf8'), cached: true };
  }
  const body = await fetchWithRetry(url, { attempts: opts.attempts });
  await writeFile(file, body, 'utf8');
  return { body, cached: false };
}

/**
 * Removes a cache entry.
 *
 * Used when a response parses as an error only after it has been written: a
 * cached outage would otherwise poison every later run.
 */
export async function discardCached(name: string): Promise<void> {
  const file = join(CACHE_DIR, name);
  if (existsSync(file)) await rm(file, { force: true });
}

/** Minimal RFC4180-ish CSV parser: handles quoted fields and embedded newlines. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field);
      field = '';
      if (row.length > 1) rows.push(row);
      row = [];
    } else if (c !== '\r') field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Parses CSV into objects keyed by header name. */
export function parseCsvRecords(text: string): Array<Record<string, string>> {
  const rows = parseCsv(text);
  if (rows.length === 0) return [];
  const header = rows[0];
  return rows.slice(1).map((r) => {
    const o: Record<string, string> = {};
    header.forEach((h, i) => (o[h] = r[i] ?? ''));
    return o;
  });
}
