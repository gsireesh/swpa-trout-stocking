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
  // Bordering Allegheny:
  'Armstrong',
  'Beaver',
  'Butler',
  'Washington',
  'Westmoreland',
  // Second ring, still a plausible drive from Pittsburgh:
  'Fayette',
  'Greene',
  'Indiana',
  'Lawrence',
  'Somerset',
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
 * Optional human name for the whitelisted region, since "11 Pennsylvania
 * counties" is accurate but says nothing. **Keep this truthful if you change
 * COUNTY_WHITELIST.**
 *
 * It is deliberately ignored when the whitelist is empty, which designs out the
 * mistake that actually happened: the masthead kept reading "Southwestern
 * Pennsylvania" for a while after the dataset had gone statewide.
 */
export const SCOPE_LABEL: string | null = 'Southwestern Pennsylvania';

/** Human label for the current scope. */
export function scopeLabel(): string {
  if (COUNTY_WHITELIST.length === 0) return 'Pennsylvania';
  if (SCOPE_LABEL) return SCOPE_LABEL;
  if (COUNTY_WHITELIST.length === 1) return `${COUNTY_WHITELIST[0]} County`;
  return `${COUNTY_WHITELIST.length} Pennsylvania counties`;
}

/**
 * Which county to record for a reach that PFBC labels with several.
 *
 * A reach can appear in the ArcGIS layer more than once — one row per regulation
 * designation — and those rows do not always agree on the county, because some
 * creeks cross a county line. Neshannock Creek Sec 3 is labelled both Lawrence
 * and Mercer.
 *
 * A whitelisted county wins, because that is the one the reader cares about:
 * dropping a Lawrence-accessible reach on the grounds that a duplicate row said
 * Mercer would lose real water from the view.
 */
export function preferredCounty(counties: Array<string | null>): string | null {
  const named = counties.map(canonicalCounty).filter((c): c is string => c !== null);
  if (named.length === 0) return null;
  if (COUNTY_WHITELIST.length === 0) return named[0];
  return named.find((c) => isCountyAllowed(c)) ?? named[0];
}

/** True when any of a reach's county labels is in scope. */
export function reachInScope(counties: Array<string | null>): boolean {
  if (COUNTY_WHITELIST.length === 0) return true;
  return counties.some((c) => isCountyAllowed(c));
}
