import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LatLng, Section } from '../types.ts';
import { accessPointsFor, directionsUrl, groupByMeetingPlace, mapsSearchUrl } from './maps.ts';

function section(over: Partial<Section> = {}): Section {
  return {
    id: '1-1',
    waterId: 1,
    water: 'Deer Creek',
    secNum: 2,
    county: 'Allegheny',
    upper: { description: 'SR 8 bridge', lat: 40.62, lon: -79.909 },
    lower: { description: 'SR 910 bridge', lat: 40.6128, lon: -79.9 },
    lengthMiles: 1,
    elevationFt: { low: 900, high: 950, mid: 930 },
    midpoint: [40.617, -79.905],
    paths: [],
    regulations: [],
    specialRegs: false,
    totals: { adult: null, brook: null, brown: null, rainbow: null, golden: null, brood: null },
    events: [],
    ...over,
  };
}

test('builds a cross-platform Google Maps directions URL', () => {
  const url = directionsUrl(40.622223, -79.90889);
  assert.ok(url.startsWith('https://www.google.com/maps/dir/?api=1'), url);
  assert.ok(url.includes('travelmode=driving'));
  assert.ok(url.includes('destination=40.622223%2C-79.908890'), url);
});

test('the URL carries no origin, so the device supplies current location', () => {
  const url = directionsUrl(40.5, -79.9);
  assert.ok(!url.includes('origin='), 'origin must be left to Google Maps');
});

test('negative longitudes survive encoding', () => {
  const url = directionsUrl(40.1, -80.5);
  const destination = new URL(url).searchParams.get('destination');
  assert.equal(destination, '40.100000,-80.500000');
});

test('offers both section limits as access points', () => {
  const points = accessPointsFor(section(), null);
  assert.equal(points.length, 2);
  assert.deepEqual(
    [...points].map((p) => p.end).sort(),
    ['Downstream', 'Upstream'],
  );
  for (const p of points) assert.ok(p.url.includes('destination='));
});

test('leads with the access point closer to the angler', () => {
  // Sitting just off the downstream limit.
  const nearLower: LatLng = [40.6128, -79.8995];
  assert.equal(accessPointsFor(section(), nearLower)[0].end, 'Downstream');

  // And from just off the upstream limit the order flips.
  const nearUpper: LatLng = [40.6201, -79.9088];
  assert.equal(accessPointsFor(section(), nearUpper)[0].end, 'Upstream');
});

test('reports the distance to each access point when a location is known', () => {
  const points = accessPointsFor(section(), [40.6128, -79.8995]);
  assert.ok(points[0].distanceMiles !== null);
  assert.ok(points[0].distanceMiles! < 0.2, `expected very close, got ${points[0].distanceMiles}`);
  assert.ok(points[1].distanceMiles! > points[0].distanceMiles!);
});

test('distances are null when the location is unknown, and order is stable', () => {
  const points = accessPointsFor(section(), null);
  assert.equal(points[0].distanceMiles, null);
  assert.equal(points[0].end, 'Upstream', 'falls back to upstream-then-downstream order');
});

test('skips a limit that has no coordinates', () => {
  const points = accessPointsFor(
    section({ upper: { description: 'somewhere upstream', lat: null, lon: null } }),
    null,
  );
  assert.equal(points.length, 1);
  assert.equal(points[0].end, 'Downstream');
});

test('falls back to the midpoint only when neither limit is located', () => {
  const points = accessPointsFor(
    section({
      upper: { description: null, lat: null, lon: null },
      lower: { description: null, lat: null, lon: null },
    }),
    null,
  );
  assert.equal(points.length, 1);
  assert.equal(points[0].end, 'Midpoint');
  // The caller warns that a midpoint may have no road access, so it must be
  // distinguishable from a real limit.
  assert.equal(points[0].description, null);
});

test('carries PFBC descriptions through for the button label', () => {
  const points = accessPointsFor(section(), null);
  assert.deepEqual(
    points.map((p) => p.description).sort(),
    ['SR 8 bridge', 'SR 910 bridge'],
  );
});

// --- meeting places --------------------------------------------------------
// These are free text with no coordinates, so they are grouped and displayed
// rather than pinned. See mapsSearchUrl for why geocoding was ruled out.

