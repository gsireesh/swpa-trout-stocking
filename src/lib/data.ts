import { isCountyAllowed } from '../config.ts';
import type { Dataset, LatLng, Section, Species, StockingEvent } from '../types.ts';
import { distanceToSectionMiles } from './geo.ts';

/** Parses `YYYY-MM-DD` in local time. `new Date(str)` would treat it as UTC and shift the day. */
export function parseISODate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/** Today at local midnight, so day comparisons are stable within a session. */
export function startOfToday(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

const MS_PER_DAY = 86_400_000;

export function daysBetween(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / MS_PER_DAY);
}

export function formatDate(iso: string): string {
  return parseISODate(iso).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function formatDistance(miles: number | null): string {
  if (miles === null) return '—';
  if (miles < 10) return `${miles.toFixed(1)} mi`;
  return `${Math.round(miles)} mi`;
}

/** Coarsens a day count into "3 days" / "2 weeks" / "4 months". */
function humanSpan(days: number): string {
  const n = Math.abs(days);
  if (n < 14) return `${n} day${n === 1 ? '' : 's'}`;
  if (n < 60) {
    const w = Math.round(n / 7);
    return `${w} week${w === 1 ? '' : 's'}`;
  }
  const m = Math.round(n / 30);
  return `${m} month${m === 1 ? '' : 's'}`;
}

/**
 * Both helpers take a positive day count in their own direction, so callers
 * can't accidentally invert the sign and print a past date as a future one.
 */
export function formatDaysAgo(daysAgo: number): string {
  if (daysAgo <= 0) return 'today';
  return `${humanSpan(daysAgo)} ago`;
}

export function formatDaysAhead(daysAhead: number): string {
  if (daysAhead <= 0) return 'today';
  return `in ${humanSpan(daysAhead)}`;
}

/** A section plus everything derived from the user's location and today's date. */
export interface SectionView {
  section: Section;
  /** Miles to the nearest point of the reach; null until a location is known. */
  distanceMiles: number | null;
  /** Most recent stocking on or before today. */
  lastStocked: StockingEvent | null;
  /** Soonest stocking strictly after today. */
  nextStocked: StockingEvent | null;
  daysSinceLast: number | null;
  daysUntilNext: number | null;
}

export type SortMode = 'distance' | 'recent' | 'upcoming' | 'elevation';

/** Short enough that four of them fit the list pane without wrapping. */
export const SORT_LABELS: Record<SortMode, string> = {
  distance: 'Nearest',
  recent: 'Recent',
  upcoming: 'Upcoming',
  elevation: 'Highest',
};

/** Spelled out for the tooltip and the accessible name. */
export const SORT_DESCRIPTIONS: Record<SortMode, string> = {
  distance: 'Closest to you first',
  recent: 'Most recently stocked first',
  upcoming: 'Soonest upcoming stocking first',
  elevation: 'Highest elevation first — usually the coldest water',
};

export interface Filters {
  species: Species[];
  /** Free-text match against water name, county, or meeting place. */
  query: string;
  /** Only sections with at least one stocking still to come. */
  upcomingOnly: boolean;
}

export function buildViews(
  sections: Section[],
  origin: LatLng | null,
  today: Date,
): SectionView[] {
  const todayISO = toISO(today);

  return sections.map((section) => {
    // events are sorted ascending by the ETL.
    let lastStocked: StockingEvent | null = null;
    let nextStocked: StockingEvent | null = null;
    for (const e of section.events) {
      if (e.date <= todayISO) lastStocked = e;
      else if (nextStocked === null) nextStocked = e;
    }

    return {
      section,
      distanceMiles: origin ? distanceToSectionMiles(origin, section) : null,
      lastStocked,
      nextStocked,
      daysSinceLast: lastStocked ? daysBetween(parseISODate(lastStocked.date), today) : null,
      daysUntilNext: nextStocked ? daysBetween(today, parseISODate(nextStocked.date)) : null,
    };
  });
}

function toISO(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * The time domain shared by every season strip, snapped out to whole months.
 *
 * Snapping keeps the month labels on the axis evenly spaced and stops the first
 * two colliding when the season happens to start mid-month.
 */
export function seasonDomain(dates: string[], year: number): [string, string] {
  if (dates.length === 0) return [`${year}-01-01`, `${year}-12-31`];
  const sorted = [...dates].sort();
  const first = parseISODate(sorted[0]);
  const last = parseISODate(sorted[sorted.length - 1]);

  const start = new Date(first.getFullYear(), first.getMonth(), 1);
  // Day 0 of the following month is the last day of `last`'s month.
  const end = new Date(last.getFullYear(), last.getMonth() + 1, 0);

  const iso = (d: Date) => {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  return [iso(start), iso(end)];
}

export function applyFilters(views: SectionView[], filters: Filters): SectionView[] {
  const q = filters.query.trim().toLowerCase();
  const wantSpecies = new Set(filters.species);

  return views.filter(({ section, nextStocked }) => {
    if (filters.upcomingOnly && !nextStocked) return false;

    if (wantSpecies.size > 0) {
      const hasSpecies = section.events.some((e) => e.species.some((s) => wantSpecies.has(s)));
      if (!hasSpecies) return false;
    }

    if (q) {
      const haystack = [
        section.water,
        section.county ?? '',
        ...section.regulations.map((r) => r.name),
        ...section.events.map((e) => e.meetingPlace ?? ''),
        ...section.events.map((e) => e.hatchery ?? ''),
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }

    return true;
  });
}

/** Stable ordering: primary key by mode, then nearest, then name. */
export function sortViews(views: SectionView[], mode: SortMode): SectionView[] {
  const byDistance = (a: SectionView, b: SectionView) =>
    (a.distanceMiles ?? Infinity) - (b.distanceMiles ?? Infinity);
  const byName = (a: SectionView, b: SectionView) =>
    a.section.water.localeCompare(b.section.water) || a.section.secNum - b.section.secNum;

  const sorted = [...views];
  switch (mode) {
    case 'distance':
      sorted.sort((a, b) => byDistance(a, b) || byName(a, b));
      break;
    case 'recent':
      // Smallest days-since-last first; sections never stocked sink to the bottom.
      sorted.sort(
        (a, b) =>
          (a.daysSinceLast ?? Infinity) - (b.daysSinceLast ?? Infinity) ||
          byDistance(a, b) ||
          byName(a, b),
      );
      break;
    case 'upcoming':
      sorted.sort(
        (a, b) =>
          (a.daysUntilNext ?? Infinity) - (b.daysUntilNext ?? Infinity) ||
          byDistance(a, b) ||
          byName(a, b),
      );
      break;
    case 'elevation':
      // Highest first — in summer, altitude is the best free proxy for cold
      // water. Reaches with no elevation sink to the bottom.
      sorted.sort(
        (a, b) =>
          (b.section.elevationFt?.mid ?? -Infinity) - (a.section.elevationFt?.mid ?? -Infinity) ||
          byDistance(a, b) ||
          byName(a, b),
      );
      break;
  }
  return sorted;
}

/** Loads the pre-scraped dataset and applies the county whitelist defensively. */
export async function loadDataset(): Promise<Dataset> {
  const res = await fetch(`${import.meta.env.BASE_URL}data/stockings.json`);
  if (!res.ok) {
    throw new Error(
      `Could not load stockings.json (HTTP ${res.status}). Run \`npm run scrape\` first.`,
    );
  }
  const raw = (await res.json()) as Dataset;
  return { ...raw, sections: raw.sections.filter((s) => isCountyAllowed(s.county)) };
}
