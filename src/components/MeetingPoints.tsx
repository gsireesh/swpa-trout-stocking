import { memo } from 'react';

import type { Section } from '../types.ts';
import { formatDate } from '../lib/data.ts';
import { groupByMeetingPlace, mapsSearchUrl } from '../lib/maps.ts';

interface Props {
  section: Section | null;
  today: Date;
}

function toISO(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Where the hatchery truck is met, shown over the map for the selected reach.
 *
 * This lives on the map rather than in the list because it is only ever
 * actionable on the day: a meeting place matters if you are turning up to help
 * stock, and is trivia otherwise. The map pane has the room to state it plainly
 * without crowding the list, and a stocking happening *today* gets a way to
 * actually find the place.
 *
 * These are free-text landmarks with no coordinates, so they cannot be pinned —
 * see `mapsSearchUrl` for why.
 */
function MeetingPoints({ section, today }: Props) {
  if (!section) return null;
  const groups = groupByMeetingPlace(section.events);
  if (groups.length === 0) return null;

  const todayISO = toISO(today);

  return (
    <aside className="meets" aria-label={`Stocking meeting places for ${section.water}`}>
      <h2 className="meets__title">
        Stocking meets
        <span className="meets__water">
          {section.water}
          {section.secNum > 0 && ` · Sec ${section.secNum}`}
        </span>
      </h2>

      <ul className="meets__list">
        {groups.map(({ place, dates }) => {
          const isToday = dates.includes(todayISO);
          return (
            <li key={place} className={`meets__item${isToday ? ' meets__item--today' : ''}`}>
              <p className="meets__place">{place}</p>
              <p className="meets__dates">
                {dates.map((d) => (
                  <span
                    key={d}
                    className={
                      d === todayISO
                        ? 'meets__date meets__date--today'
                        : d > todayISO
                          ? 'meets__date meets__date--future'
                          : 'meets__date meets__date--past'
                    }
                  >
                    {d === todayISO ? 'Today' : formatDate(d)}
                  </span>
                ))}
              </p>
              {/* Only worth a way to get there on the day itself. */}
              {isToday && (
                <a
                  className="meets__find"
                  href={mapsSearchUrl(`${place}, Pennsylvania`)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Find this place
                  <span aria-hidden="true"> ↗</span>
                </a>
              )}
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

export default memo(MeetingPoints);