test('groups trips that share a meeting place', () => {
  const groups = groupByMeetingPlace([
    { date: '2026-04-09', meetingPlace: 'Pearce Mill Rd' },
    { date: '2026-03-25', meetingPlace: 'Pearce Mill Rd' },
    { date: '2026-04-30', meetingPlace: 'Babcock Blvd' },
  ]);
  assert.equal(groups.length, 2);
  const pearce = groups.find((g) => g.place === 'Pearce Mill Rd')!;
  assert.deepEqual(pearce.dates, ['2026-03-25', '2026-04-09'], 'dates sorted ascending');
});

test('orders places by whichever is used soonest', () => {
  const groups = groupByMeetingPlace([
    { date: '2026-10-20', meetingPlace: 'Late place' },
    { date: '2026-03-01', meetingPlace: 'Early place' },
  ]);
  assert.deepEqual(groups.map((g) => g.place), ['Early place', 'Late place']);
});

test('skips events with no meeting place, and handles none at all', () => {
  assert.deepEqual(groupByMeetingPlace([{ date: '2026-04-09', meetingPlace: null }]), []);
  assert.deepEqual(groupByMeetingPlace([]), []);
});

test('builds a Google Maps search URL, not a directions URL', () => {
  // A route needs coordinates we do not have; a search lets Google resolve the
  // informal landmark name, which it is far better at than any geocoder tried.
  const url = mapsSearchUrl("CO GO's Bakersville RT31, Pennsylvania");
  assert.ok(url.startsWith('https://www.google.com/maps/search/?api=1'), url);
  assert.ok(!url.includes('/dir/'), 'must not claim to be a route');
  assert.equal(
    new URL(url).searchParams.get('query'),
    "CO GO's Bakersville RT31, Pennsylvania",
  );
});

test('search URLs survive apostrophes and ampersands intact', () => {
  const raw = "Foul Tip Bar Int. 281 & Brownstown Hill Road";
  assert.equal(new URL(mapsSearchUrl(raw)).searchParams.get('query'), raw);
});

test('merges PFBC spelling variants of the same meeting place', () => {
  // Both of these are the same car park; PFBC writes it two ways.
  const groups = groupByMeetingPlace([
    { date: '2026-04-01', meetingPlace: 'Pavilion at Star Lake entrance on RT 18' },
    { date: '2026-05-01', meetingPlace: 'Pavilion at Star Lake entrance RT 18' },
  ]);
  assert.equal(groups.length, 1, 'should be one place, not two');
  assert.deepEqual(groups[0].dates, ['2026-04-01', '2026-05-01']);
  assert.equal(
    groups[0].place,
    'Pavilion at Star Lake entrance on RT 18',
    'keeps the fullest spelling',
  );
});

test('merges variants differing only in punctuation or case', () => {
  assert.equal(
    groupByMeetingPlace([
      { date: '2026-04-01', meetingPlace: 'Bridge at Volant-SR208' },
      { date: '2026-04-02', meetingPlace: 'bridge at Volant-SR208' },
    ]).length,
    1,
  );
  const g = groupByMeetingPlace([
    { date: '2026-04-01', meetingPlace: 'Loyalhanna Watershed, 6 Old Lincoln Hwy., Ligonier, PA' },
    { date: '2026-04-02', meetingPlace: 'Loyalhanna Watershed 6 Old Lincoln Hwy., Ligonier, PA' },
  ]);
  assert.equal(g.length, 1);
  assert.ok(g[0].place.includes(','), 'prefers the better-punctuated variant');
});

test('does not merge different route numbers', () => {
  // Wrongly merging two real places is worse than listing one twice, so route
  // markers and numbers are left intact.
  assert.equal(
    groupByMeetingPlace([
      { date: '2026-04-01', meetingPlace: 'Bridge at Volant-SR208' },
      { date: '2026-04-02', meetingPlace: 'Bridge at Volant-SR108' },
    ]).length,
    2,
  );
});

test('does not merge genuinely different landmarks', () => {
  assert.equal(
    groupByMeetingPlace([
      { date: '2026-04-01', meetingPlace: "CO GO's Bakersville RT31" },
      { date: '2026-04-02', meetingPlace: 'Sarnelli\'s Market Junction of RT31 & RT711' },
    ]).length,
    2,
  );
});

test('a repeated place on the same date is listed once', () => {
  const g = groupByMeetingPlace([
    { date: '2026-04-01', meetingPlace: 'Same place' },
    { date: '2026-04-01', meetingPlace: 'Same place' },
  ]);
  assert.deepEqual(g[0].dates, ['2026-04-01']);
});
