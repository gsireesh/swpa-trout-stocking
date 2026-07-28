/**
 * Geometry simplification is applied to the shipped polylines, so it must never
 * move a stream noticeably or drop an endpoint.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LatLng } from '../src/types.ts';
import { maxDeviationM, simplifyPath, simplifyPaths } from './lib/simplify.ts';

test('leaves short paths alone', () => {
  const two: LatLng[] = [[40.6, -79.9], [40.61, -79.9]];
  assert.deepEqual(simplifyPath(two, 5), two);
  assert.deepEqual(simplifyPath([], 5), []);
});

test('always keeps both endpoints', () => {
  const path: LatLng[] = Array.from({ length: 40 }, (_, i) => [40.6 + i * 0.001, -79.9]);
  const out = simplifyPath(path, 50);
  assert.deepEqual(out[0], path[0]);
  assert.deepEqual(out[out.length - 1], path[path.length - 1]);
});

test('collapses a straight line to its endpoints', () => {
  // Perfectly collinear points carry no shape information.
  const straight: LatLng[] = Array.from({ length: 25 }, (_, i) => [40.6 + i * 0.0005, -79.9]);
  assert.equal(simplifyPath(straight, 1).length, 2);
});

test('keeps a genuine bend', () => {
  const bend: LatLng[] = [[40.60, -79.90], [40.61, -79.90], [40.61, -79.88]];
  assert.equal(simplifyPath(bend, 5).length, 3, 'the corner must survive');
});

test('respects the stated tolerance', () => {
  // A zigzag whose excursions are ~11 m: a 2 m tolerance keeps them, 200 m does not.
  const zig: LatLng[] = [];
  for (let i = 0; i < 30; i++) zig.push([40.6 + i * 0.001, -79.9 + (i % 2) * 0.00013]);
  const tight = simplifyPath(zig, 2);
  const loose = simplifyPath(zig, 200);
  assert.ok(tight.length > loose.length, 'a tighter tolerance keeps more detail');
  assert.ok(maxDeviationM(zig, tight) <= 2 + 1e-6, 'deviation must stay within tolerance');
  assert.equal(loose.length, 2);
});

test('deviation never exceeds the tolerance on real-world-shaped input', () => {
  // A meander built from a sine wave, roughly the shape of a small creek.
  const creek: LatLng[] = Array.from({ length: 200 }, (_, i) => [
    40.6 + i * 0.0002,
    -79.9 + Math.sin(i / 7) * 0.0009,
  ]);
  for (const tol of [1, 3, 10]) {
    const out = simplifyPath(creek, tol);
    assert.ok(out.length < creek.length, `tolerance ${tol} should remove something`);
    assert.ok(
      maxDeviationM(creek, out) <= tol + 1e-6,
      `tolerance ${tol} exceeded: ${maxDeviationM(creek, out)}`,
    );
  }
});

test('a zero or negative tolerance is a no-op', () => {
  const creek: LatLng[] = Array.from({ length: 20 }, (_, i) => [40.6 + i * 0.001, -79.9]);
  assert.equal(simplifyPath(creek, 0).length, creek.length);
  assert.equal(simplifyPath(creek, -5).length, creek.length);
});

test('simplifyPaths drops parts that collapse below two points', () => {
  const paths: LatLng[][] = [
    [[40.6, -79.9], [40.61, -79.9], [40.62, -79.9]],
    [[40.5, -79.8], [40.5, -79.8]], // degenerate
  ];
  const out = simplifyPaths(paths, 5);
  assert.equal(out.length, 1);
  assert.ok(out[0].length >= 2);
});

test('handles a multi-part reach independently', () => {
  const paths: LatLng[][] = [
    Array.from({ length: 30 }, (_, i) => [40.6 + i * 0.001, -79.9] as LatLng),
    Array.from({ length: 30 }, (_, i) => [41.0 + i * 0.001, -78.5] as LatLng),
  ];
  const out = simplifyPaths(paths, 1);
  assert.equal(out.length, 2);
  for (const p of out) assert.equal(p.length, 2, 'each straight part collapses on its own');
});
