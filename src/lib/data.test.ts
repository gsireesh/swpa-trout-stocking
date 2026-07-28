import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  COUNTY_WHITELIST,
  PA_COUNTIES,
  canonicalCounty,
  isCountyAllowed,
  scopeLabel,
} from '../config.ts';
import type { LatLng, Section, StockingEvent } from '../types.ts';
import {
  applyFilters,
  buildViews,
  formatDaysAgo,
  formatDaysAhead,
  seasonDomain,
  sortViews,
} from './data.ts';
import { distanceToSectionMiles, haversineMiles } from './geo.ts';

const TODAY = new Date(2026, 6, 27); // 27 July 2026, local midnight

function event(date: string, over: Partial<StockingEvent> = {}): StockingEvent {
  return {
    date,
    precision: 'day',
    county: 'Allegheny',
    species: ['rainbow'],
    meetingPlace: 'Somewhere',
    time: '1:00 PM',
    hatchery: 'Pleasant Gap',
    note: null,
    ...over,
  };
}

function section(id: string, over: Partial<Section> = {}): Section {
  return {
    id,
    waterId: Number(id.split('-')[0]),
    water: `Water ${id}`,
    secNum: Number(id.split('-')[1] ?? 1),
    county: 'Allegheny',
    upper: { description: 'up', lat: 40.6, lon: -79.9 },
    lower: { description: 'down', lat: 40.5, lon: -79.9 },
    lengthMiles: 1,
    elevationFt: { low: 900, high: 1100, mid: 1000 },
    midpoint: [40.55, -79.9],
    paths: [],
    regulations: [{ name: 'Stocked Trout Water', link: null }],
    specialRegs: false,
    totals: { adult: 100, brook: 0, brown: 10, rainbow: 90, golden: 0, brood: 0 },
    events: [],
    ...over,
  };
}

// --- relative dates --------------------------------------------------------
// These two used to be one function taking a signed day count, which printed
// past stockings as "in 4 weeks". Keeping them separate makes that unrepresentable.

test('formatDaysAgo always reads as the past', () => {
  assert.equal(formatDaysAgo(0), 'today');
  assert.equal(formatDaysAgo(1), '1 day ago');
  assert.equal(formatDaysAgo(3), '3 days ago');
  assert.equal(formatDaysAgo(25), '4 weeks ago');
  assert.equal(formatDaysAgo(120), '4 months ago');
});

test('formatDaysAhead always reads as the future', () => {
  assert.equal(formatDaysAhead(0), 'today');
  assert.equal(formatDaysAhead(1), 'in 1 day');
  assert.equal(formatDaysAhead(38), 'in 5 weeks');
});

// --- last / next classification -------------------------------------------

test('splits events into the most recent past and the soonest future', () => {
  const s = section('1-1', {
    events: [event('2026-03-03'), event('2026-07-02'), event('2026-09-03'), event('2026-10-21')],
  });
  const [view] = buildViews([s], null, TODAY);

  assert.equal(view.lastStocked?.date, '2026-07-02');
  assert.equal(view.nextStocked?.date, '2026-09-03');
  assert.equal(view.daysSinceLast, 25);
  assert.equal(view.daysUntilNext, 38);
});

test('treats a stocking dated today as already happened', () => {
  const s = section('1-1', { events: [event('2026-07-27'), event('2026-08-01')] });
  const [view] = buildViews([s], null, TODAY);

  assert.equal(view.lastStocked?.date, '2026-07-27');
  assert.equal(view.daysSinceLast, 0);
  assert.equal(view.nextStocked?.date, '2026-08-01');
});

test('a reach with only future stockings has no last stocking', () => {
  const s = section('1-1', { events: [event('2026-10-21')] });
  const [view] = buildViews([s], null, TODAY);

  assert.equal(view.lastStocked, null);
  assert.equal(view.daysSinceLast, null);
  assert.equal(view.nextStocked?.date, '2026-10-21');
});

// --- sorting ---------------------------------------------------------------

test('sorts nearest first, and reaches with no distance last', () => {
  const views = buildViews(
    [
      section('1-1', { midpoint: [41.5, -79.9], events: [event('2026-05-01')] }),
      section('2-1', { midpoint: [40.45, -79.99], events: [event('2026-05-01')] }),
    ],
    [40.4406, -79.9959],
    TODAY,
  );
  const sorted = sortViews(views, 'distance');
  assert.deepEqual(
    sorted.map((v) => v.section.id),
    ['2-1', '1-1'],
  );
});

