import { useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';

import type { LatLng } from '../types.ts';
import type { SectionView } from '../lib/data.ts';
import SectionRow from './SectionRow.tsx';

interface Props {
  views: SectionView[];
  domain: [string, string];
  today: Date;
  year: number;
  origin: LatLng | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onHover: (id: string | null) => void;
}

/**
 * The reach list, windowed.
 *
 * Statewide this is ~1,000 rows. Rendering them all cost about a second on every
 * sort and 1.1 s to clear a filter — memoising the rows helped but could not fix
 * it, because the work is React reordering and the browser laying out a thousand
 * list items, not the rows re-rendering. Windowing removes both: only what is on
 * screen exists in the DOM, so cost stops scaling with the dataset.
 *
 * Heights are measured rather than assumed, because a row grows a lot when it is
 * expanded and the metadata line wraps at narrow widths.
 */
export default function SectionList({
  views,
  domain,
  today,
  year,
  origin,
  selectedId,
  onSelect,
  onHover,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);

  const virtualizer = useVirtualizer({
    count: views.length,
    getScrollElement: () => scrollRef.current,
    // A collapsed row is ~150px; the real height is measured on mount, so this
    // only has to be close enough to size the scrollbar before measurement.
    estimateSize: () => 150,
    overscan: 6,
    // Keying by reach means measurements follow a reach across re-sorts instead
    // of being attributed to whatever now occupies that index.
    getItemKey: (index) => views[index]?.section.id ?? index,
  });

  const items = virtualizer.getVirtualItems();

  return (
    <div className="rows" ref={scrollRef}>
      <ol
        className="rows__inner"
        style={{ height: virtualizer.getTotalSize(), position: 'relative' }}
      >
        {items.map((item) => {
          const view = views[item.index];
          if (!view) return null;
          return (
            <div
              key={item.key}
              ref={virtualizer.measureElement}
              data-index={item.index}
              className="rows__slot"
              style={{ transform: `translateY(${item.start}px)` }}
            >
              <SectionRow
                view={view}
                domain={domain}
                today={today}
                year={year}
                origin={origin}
                selected={view.section.id === selectedId}
                onSelect={onSelect}
                onHover={onHover}
              />
            </div>
          );
        })}
      </ol>
    </div>
  );
}
