/**
 * Hand-off to Google Maps for driving directions.
 *
 * The destination is a stream *access point*, not the reach itself. A reach's
 * midpoint is often mid-channel with no road anywhere near it, whereas PFBC
 * defines section limits by bridges and road crossings — which is exactly where
 * you park. So directions target the limits, and the closer one leads.
 */
import type { LatLng, Section } from '../types.ts';
import { haversineMiles } from './geo.ts';

/**
 * Google's documented cross-platform directions URL. Deep-links into the mobile
 * app where installed and falls back to the web map otherwise. Origin is left
 * unset on purpose so Google uses the device's own current location, which is
 * more accurate and more current than anything this page could pass along.
 */
export function directionsUrl(lat: number, lon: number): string {
  const destination = `${lat.toFixed(6)},${lon.toFixed(6)}`;
  return `https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${encodeURIComponent(destination)}`;
}

/**
 * Google Maps place search for a meeting place.
 *
 * Meeting places are free text, not coordinates — informal local landmarks like
 * "CO GO's Bakersville RT31" or "Foul Tip Bar Int. 281 & Brownstown Hill Road".
 * Nominatim resolved 0 of 8 samples, and missed even a full street address and a
 * named park, so there is no honest way to compute a pin for them. Handing the
 * raw string to Google's own search is far likelier to land, and it is a search
 * rather than a route, which is what the data actually supports.
 */
export function mapsSearchUrl(query: string): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

/** Stocking trips that share a meeting place, so a place is listed once. */
export interface MeetingGroup {
  place: string;
  dates: string[];
}

/**
 * Filler words that vary between PFBC's own spellings of the same landmark.
 * Dropping them merges "Pavilion at Star Lake entrance **on** RT 18" with
 * "Pavilion at Star Lake entrance RT 18", which are the same car park.
 */
const PLACE_STOP_WORDS = new Set([
  'on', 'off', 'at', 'the', 'in', 'int', 'of', 'and', 'a', 'to', 'near', 'by',
]);

/**
 * Grouping key for a meeting place.
 *
 * Route markers (RT/SR/I-) are deliberately left alone: "RT 18" and "SR 18" may
 * genuinely be different roads, and wrongly merging two real places is worse
 * than showing one twice.
 */
export function meetingPlaceKey(place: string): string {
  return place
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !PLACE_STOP_WORDS.has(t))
    .join(' ');
}

/** Of several spellings of one place, the fullest and best-capitalised. */
function bestVariant(variants: string[]): string {
  return [...variants].sort((a, b) => {
    if (b.length !== a.length) return b.length - a.length;
    const aUpper = /^[A-Z]/.test(a);
    const bUpper = /^[A-Z]/.test(b);
    if (aUpper !== bUpper) return aUpper ? -1 : 1;
    return a.localeCompare(b);
  })[0];
}

export function groupByMeetingPlace(
  events: Array<{ date: string; meetingPlace: string | null }>,
): MeetingGroup[] {
  const byKey = new Map<string, { variants: string[]; dates: string[] }>();
  for (const e of events) {
    if (!e.meetingPlace) continue;
    const key = meetingPlaceKey(e.meetingPlace);
    const hit = byKey.get(key);
    if (hit) {
      hit.variants.push(e.meetingPlace);
      hit.dates.push(e.date);
    } else {
      byKey.set(key, { variants: [e.meetingPlace], dates: [e.date] });
    }
  }
  return [...byKey.values()]
    .map(({ variants, dates }) => ({
      place: bestVariant(variants),
      dates: [...new Set(dates)].sort(),
    }))
    // Whichever place is used soonest comes first.
    .sort((a, b) => a.dates[0].localeCompare(b.dates[0]));
}

export interface AccessPoint {
  /** Which end of the reach, for the button label. */
  end: 'Upstream' | 'Downstream' | 'Midpoint';
  /** PFBC's description, e.g. "SR 0910 bridge at Martin Road intersection". */
  description: string | null;
  lat: number;
  lon: number;
  url: string;
  /** Miles from the user, when a location is known. */
  distanceMiles: number | null;
}

/**
 * Usable access points for a reach, closest to `origin` first.
 *
 * Falls back to the midpoint only when neither limit has coordinates — better
 * than offering nothing, though it may well not be reachable by road.
 */
export function accessPointsFor(section: Section, origin: LatLng | null): AccessPoint[] {
  const candidates: Array<Omit<AccessPoint, 'url' | 'distanceMiles'>> = [];

  if (section.upper.lat !== null && section.upper.lon !== null) {
    candidates.push({
      end: 'Upstream',
      description: section.upper.description,
      lat: section.upper.lat,
      lon: section.upper.lon,
    });
  }
  if (section.lower.lat !== null && section.lower.lon !== null) {
    candidates.push({
      end: 'Downstream',
      description: section.lower.description,
      lat: section.lower.lat,
      lon: section.lower.lon,
    });
  }
  if (candidates.length === 0) {
    candidates.push({
      end: 'Midpoint',
      description: null,
      lat: section.midpoint[0],
      lon: section.midpoint[1],
    });
  }

  return candidates
    .map((c) => ({
      ...c,
      url: directionsUrl(c.lat, c.lon),
      distanceMiles: origin ? haversineMiles(origin, [c.lat, c.lon]) : null,
    }))
    .sort((a, b) => (a.distanceMiles ?? 0) - (b.distanceMiles ?? 0));
}