test('sorts most recently stocked first, sinking never-stocked reaches', () => {
  const views = buildViews(
    [
      section('1-1', { events: [event('2026-03-03')] }),
      section('2-1', { events: [event('2026-07-02')] }),
      section('3-1', { events: [event('2026-10-21')] }), // future only
    ],
    null,
    TODAY,
  );
  const sorted = sortViews(views, 'recent');
  assert.deepEqual(
    sorted.map((v) => v.section.id),
    ['2-1', '1-1', '3-1'],
  );
});

test('sorts soonest upcoming first, sinking reaches with nothing left', () => {
  const views = buildViews(
    [
      section('1-1', { events: [event('2026-10-21')] }),
      section('2-1', { events: [event('2026-09-03')] }),
      section('3-1', { events: [event('2026-03-03')] }), // past only
    ],
    null,
    TODAY,
  );
  const sorted = sortViews(views, 'upcoming');
  assert.deepEqual(
    sorted.map((v) => v.section.id),
    ['2-1', '1-1', '3-1'],
  );
});

// --- filters ---------------------------------------------------------------

test('species filter matches any event on the reach', () => {
  const views = buildViews(
    [
      section('1-1', { events: [event('2026-05-01', { species: ['brook'] })] }),
      section('2-1', { events: [event('2026-05-01', { species: ['rainbow', 'golden'] })] }),
    ],
    null,
    TODAY,
  );

  const brook = applyFilters(views, { species: ['brook'], query: '', upcomingOnly: false });
  assert.deepEqual(brook.map((v) => v.section.id), ['1-1']);

  const none = applyFilters(views, { species: [], query: '', upcomingOnly: false });
  assert.equal(none.length, 2, 'no species selected means no species filtering');
});

test('upcomingOnly keeps just the reaches with a stocking still to come', () => {
  const views = buildViews(
    [
      section('1-1', { events: [event('2026-03-03')] }),
      section('2-1', { events: [event('2026-10-21')] }),
    ],
    null,
    TODAY,
  );
  const filtered = applyFilters(views, { species: [], query: '', upcomingOnly: true });
  assert.deepEqual(filtered.map((v) => v.section.id), ['2-1']);
});

test('search matches water, county, meeting place and hatchery', () => {
  const views = buildViews(
    [
      section('1-1', {
        water: 'Deer Creek',
        events: [event('2026-05-01', { meetingPlace: 'Emmerling Community Park' })],
      }),
    ],
    null,
    TODAY,
  );
  const hits = (q: string) =>
    applyFilters(views, { species: [], query: q, upcomingOnly: false }).length;

  assert.equal(hits('deer'), 1);
  assert.equal(hits('EMMERLING'), 1, 'search should be case-insensitive');
  assert.equal(hits('Pleasant Gap'), 1);
  assert.equal(hits('Allegheny'), 1);
  assert.equal(hits('nonexistent water'), 0);
});

// --- season domain ---------------------------------------------------------

test('snaps the season domain out to whole months', () => {
  assert.deepEqual(seasonDomain(['2026-02-19', '2026-10-21'], 2026), ['2026-02-01', '2026-10-31']);
  assert.deepEqual(seasonDomain([], 2026), ['2026-01-01', '2026-12-31']);
});

// --- county whitelist ------------------------------------------------------

test('there are 67 canonical PA counties, uniquely spelled', () => {
  assert.equal(PA_COUNTIES.length, 67);
  assert.equal(new Set(PA_COUNTIES.map((c) => c.toLowerCase())).size, 67);
});

// PFBC's County field really does contain both of these.
test('canonicalCounty cleans the values PFBC actually ships', () => {
  assert.equal(canonicalCounty(' Union'), 'Union', 'leading whitespace');
  assert.equal(canonicalCounty('CAMBRIA'), 'Cambria', 'all caps');
  assert.equal(canonicalCounty('Allegheny'), 'Allegheny');
});

test('canonicalCounty preserves McKean rather than title-casing it wrongly', () => {
  // A blanket title-case would produce "Mckean"; the canonical list avoids that.
  assert.equal(canonicalCounty('MCKEAN'), 'McKean');
  assert.equal(canonicalCounty('mckean'), 'McKean');
});

