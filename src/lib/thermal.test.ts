import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  GOOD_MAX_F,
  PEAK_OFFSET_C,
  STRESS_F,
  cToF,
  ewmaLatest,
  predictWaterC,
  verdictFor,
  type ReachFit,
} from './thermal.ts';

function fit(over: Partial<ReachFit> = {}): ReachFit {
  return {
    w: 0.25,
    c: 0,
    halfLife: 3,
    tier: 'own-history',
    cell: '40.60,-79.90',
    nSamples: 40,
    ...over,
  };
}

// --- EWMA ------------------------------------------------------------------

test('ewmaLatest on a flat series returns that value', () => {
  assert.equal(ewmaLatest([10, 10, 10, 10], 3), 10);
});

test('ewmaLatest with no memory returns the most recent day', () => {
  assert.equal(ewmaLatest([5, 10, 30], 0), 30);
});

test('ewmaLatest lags a step change, and lags it longer with a longer half-life', () => {
  const series = [10, 10, 10, 10, 10, 20, 20, 20];
  const fast = ewmaLatest(series, 1)!;
  const slow = ewmaLatest(series, 14)!;
  assert.ok(fast > slow, 'a short half-life should track the change faster');
  assert.ok(fast < 20 && fast > 10, `expected between the old and new level, got ${fast}`);
  assert.ok(slow > 10, 'even a long half-life should move somewhat');
});

test('ewmaLatest ignores non-finite values and handles an empty series', () => {
  assert.equal(ewmaLatest([], 3), null);
  assert.equal(ewmaLatest([NaN, 10, 10, 10], 0), 10);
});

// --- prediction ------------------------------------------------------------

test('a fully groundwater-fed reach ignores the air temperature', () => {
  const f = fit({ w: 1, c: 0 });
  const cold = predictWaterC(f, 11, -5);
  const hot = predictWaterC(f, 11, 30);
  assert.equal(cold, hot);
  assert.equal(cold, 11);
});

test('a reach with no groundwater buffering tracks the air temperature 1:1', () => {
  const f = fit({ w: 0, c: 0 });
  assert.equal(predictWaterC(f, 11, 20), 20);
  assert.equal(predictWaterC(f, 11, 25), 25);
});

test('partial buffering lands between the two endpoints', () => {
  const f = fit({ w: 0.5, c: 0 });
  assert.equal(predictWaterC(f, 10, 30), 20);
});

test('the summer offset is used only in summer months', () => {
  const f = fit({ w: 0, c: 0, cSummer: 3 });
  assert.equal(predictWaterC(f, 11, 20, { month: 1 }), 20, 'January uses the annual offset');
  assert.equal(predictWaterC(f, 11, 20, { month: 7 }), 23, 'July uses the summer offset');
  assert.equal(predictWaterC(f, 11, 20), 20, 'no month given falls back to the annual offset');
});

test('a fit without a summer offset falls back to the annual one', () => {
  const f = fit({ w: 0, c: 1 });
  assert.equal(predictWaterC(f, 11, 20, { month: 7 }), 21);
});

test('the peak option adds the measured daily-max offset', () => {
  const f = fit({ w: 0, c: 0 });
  const mean = predictWaterC(f, 11, 20, { month: 7 });
  const peak = predictWaterC(f, 11, 20, { month: 7, peak: true });
  assert.ok(Math.abs(peak - mean - PEAK_OFFSET_C) < 1e-9);
  assert.ok(peak > mean, 'the afternoon peak must be warmer than the daily average');
});

// --- verdicts --------------------------------------------------------------
// The band is the point: an estimate whose interval straddles the stress
// threshold must not be presented as a confident call in either direction.

test('a confidently cold reach reads as fishable', () => {
  assert.equal(verdictFor(55, 3), 'good');
});

test('a confidently warm reach reads as too warm', () => {
  assert.equal(verdictFor(78, 3), 'too-warm');
});

test('an estimate straddling the stress threshold is borderline, not a guess', () => {
  assert.equal(verdictFor(STRESS_F, 3), 'marginal');
  assert.equal(verdictFor(67, 3), 'marginal');
  assert.equal(verdictFor(70, 3), 'marginal');
});

test('a wide uncertainty band forces borderline even when the point estimate looks safe', () => {
  // This is the borrowed-donor tier: +/-7.3F measured. A 60F estimate cannot
  // honestly be called cold when the interval reaches 67F.
  assert.equal(verdictFor(60, 7.3), 'marginal');
  assert.equal(verdictFor(60, 3), 'good');
});

test('verdict thresholds are ordered as the biology requires', () => {
  assert.ok(GOOD_MAX_F < STRESS_F, 'the good ceiling must sit below the stress threshold');
});

test('cToF converts correctly', () => {
  assert.equal(cToF(0), 32);
  assert.equal(cToF(100), 212);
  assert.ok(Math.abs(cToF(20) - 68) < 1e-9);
});
