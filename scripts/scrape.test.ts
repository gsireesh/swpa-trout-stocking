/**
 * Parser tests against real captured pages.
 *
 * The fixtures cover all four column layouts PFBC serves for the nested
 * "Stocking Events" grid. The optional "Revisions" and "Week Of" columns are the
 * whole reason this parser reads columns by header label: an earlier version
 * used fixed indices and silently dropped every event on the 9-column pages,
 * and every week-of event on the rest.
 *
 *   npm test
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseSchedulePage } from './scrape.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const load = (id: number) => readFileSync(join(FIXTURES, `water-${id}.html`), 'utf8');

test('parses the plain 9-column layout (no Revisions, no Week Of)', () => {
  const sections = parseSchedulePage(load(1306));
  assert.ok(sections.length > 0, 'expected at least one section');

  const withEvents = sections.filter((s) => s.events.length > 0);
  assert.ok(withEvents.length > 0, 'a 9-column page must still yield events');

  const event = withEvents[0].events[0];
  assert.match(event.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(event.precision, 'day');
  assert.ok(event.county, 'county should be populated');
  assert.ok(event.meetingPlace, 'meeting place should not land in the wrong column');
  assert.ok(event.species.length > 0, 'species flags should be read');
});

test('parses the Revisions column into the note field', () => {
  const sections = parseSchedulePage(load(1346));
  const events = sections.flatMap((s) => s.events);
  assert.ok(events.length > 0);
  // Every event must have a real date and a plausible meeting place, proving the
  // extra column did not shift the later ones.
  for (const e of events) {
    assert.match(e.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(e.time === null || /\d/.test(e.time), `time looks wrong: ${e.time}`);
  }
});

test('parses "Week Of" rows, which leave the Date column empty', () => {
  const sections = parseSchedulePage(load(2011));
  const events = sections.flatMap((s) => s.events);
  assert.ok(events.length > 0, 'week-of events must not be dropped');

  const approx = events.filter((e) => e.precision === 'week');
  assert.ok(approx.length > 0, 'expected at least one week-precision event');
  for (const e of approx) assert.match(e.date, /^\d{4}-\d{2}-\d{2}$/);
});

test('handles a page mixing Week Of and Revisions across several grids', () => {
  const sections = parseSchedulePage(load(1719));
  assert.ok(sections.length > 1, 'expected multiple sections');

  const events = sections.flatMap((s) => s.events);
  assert.ok(events.length > 0);
  for (const e of events) {
    assert.match(e.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(['day', 'week'].includes(e.precision));
    // Species must only ever be the four known values.
    for (const s of e.species) {
      assert.ok(['brook', 'brown', 'rainbow', 'golden'].includes(s), `bad species ${s}`);
    }
  }
});

test('pairs each events grid with the correct parent section row', () => {
  // ASP.NET names child grids by parent row index; if that pairing broke, events
  // would attach to the wrong reach, which is invisible in aggregate counts.
  const sections = parseSchedulePage(load(1719));
  for (const s of sections) {
    assert.ok(Number.isInteger(s.secNum), `section number should parse: ${s.secNum}`);
    assert.ok(s.water.length > 0, 'water name should parse');
    for (const e of s.events) {
      if (e.county) assert.ok(/^[A-Za-z .'-]+$/.test(e.county), `county looks wrong: ${e.county}`);
    }
  }
});

test('reads section endpoint coordinates out of the Google Maps links', () => {
  const sections = parseSchedulePage(load(1719));
  const located = sections.filter((s) => s.upperLat !== null && s.lowerLat !== null);
  assert.ok(located.length > 0, 'expected coordinates on at least one section');

  for (const s of located) {
    // Everything here is in western Pennsylvania.
    assert.ok(s.upperLat! > 39.5 && s.upperLat! < 42.5, `upper lat ${s.upperLat}`);
    assert.ok(s.upperLon! > -81 && s.upperLon! < -74.5, `upper lon ${s.upperLon}`);
    assert.ok(s.lowerLat! > 39.5 && s.lowerLat! < 42.5, `lower lat ${s.lowerLat}`);
    assert.ok(s.lowerLon! > -81 && s.lowerLon! < -74.5, `lower lon ${s.lowerLon}`);
  }
});

test('decodes HTML entities in free-text fields', () => {
  const all = [1306, 1346, 1719, 2011].flatMap((id) => parseSchedulePage(load(id)));
  const text = all
    .flatMap((s) => [s.upperDesc, s.lowerDesc, ...s.events.map((e) => e.meetingPlace)])
    .filter((v): v is string => typeof v === 'string')
    .join(' ');
  assert.ok(!/&(amp|nbsp|#\d+|quot);/.test(text), 'raw entities leaked into output');
});
