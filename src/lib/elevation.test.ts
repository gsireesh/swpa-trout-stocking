import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ELEVATION_BANDS,
  bandFor,
  formatElevation,
  formatFeet,
  outlookFor,
} from './elevation.ts';

test('bands are contiguous, ordered, and cover every elevation', () => {
  for (let i = 1; i < ELEVATION_BANDS.length; i++) {
    assert.equal(
      ELEVATION_BANDS[i].minFt,
      ELEVATION_BANDS[i - 1].maxFt,
      'bands must not leave a gap or overlap',
    );
  }
  assert.equal(ELEVATION_BANDS[0].minFt, 0);
  assert.equal(ELEVATION_BANDS[ELEVATION_BANDS.length - 1].maxFt, Infinity);
});

test('summer temperature falls monotonically as elevation rises', () => {
  // The whole reason elevation is worth showing. If this ever fails the band
  // table has been mis-transcribed from the analysis.
  for (let i = 1; i < ELEVATION_BANDS.length; i++) {
    assert.ok(
      ELEVATION_BANDS[i].summerMeanF < ELEVATION_BANDS[i - 1].summerMeanF,
      `band ${i} should be colder than band ${i - 1}`,
    );
  }
});

test('the valley-to-ridge spread is the ~11F the data showed', () => {
  const spread =
    ELEVATION_BANDS[0].summerMeanF - ELEVATION_BANDS[ELEVATION_BANDS.length - 1].summerMeanF;
  assert.ok(spread > 9 && spread < 14, `expected roughly 11F, got ${spread.toFixed(1)}`);
});

test('bandFor picks the band containing the elevation', () => {
  assert.equal(bandFor(700)?.label, 'Valley floor');
  assert.equal(bandFor(1200)?.label, 'Low upland');
  assert.equal(bandFor(1750)?.label, 'Upland');
  assert.equal(bandFor(2500)?.label, 'Plateau / ridge');
});

test('bandFor is inclusive at the lower bound and exclusive at the upper', () => {
  assert.equal(bandFor(1000)?.label, 'Low upland');
  assert.equal(bandFor(999)?.label, 'Valley floor');
  assert.equal(bandFor(1500)?.label, 'Upland');
});

test('bandFor returns null for missing or nonsense elevations', () => {
  assert.equal(bandFor(null), null);
  assert.equal(bandFor(undefined), null);
  assert.equal(bandFor(NaN), null);
});

test('outlook tracks the stress threshold, not the raw elevation', () => {
  // Valley floor averages 72F, above the 68F stress threshold.
  assert.equal(outlookFor(bandFor(700)), 'warm');
  // Plateau averages 61F, comfortably below.
  assert.equal(outlookFor(bandFor(2500)), 'cool');
  assert.equal(outlookFor(null), null);
});

test('the 1000-1500 ft band reads as marginal rather than committing either way', () => {
  // It averages 66F — under the threshold, but not by enough to promise
  // cold water, which is exactly where hedging is the honest answer.
  assert.equal(outlookFor(bandFor(1200)), 'mixed');
});

test('formatFeet uses thousands separators', () => {
  assert.equal(formatFeet(930), '930 ft');
  assert.equal(formatFeet(2690), '2,690 ft');
  assert.equal(formatFeet(1004.6), '1,005 ft');
});

test('a reach with real relief shows a range, a flat one shows a single figure', () => {
  assert.equal(formatElevation({ low: 900, high: 1400, mid: 1150 }), '900–1,400 ft');
  assert.equal(formatElevation({ low: 980, high: 1010, mid: 995 }), '995 ft');
  assert.equal(formatElevation(null), '—');
});
