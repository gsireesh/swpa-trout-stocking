/**
 * Shared configuration for both the ETL scraper (scripts/scrape.ts) and the app.
 *
 * COUNTY_WHITELIST controls which counties are included. An EMPTY array means
 * "include everything" (all 67 PA counties). Names must match the PFBC
 * `County` field exactly (title case, e.g. "Allegheny", "Westmoreland").
 *
 * The scraper uses this to decide what to fetch, so shrinking the list is free
 * but growing it requires a re-run of `npm run scrape`. The app also applies
 * the filter at load time, so you can narrow the view without re-scraping.
 */
export const COUNTY_WHITELIST: string[] = [
  'Allegheny',
  // Counties bordering Allegheny:
  'Armstrong',
  'Beaver',
  'Butler',
  'Washington',
  'Westmoreland',
  // Second ring, still within a reasonable drive of Pittsburgh:
  'Fayette',
  'Greene',
  'Indiana',
  'Lawrence',
  'Somerset',
];

/** True when `county` should be included given the whitelist (empty = allow all). */
export function isCountyAllowed(county: string | null | undefined): boolean {
  if (COUNTY_WHITELIST.length === 0) return true;
  if (!county) return false;
  return COUNTY_WHITELIST.some((c) => c.toLowerCase() === county.toLowerCase());
}

/** Stocking year to pull. PFBC publishes one ArcGIS layer per year. */
export const STOCKING_YEAR = 2026;

/** Map fallback centre when geolocation is unavailable or denied (downtown Pittsburgh). */
export const FALLBACK_CENTER = { lat: 40.4406, lon: -79.9959 };
