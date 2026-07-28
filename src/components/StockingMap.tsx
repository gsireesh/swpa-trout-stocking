import { Fragment, useEffect, useMemo } from 'react';
import { CircleMarker, MapContainer, Polyline, TileLayer, Tooltip, useMap } from 'react-leaflet';

import type { LatLng, Section } from '../types.ts';
import { boundsOf } from '../lib/geo.ts';
import { formatDate, formatDistance, type SectionView } from '../lib/data.ts';

interface Props {
  views: SectionView[];
  origin: LatLng;
  originIsFallback: boolean;
  selectedId: string | null;
  hoveredId: string | null;
  onSelect: (id: string) => void;
}

/** Frames the selected reach; falls back to its midpoint when geometry is absent. */
function FocusSelection({ section }: { section: Section | null }) {
  const map = useMap();
  const id = section?.id ?? null;

  useEffect(() => {
    if (!section) return;
    const bounds = boundsOf(section.paths);
    if (bounds) map.fitBounds(bounds, { padding: [56, 56], maxZoom: 15 });
    else map.setView(section.midpoint, 14);
    // Re-frame only when the selection itself changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  return null;
}

/** Frames everything currently listed, whenever the filtered set changes shape. */
function FitToResults({ views, enabled }: { views: SectionView[]; enabled: boolean }) {
  const map = useMap();
  const key = views.length;

  useEffect(() => {
    if (!enabled || views.length === 0) return;
    const bounds = boundsOf(views.flatMap((v) => v.section.paths));
    if (bounds) map.fitBounds(bounds, { padding: [32, 32] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);

  return null;
}

export default function StockingMap({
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

  return (
    <MapContainer className="map" center={origin} zoom={9} zoomControl>
      <TileLayer
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · stocking data: <a href="https://www.pa.gov/agencies/fishandboat">PA Fish &amp; Boat Commission</a>'
        maxZoom={18}
      />

      <FitToResults views={views} enabled={selectedId === null} />
      <FocusSelection section={selected} />

      {views.map(({ section, distanceMiles, lastStocked, nextStocked }) => {
        const isSelected = section.id === selectedId;
        const isHovered = section.id === hoveredId;
        const state = isSelected ? 'selected' : isHovered ? 'hovered' : 'idle';

        return (
          <Fragment key={section.id}>
            {/* White casing under the stroke — the cartographic trick that keeps a
                thin line legible over busy tiles. */}
            <Polyline
              positions={section.paths}
              pathOptions={{
                color: '#ffffff',
                weight: state === 'idle' ? 5 : 8,
                opacity: 0.7,
                interactive: false,
              }}
            />
            <Polyline
              positions={section.paths}
              pathOptions={{
                color: state === 'selected' ? '#0E3B44' : '#1F6E7B',
                weight: state === 'selected' ? 5 : state === 'hovered' ? 4.5 : 2.5,
                opacity: state === 'idle' ? 0.75 : 1,
              }}
              eventHandlers={{ click: () => onSelect(section.id) }}
            >
              <Tooltip sticky>
                <strong>{section.water}</strong>
                {section.secNum > 0 && ` · Sec ${section.secNum}`}
                <br />
                {formatDistance(distanceMiles)} away
                {nextStocked ? (
                  <>
                    <br />
                    Next stocking {formatDate(nextStocked.date)}
                  </>
                ) : lastStocked ? (
                  <>
                    <br />
                    Last stocked {formatDate(lastStocked.date)}
                  </>
                ) : null}
              </Tooltip>
            </Polyline>
          </Fragment>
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
