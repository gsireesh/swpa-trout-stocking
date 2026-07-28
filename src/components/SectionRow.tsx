import { memo } from 'react';

import { SPECIES_LABEL, type LatLng, type Species, type StockingEvent } from '../types.ts';
import {
  formatDate,
  formatDaysAgo,
  formatDaysAhead,
  formatDistance,
  type SectionView,
} from '../lib/data.ts';
import {
  OUTLOOK_LABEL,
  bandFor,
  bandsApplyTo,
  formatElevation,
  formatFeet,
  isBigWater,
  outlookFor,
} from '../lib/elevation.ts';
import { accessPointsFor } from '../lib/maps.ts';
import SeasonStrip from './SeasonStrip.tsx';

interface Props {
  view: SectionView;
  domain: [string, string];
  today: Date;
  year: number;
  /** Used to lead with whichever access point is closer to the angler. */
  origin: LatLng | null;
  selected: boolean;
  /** Takes the id so the parent can pass one stable callback for every row. */
  onSelect: (id: string) => void;
  onHover: (id: string | null) => void;
}

/** Species actually stocked on this reach, in a stable order. */
function speciesOn(events: StockingEvent[]): Species[] {
  const order: Species[] = ['brook', 'brown', 'rainbow', 'golden'];
  const present = new Set(events.flatMap((e) => e.species));
  return order.filter((s) => present.has(s));
}

function eventDateLabel(e: StockingEvent): string {
  return e.precision === 'week' ? `Week of ${formatDate(e.date)}` : formatDate(e.date);
}

