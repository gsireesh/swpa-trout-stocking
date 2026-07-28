/**
 * Water-temperature estimation, shared by the app and the validation script.
 *
 * Coefficients come from `public/data/thermal.json`, fitted offline by
 * `scripts/calibrate.ts` against ~8 years of Water Quality Portal samples. At
 * runtime all this needs is recent daily mean air temperature, which is one
 * cheap keyless request.
 *
 *     Tw = w · Tgw + (1 − w) · EWMA_h(Tair) + c
 *
 * The estimate is deliberately never surfaced as a bare number: held-out error
 * is 3.5-5.5 °F depending on tier, which is the wrong precision to imply when
 * someone is deciding whether releasing a trout will kill it.
 */

export type ThermalTier = 'own-history' | 'nearest-site' | 'regional';

export interface ReachFit {
  /** Groundwater weight in [0,1]: how much the reach resists air temperature. */
  w: number;
  /** Residual offset, °C, fitted across all months. */
  c: number;
  /**
   * Summer-specific offset, °C. A single linear air/water fit spanning all
   * seasons systematically underpredicts summer — the real relationship flattens
   * at both ends — so the warm months get their own level. Measured against
   * independent USGS gauges, this removed most of a 2.8 °F summer cold bias.
   */
  cSummer?: number;
  /** Air-temperature memory, days. */
  halfLife: number;
  tier: ThermalTier;
  /** Grid cell key, into `ThermalData.cells`. */
  cell: string;
  nSamples: number;
  nSites?: number;
  nearestSiteName?: string | null;
  nearestSiteMi?: number | null;
  donorSiteName?: string | null;
  donorSiteMi?: number | null;
}

export interface ThermalData {
  generatedAt: string;
  window: { start: string; end: string };
  model: string;
  /** Held-out summer RMSE in °F, per tier. Drives the band shown in the UI. */
  uncertaintyF: Record<ThermalTier, number>;
  cells: Record<string, { tgw: number } | null>;
  reaches: Record<string, ReachFit>;
}

/** Trout thermal thresholds, °F. Released fish start dying above ~68. */
export const GOOD_MAX_F = 65;
export const STRESS_F = 68;
export const LETHAL_F = 75;

export const cToF = (c: number) => (c * 9) / 5 + 32;

/**
 * Exponentially weighted mean of a daily series, most recent value last.
 * Returns the weighting evaluated at the final day.
 */
export function ewmaLatest(dailyMeanC: number[], halfLifeDays: number): number | null {
  const vals = dailyMeanC.filter((v) => Number.isFinite(v));
  if (vals.length === 0) return null;
  if (halfLifeDays <= 0) return vals[vals.length - 1];
  const alpha = 1 - Math.exp(-Math.LN2 / halfLifeDays);
  let acc = vals[0];
  for (const v of vals) acc = alpha * v + (1 - alpha) * acc;
  return acc;
}

/**
 * How much warmer a stream's daily maximum runs than its daily mean, °C.
 * Measured at 30 regional USGS gauges over eight summers (+2.1 °F).
 */
export const PEAK_OFFSET_C = 2.12 / 1.8;

const SUMMER_MONTHS = new Set([6, 7, 8, 9]);
export const isSummerMonth = (month: number) => SUMMER_MONTHS.has(month);

export interface PredictOptions {
  /** 1-12. Selects the seasonal offset. */
  month?: number;
  /**
   * Estimate the afternoon peak rather than the daily average. This is the
   * quantity that decides whether a released trout survives, so it is the
   * default for anything shown to an angler.
   */
  peak?: boolean;
}

export function predictWaterC(
  fit: ReachFit,
  tgwC: number,
  airEwmaC: number,
  opts: PredictOptions = {},
): number {
  const summer = opts.month !== undefined && isSummerMonth(opts.month);
  const offset = summer && fit.cSummer !== undefined ? fit.cSummer : fit.c;
  const base = fit.w * tgwC + (1 - fit.w) * airEwmaC + offset;
  return opts.peak ? base + PEAK_OFFSET_C : base;
}

export type Verdict = 'good' | 'marginal' | 'too-warm' | 'unknown';

/**
 * Turns an estimate plus its uncertainty into the decision an angler actually
 * makes. The band matters: when the interval straddles the stress threshold the
 * honest answer is "too close to call", not a confident side.
 */
export function verdictFor(estimateF: number, uncertaintyF: number): Verdict {
  const low = estimateF - uncertaintyF;
  const high = estimateF + uncertaintyF;
  if (high < GOOD_MAX_F) return 'good';
  if (low > STRESS_F) return 'too-warm';
  return 'marginal';
}

export const VERDICT_LABEL: Record<Verdict, string> = {
  good: 'Cold enough',
  marginal: 'Borderline',
  'too-warm': 'Too warm for trout',
  unknown: 'No estimate',
};

/** Plain-language provenance, so the number is never mistaken for a measurement. */
export function tierNote(fit: ReachFit): string {
  switch (fit.tier) {
    case 'own-history':
      return `modelled from ${fit.nSamples} past readings on this water`;
    case 'nearest-site':
      return fit.donorSiteName
        ? `modelled from ${fit.donorSiteName} (${fit.donorSiteMi} mi), no history on this reach`
        : 'modelled from a nearby stream';
    case 'regional':
      return 'regional model only — no nearby measurements';
  }
}
