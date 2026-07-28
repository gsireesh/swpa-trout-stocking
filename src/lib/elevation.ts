/**
 * Elevation display, and what altitude implies about water temperature.
 *
 * Altitude is the strongest freely-available predictor of how cold a small
 * stream runs in this region. Summer water temperature falls roughly 7 °F per
 * 1,000 ft — more than twice the atmospheric lapse rate — because elevation
 * carries everything else that keeps a stream cold: high reaches are headwaters,
 * so they are smaller, steeper, more shaded and more spring-fed.
 *
 * The bands below are **observed regional averages**, not predictions for any
 * particular creek. They come from historical Water Quality Portal samples
 * measured at these elevations; see `docs/water-temperature-model.md` §11 and
 * `npm run analyze:elevation`. Presenting them as a per-reach forecast would be
 * exactly the false precision the temperature model was shelved for avoiding.
 */

export interface ElevationBand {
  /** Inclusive lower bound, feet. */
  minFt: number;
  /** Exclusive upper bound, feet; Infinity for the top band. */
  maxFt: number;
  label: string;
  /** Mean observed summer water temperature for small creeks in this band, °F. */
  summerMeanF: number;
  /** Number of small-creek monitoring sites behind that figure. */
  nSites: number;
}

/**
 * Regenerate with `npm run analyze:elevation` if the source data changes.
 * Elevations here and on each reach both come from USGS 3DEP, so the comparison
 * is like-for-like — a coarser DEM reads systematically higher in narrow valleys
 * and would shift these boundaries.
 */
export const ELEVATION_BANDS: ElevationBand[] = [
  { minFt: 0, maxFt: 1000, label: 'Valley floor', summerMeanF: 70.5, nSites: 69 },
  { minFt: 1000, maxFt: 1500, label: 'Low upland', summerMeanF: 64.3, nSites: 36 },
  { minFt: 1500, maxFt: 2000, label: 'Upland', summerMeanF: 62.0, nSites: 11 },
  { minFt: 2000, maxFt: Infinity, label: 'Plateau / ridge', summerMeanF: 58.3, nSites: 9 },
];

/**
 * Counties the bands were actually fitted on.
 *
 * The monitoring sites behind `ELEVATION_BANDS` are all in south-western PA.
 * The *mechanism* generalises — headwaters are cold everywhere — but the numbers
 * do not: at the same altitude the Northern Tier and the Poconos run colder, so
 * quoting "70 °F below 1,000 ft" for an Erie County creek would be inventing
 * precision. Outside this region the app shows the elevation and withholds the
 * temperature reading.
 *
 * Recomputing statewide is possible (`npm run analyze:elevation` with the
 * whitelist empty) but costs thousands more DEM lookups against a public
 * service, so it is a deliberate decision rather than a default.
 */
export const BAND_REGION_COUNTIES: string[] = [
  'Allegheny', 'Armstrong', 'Beaver', 'Butler', 'Fayette', 'Greene',
  'Indiana', 'Lawrence', 'Somerset', 'Washington', 'Westmoreland',
];

const BAND_REGION = new Set(BAND_REGION_COUNTIES.map((c) => c.toLowerCase()));

/** Whether the fitted temperature bands legitimately describe this county. */
export function bandsApplyTo(county: string | null | undefined): boolean {
  if (!county) return false;
  return BAND_REGION.has(county.trim().toLowerCase());
}

export function bandFor(elevationFt: number | null | undefined): ElevationBand | null {
  if (elevationFt === null || elevationFt === undefined || !Number.isFinite(elevationFt)) {
    return null;
  }
  return ELEVATION_BANDS.find((b) => elevationFt >= b.minFt && elevationFt < b.maxFt) ?? null;
}

/** Above this, released trout start dying; mirrors `thermal.ts`. */
const STRESS_F = 68;

/**
 * Coarse thermal expectation for a reach's elevation. Deliberately three-valued
 * and hedged — this is a statement about creeks at this altitude in general, not
 * a measurement of this one.
 */
export type ElevationOutlook = 'cool' | 'mixed' | 'warm';

/**
 * Margin required below the stress threshold before calling a band cold.
 *
 * The band figure is a *mean*: a band averaging 64 °F still contains plenty of
 * creeks and plenty of days above 68 °F. Requiring real headroom keeps the
 * middle band honestly hedged instead of promising cold water it can't.
 */
const COOL_MARGIN_F = 5;

export function outlookFor(band: ElevationBand | null): ElevationOutlook | null {
  if (!band) return null;
  if (band.summerMeanF <= STRESS_F - COOL_MARGIN_F) return 'cool';
  if (band.summerMeanF > STRESS_F) return 'warm';
  return 'mixed';
}

export const OUTLOOK_LABEL: Record<ElevationOutlook, string> = {
  cool: 'they usually stay cold all season',
  mixed: 'often marginal by midsummer',
  warm: 'usually too warm for trout by midsummer',
};

/**
 * Big water, by name. Rivers integrate a whole watershed, so they cool only
 * ~3 °F per 1,000 ft against ~7 °F for small creeks — the elevation bands are
 * fitted on small creeks and do not describe them. Mirrored in
 * `scripts/lib/streams.ts`, which uses the same distinction for site matching.
 */
export const isBigWater = (name: string): boolean =>
  /\briver\b|\blake\b|\breservoir\b/i.test(name);

export const formatFeet = (ft: number): string => `${Math.round(ft).toLocaleString()} ft`;

/**
 * A reach spans a gradient, so a single number understates it. Shows a range
 * when the drop is big enough to matter, otherwise just the midpoint.
 */
export function formatElevation(
  elevation: { low: number; high: number; mid: number } | null,
): string {
  if (!elevation) return '—';
  if (elevation.high - elevation.low >= 100) {
    return `${Math.round(elevation.low).toLocaleString()}–${formatFeet(elevation.high)}`;
  }
  return formatFeet(elevation.mid);
}