function SectionRow({
  view,
  domain,
  today,
  year,
  origin,
  selected,
  onSelect,
  onHover,
}: Props) {
  const { section, distanceMiles, lastStocked, nextStocked, daysSinceLast, daysUntilNext } = view;
  const species = speciesOn(section.events);
  // The temperature reading is withheld for big water (rivers cool less than
  // half as fast with altitude) and outside south-western PA (where the bands
  // were fitted). The elevation itself is shown everywhere.
  const band =
    isBigWater(section.water) || !bandsApplyTo(section.county)
      ? null
      : bandFor(section.elevationFt?.mid);
  const outlook = outlookFor(band);
  // Only computed for the expanded row, so this stays off the list render path.
  const access = selected ? accessPointsFor(section, origin) : [];

  return (
    <li
      className={`row${selected ? ' row--selected' : ''}`}
      onMouseEnter={() => onHover(section.id)}
      onMouseLeave={() => onHover(null)}
    >
      <button
        type="button"
        className="row__button"
        onClick={() => onSelect(section.id)}
        aria-expanded={selected}
      >
        <span className="row__head">
          <span className="row__name">
            {section.water}
            {section.secNum > 0 && <span className="row__sec">Sec {section.secNum}</span>}
          </span>
          <span className="row__distance">{formatDistance(distanceMiles)}</span>
        </span>

        <span className="row__meta">
          {section.county} County
          {section.lengthMiles !== null && ` · ${section.lengthMiles.toFixed(1)} mi of water`}
          {section.elevationFt && (
            <>
              {' · '}
              <span className={`row__elev row__elev--${outlook ?? 'none'}`}>
                {formatFeet(section.elevationFt.mid)}
              </span>
            </>
          )}
          {section.specialRegs && <span className="row__flag">special regs</span>}
        </span>

        <SeasonStrip events={section.events} domain={domain} today={today} />

        <span className="row__timing">
          {lastStocked ? (
            <span className="row__timing-item">
              <span className="row__timing-label">Last</span>
              {formatDate(lastStocked.date)}
              <span className="row__ago">{formatDaysAgo(daysSinceLast!)}</span>
            </span>
          ) : (
            <span className="row__timing-item row__timing-item--empty">
              <span className="row__timing-label">Last</span>not yet this year
            </span>
          )}
          {nextStocked && (
            <span className="row__timing-item row__timing-item--next">
              <span className="row__timing-label">Next</span>
              {eventDateLabel(nextStocked)}
              <span className="row__ago">{formatDaysAhead(daysUntilNext!)}</span>
            </span>
          )}
        </span>

        {species.length > 0 && (
          <span className="chips">
            {species.map((s) => (
              <span key={s} className={`chip chip--${s}`}>
                {SPECIES_LABEL[s]}
              </span>
            ))}
          </span>
        )}
      </button>

      {selected && (
        <div className="detail">
          <dl className="detail__limits">
            <dt>Upstream</dt>
            <dd>{section.upper.description ?? '—'}</dd>
            <dt>Downstream</dt>
            <dd>{section.lower.description ?? '—'}</dd>
            {section.elevationFt && (
              <>
                <dt>Elevation</dt>
                <dd>{formatElevation(section.elevationFt)}</dd>
              </>
            )}
          </dl>

          {access.length > 0 && (
            <p className="directions">
              <a className="directions__go" href={access[0].url} target="_blank" rel="noreferrer">
                Directions
                <span aria-hidden="true"> ↗</span>
              </a>
              {/* The limit descriptions are listed directly above, so only the
                  end and the drive are named here. */}
              <span className="directions__target">
                {access[0].end === 'Midpoint'
                  ? 'mid-reach — may not have road access'
                  : `to the ${access[0].end.toLowerCase()} end${
                      access[0].distanceMiles !== null
                        ? `, ${formatDistance(access[0].distanceMiles)} away`
                        : ''
                    }`}
              </span>
              {access[1] && (
                <a
                  className="directions__alt"
                  href={access[1].url}
                  target="_blank"
                  rel="noreferrer"
                  title={access[1].description ?? undefined}
                >
                  {access[1].end.toLowerCase()} end
                  <span aria-hidden="true"> ↗</span>
                </a>
              )}
            </p>
          )}

          {band && outlook && (
            <p className={`detail__outlook detail__outlook--${outlook}`}>
              <b>{band.label}.</b> Creeks at this elevation averaged{' '}
              <b>{band.summerMeanF.toFixed(0)}&deg;F</b> in summer &mdash; {OUTLOOK_LABEL[outlook]}.
              <span className="detail__outlook-note">
                Regional average across {band.nSites} monitoring sites, 2018&ndash;2026. Not a
                measurement of this creek.
              </span>
            </p>
          )}

          {section.regulations.length > 0 && (
            <p className="detail__regs">
              {section.regulations.map((r, i) => (
                <span key={r.name}>
                  {i > 0 && ' · '}
                  {r.link ? (
                    <a href={r.link} target="_blank" rel="noreferrer">
                      {r.name}
                    </a>
                  ) : (
                    r.name
                  )}
                </span>
              ))}
            </p>
          )}

          <table className="detail__events">
            <caption>
              {section.events.length} stocking{section.events.length === 1 ? '' : 's'} in {year}
            </caption>
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Species</th>
              </tr>
            </thead>
            <tbody>
              {section.events.map((e, i) => (
                <tr
                  key={`${e.date}-${i}`}
                  className={e.date < todayISO(today) ? 'is-past' : 'is-future'}
                >
                  <td>
                    <span className="detail__date">{eventDateLabel(e)}</span>
                    {e.time && <span className="detail__time">{e.time}</span>}
                    {e.note && <span className="detail__note">{e.note}</span>}
                  </td>
                  <td>
                    <span className="chips chips--tight">
                      {e.species.map((s) => (
                        <span key={s} className={`chip chip--${s}`}>
                          {SPECIES_LABEL[s]}
                        </span>
                      ))}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {section.totals.adult !== null && (
            <p className="detail__totals">
              {section.totals.adult.toLocaleString()} adult trout planned for the season
              {section.totals.golden ? `, including ${section.totals.golden} golden rainbow` : ''}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Memoised because the list is ~1,000 rows statewide.
 *
 * Re-sorting changes the array order but not any row's props, so without this
 * every sort re-rendered all 1,000 rows and stalled for about a second. The
 * `view` objects are stable across sorts (built once per dataset/origin), so a
 * shallow prop comparison is enough.
 */
export default memo(SectionRow);

function todayISO(today: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${today.getFullYear()}-${p(today.getMonth() + 1)}-${p(today.getDate())}`;
}