test('canonicalCounty keeps unknown values visible instead of nulling them', () => {
  assert.equal(canonicalCounty('  Nowhere  '), 'Nowhere');
  assert.equal(canonicalCounty(''), null);
  assert.equal(canonicalCounty('   '), null);
  assert.equal(canonicalCounty(null), null);
});

test('whitelist matching survives the dirty county values', () => {
  const saved = [...COUNTY_WHITELIST];
  COUNTY_WHITELIST.length = 0;
  COUNTY_WHITELIST.push('Union', 'Cambria');
  try {
    // Before canonicalisation, ' Union' silently failed to match and the
    // section vanished from a Union-county view.
    assert.ok(isCountyAllowed(' Union'), 'leading whitespace must still match');
    assert.ok(isCountyAllowed('CAMBRIA'), 'caps must still match');
    assert.ok(!isCountyAllowed('Allegheny'));
  } finally {
    COUNTY_WHITELIST.length = 0;
    COUNTY_WHITELIST.push(...saved);
  }
});

test('a whitelist entry with stray whitespace still matches', () => {
  const saved = [...COUNTY_WHITELIST];
  COUNTY_WHITELIST.length = 0;
  COUNTY_WHITELIST.push('  Allegheny ');
  try {
    assert.ok(isCountyAllowed('Allegheny'));
  } finally {
    COUNTY_WHITELIST.length = 0;
    COUNTY_WHITELIST.push(...saved);
  }
});

test('an empty whitelist includes everything', () => {
  // Proven against the real predicate by emptying the array in place, so the
  // documented "empty means statewide" behaviour cannot silently regress.
  const saved = [...COUNTY_WHITELIST];
  COUNTY_WHITELIST.length = 0;
  try {
    assert.ok(isCountyAllowed('Philadelphia'));
    assert.ok(isCountyAllowed('Allegheny'));
    assert.ok(isCountyAllowed('Anything At All'));
    // "Everything" means everything, including reaches with no county recorded.
    assert.ok(isCountyAllowed(null));
  } finally {
    COUNTY_WHITELIST.push(...saved);
  }
});

// --- geometry --------------------------------------------------------------

test('haversine matches a known distance', () => {
  // Downtown Pittsburgh to downtown Cleveland is ~115 miles.
  const pit: LatLng = [40.4406, -79.9959];
  const cle: LatLng = [41.4993, -81.6944];
  const d = haversineMiles(pit, cle);
  assert.ok(d > 110 && d < 120, `expected ~115 mi, got ${d}`);
});

test('distance to a reach uses the closest point on the line, not the midpoint', () => {
  // A reach running north-south. A point due east of its northern tip is much
  // closer to that tip than to the midpoint, and the metric must reflect that.
  const s = section('1-1', {
    paths: [[[40.7, -79.9], [40.6, -79.9], [40.5, -79.9]]],
    midpoint: [40.6, -79.9],
  });
  const nearTip: LatLng = [40.7, -79.88];

  const toLine = distanceToSectionMiles(nearTip, s);
  const toMidpoint = haversineMiles(nearTip, s.midpoint);

  assert.ok(toLine < 1.5, `expected ~1 mi to the line, got ${toLine}`);
  assert.ok(toMidpoint > 6, `midpoint should be far, got ${toMidpoint}`);
  assert.ok(toLine < toMidpoint);
});

test('distance falls back to the midpoint when a reach has no geometry', () => {
  const s = section('1-1', { paths: [], midpoint: [40.5, -79.9] });
  const from: LatLng = [40.4406, -79.9959];
  assert.ok(Math.abs(distanceToSectionMiles(from, s) - haversineMiles(from, s.midpoint)) < 0.001);
});

test('the scope label follows the whitelist rather than being hard-coded', () => {
  const saved = [...COUNTY_WHITELIST];
  const set = (...cs: string[]) => { COUNTY_WHITELIST.length = 0; COUNTY_WHITELIST.push(...cs); };
  try {
    set();
    assert.equal(scopeLabel(), 'Pennsylvania');
    set('Allegheny');
    assert.equal(scopeLabel(), 'Allegheny County');
    set('Allegheny', 'Butler', 'Beaver');
    assert.equal(scopeLabel(), '3 Pennsylvania counties');
  } finally {
    COUNTY_WHITELIST.length = 0;
    COUNTY_WHITELIST.push(...saved);
  }
});
