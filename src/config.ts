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
  // Empty = statewide, all 67 counties. Narrow this to a subset of PA_COUNTIES
  // to shrink the view without re-scraping; growing it needs `npm run scrape`.
];

/**
 * All 67 Pennsylvania counties, canonically spelled.
 *
 * PFBC's own `County` field is not clean — it contains `' Union'` with a leading
 * space and `'CAMBRIA'` in caps. The ETL maps values through this list so the
 * dataset carries one spelling per county; without it, a whitelist containing
 * "Union" would silently drop a section, and the UI would print a leading space.
 */
export const PA_COUNTIES: string[] = [
  'Adams', 'Allegheny', 'Armstrong', 'Beaver', 'Bedford', 'Berks', 'Blair',
  'Bradford', 'Bucks', 'Butler', 'Cambria', 'Cameron', 'Carbon', 'Centre',
  'Chester', 'Clarion', 'Clearfield', 'Clinton', 'Columbia', 'Crawford',
  'Cumberland', 'Dauphin', 'Delaware', 'Elk', 'Erie', 'Fayette', 'Forest',
  'Franklin', 'Fulton', 'Greene', 'Huntingdon', 'Indiana', 'Jefferson',
  'Juniata', 'Lackawanna', 'Lancaster', 'Lawrence', 'Lebanon', 'Lehigh',
  'Luzerne', 'Lycoming', 'McKean', 'Mercer', 'Mifflin', 'Monroe', 'Montgomery',
  'Montour', 'Northampton', 'Northumberland', 'Perry', 'Philadelphia', 'Pike',
  'Potter', 'Schuylkill', 'Snyder', 'Somerset', 'Sullivan', 'Susquehanna',
  'Tioga', 'Union', 'Venango', 'Warren', 'Washington', 'Wayne', 'Westmoreland',
  'Wyoming', 'York',
];

const CANONICAL_COUNTY = new Map(PA_COUNTIES.map((c) => [c.toLowerCase(), c]));

/**
 * PFBC's county value, cleaned to a canonical spelling. Returns the trimmed
 * original when it matches no known county, so unexpected values stay visible
 * rather than silently becoming null.
 */
export function canonicalCounty(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  return CANONICAL_COUNTY.get(trimmed.toLowerCase()) ?? trimmed;
}

/** True when `county` should be included given the whitelist (empty = allow all). */
export function isCountyAllowed(county: string | null | undefined): boolean {
  if (COUNTY_WHITELIST.length === 0) return true;
  const name = canonicalCounty(county);
  if (!name) return false;
  return COUNTY_WHITELIST.some((c) => c.trim().toLowerCase() === name.toLowerCase());
}

/** Stocking year to pull. PFBC publishes one ArcGIS layer per year. */
export const STOCKING_YEAR = 2026;

/** Map fallback centre when geolocation is unavailable or denied (downtown Pittsburgh). */
export const FALLBACK_CENTER = { lat: 40.4406, lon: -79.9959 };

/**
 * Human label for the current scope, derived from the whitelist so it cannot go
 * stale when the scope changes. The masthead said "Southwestern Pennsylvania"
 * for a while after the dataset went statewide.
 */
export function scopeLabel(): string {
  if (COUNTY_WHITELIST.length === 0) return 'Pennsylvania';
  if (COUNTY_WHITELIST.length === 1) return `${COUNTY_WHITELIST[0]} County`;
  return `${COUNTY_WHITELIST.length} Pennsylvania counties`;
}
