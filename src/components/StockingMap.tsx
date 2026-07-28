import { memo, useCallback, useEffect, useMemo } from 'react';
import { CircleMarker, MapContainer, Polyline, TileLayer, Tooltip, useMap } from 'react-leaflet';

import type { LatLng, Path, Section } from '../types.ts';
import { formatDate, formatDistance, type SectionView } from '../lib/data.ts';

interface Props {
  views: SectionView[];
  origin: LatLng;
  originIsFallback: boolean;
  selectedId: string | null;
  hoveredId: string | null;
  onSelect: (id: string) => void;
}

type DrawState = 'idle' | 'hovered' | 'selected';

/** `[[south, west], [north, east]]` */
type Bounds = [LatLng, LatLng];

/**
 * Per-section bounds, computed once per section object ever.
 *
 * These were being recomputed from geometry on every filter change — 122,000
 * vertices statewide — which was a large part of a ~450 ms stall. Sections come
 * from the immutable dataset, so a WeakMap keyed on the object is safe and needs
 * no invalidation.
 */
const boundsCache = new WeakMap<Section, Bounds | null>();

function boundsOfSection(section: Section): Bounds | null {
  const hit = boundsCache.get(section);
  if (hit !== undefined) return hit;
  const computed = boundsOfPaths(section.paths);
  boundsCache.set(section, computed);
  return computed;
}

function boundsOfPaths(paths: Path[]): Bounds | null {
  let s = Infinity;
  let w = Infinity;
  let n = -Infinity;
  let e = -Infinity;
  for (const path of paths) {
    for (const [lat, lon] of path) {
      if (lat < s) s = lat;
      if (lat > n) n = lat;
      if (lon < w) w = lon;
      if (lon > e) e = lon;
    }
  }
  return Number.isFinite(s) ? [[s, w], [n, e]] : null;
}

function unionBounds(all: Bounds[]): Bounds | null {
  if (all.length === 0) return null;
  let [[s, w], [n, e]] = all[0];
  for (const [[bs, bw], [bn, be]] of all.slice(1)) {
    if (bs < s) s = bs;
    if (bw < w) w = bw;
    if (bn > n) n = bn;
    if (be > e) e = be;
  }
  return [[s, w], [n, e]];
}

/**
 * One reach's casing + stroke.
 *
 * Memoised on primitives, which is what keeps the map usable statewide. There are
 * ~1,000 reaches drawn as two layers each; re-sorting the list changes the array
 * order but no reach's appearance, so without this every sort rebuilt ~2,000
 * Leaflet layers and stalled for the better part of a second.
 */
const ReachPolyline = memo(function ReachPolyline({
  id,
  paths,
  state,
  tooltip,
  onSelect,
}: {
  id: string;
  paths: Path[];
  state: DrawState;
  tooltip: string;
  onSelect: (id: string) => void;
}) {
  const handlers = useMemo(() => ({ click: () => onSelect(id) }), [id, onSelect]);

  return (
    <>
      {/* White casing under the stroke — the cartographic trick that keeps a thin
          line legible over busy tiles. */}
      <Polyline
        positions={paths}
        pathOptions={{
          color: '#ffffff',
          weight: state === 'idle' ? 5 : 8,
          opacity: 0.7,
          interactive: false,
        }}
      />
      <Polyline
        positions={paths}
        pathOptions={{
          color: state === 'selected' ? '#0E3B44' : '#1F6E7B',
          weight: state === 'selected' ? 5 : state === 'hovered' ? 4.5 : 2.5,
          opacity: state === 'idle' ? 0.75 : 1,
        }}
        eventHandlers={handlers}
      >
        <Tooltip sticky>{tooltip}</Tooltip>
      </Polyline>
    </>
  );
});

/** Frames the selected reach; falls back to its midpoint when geometry is absent. */
function FocusSelection({ section }: { section: Section | null }) {
  const map = useMap();
  const id = section?.id ?? null;

  useEffect(() => {
    if (!section) return;
    const bounds = boundsOfSection(section);
    if (bounds) map.fitBounds(bounds, { padding: [56, 56], maxZoom: 15 });
    else map.setView(section.midpoint, 14);
    // Re-frame only when the selection itself changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  return null;
}

/**
 * Frames everything currently listed.
 *
 * Takes pre-computed per-reach bounds rather than raw geometry: flattening
 * 122,000 vertices on every filter change was a large part of the stall.
 */
function FitToResults({ bounds, enabled }: { bounds: Bounds | null; enabled: boolean }) {
  const map = useMap();
  const key = bounds ? bounds.flat().join(',') : '';

  useEffect(() => {
    if (!enabled || !bounds) return;
    map.fitBounds(bounds, { padding: [32, 32] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);

  return null;
}

function StockingMap({
  views,
  origin,
  originIsFallback,
  selectedId,
  hoveredId,
  onSelect,
}: Props) {
  const selected = useMemo(
    () => views.find((v) => v.section.id === selectedId)?.section ?? null,
    [views, selectedId],
  );

  const visibleBounds = useMemo(() => {
    const all: Bounds[] = [];
    for (const { section } of views) {
      const b = boundsOfSection(section);
      if (b) all.push(b);
    }
    return unionBounds(all);
  }, [views]);

  // Stable so the memoised polylines don't invalidate every render.
  const handleSelect = useCallback((id: string) => onSelect(id), [onSelect]);

  return (
    /*
     * Canvas rather than SVG: ~1,000 reaches x 2 layers is ~2,000 DOM nodes under
     * the SVG renderer. Leaflet still hit-tests canvas, so tooltips and clicks
     * behave the same.
     */
    <MapContainer className="map" center={origin} zoom={9} zoomControl preferCanvas>
      <TileLayer
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · stocking data: <a href="https://www.pa.gov/agencies/fishandboat">PA Fish &amp; Boat Commission</a>'
        maxZoom={18}
      />

      <FitToResults bounds={visibleBounds} enabled={selectedId === null} />
      <FocusSelection section={selected} />

      {views.map(({ section, distanceMiles, lastStocked, nextStocked }) => {
        const state: DrawState =
          section.id === selectedId ? 'selected' : section.id === hoveredId ? 'hovered' : 'idle';

        // Built as a plain string so the memo comparison stays cheap.
        const when = nextStocked
          ? `Next stocking ${formatDate(nextStocked.date)}`
          : lastStocked
            ? `Last stocked ${formatDate(lastStocked.date)}`
            : '';
        const label =
          `${section.water}${section.secNum > 0 ? ` · Sec ${section.secNum}` : ''}\n` +
          `${formatDistance(distanceMiles)} away${when ? `\n${when}` : ''}`;

        return (
          <ReachPolyline
            key={section.id}
            id={section.id}
            paths={section.paths}
            state={state}
            tooltip={label}
            onSelect={handleSelect}
          />
        );
      })}

      <CircleMarker
        center={origin}
        radius={6}
        pathOptions={{
          color: '#ffffff',
          weight: 2,
          fillColor: '#C0431F',
          fillOpacity: 1,
        }}
      >
        <Tooltip>{originIsFallback ? 'Downtown Pittsburgh (fallback)' : 'You are here'}</Tooltip>
      </CircleMarker>
    </MapContainer>
  );
}

/**
 * Memoised so re-sorting the list doesn't touch the map.
 *
 * Without this, any App re-render walked all ~1,000 reaches again even when every
 * prop was identical — the `views` array it receives is deliberately unsorted for
 * exactly this reason.
 */
export default memo(StockingMap);
