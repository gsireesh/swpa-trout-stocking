import type { StockingEvent } from '../types.ts';
import { parseISODate } from '../lib/data.ts';

interface Props {
  events: StockingEvent[];
  /** `[minISO, maxISO]` across the whole dataset, so every strip shares a scale. */
  domain: [string, string];
  today: Date;
}

/**
 * A one-dimensional view of a reach's stocking year: a tick per trip, with a
 * marker for today. Because every strip in the list shares one time domain, the
 * rhythm of a reach — front-loaded in March, or held back for October — reads at
 * a glance and comparably down the column.
 */
export default function SeasonStrip({ events, domain, today }: Props) {
  const start = parseISODate(domain[0]).getTime();
  const end = parseISODate(domain[1]).getTime();
  const span = Math.max(1, end - start);

  const pct = (t: number) => ((t - start) / span) * 100;
  const clamp = (n: number) => Math.max(0, Math.min(100, n));

  const todayPct = clamp(pct(today.getTime()));
  const todayInRange = today.getTime() >= start && today.getTime() <= end;

  return (
    <svg className="strip" height="18" aria-hidden="true">
      <line className="strip__axis" x1="0" y1="12.5" x2="100%" y2="12.5" />

      {todayInRange && (
        <line className="strip__today" x1={`${todayPct}%`} y1="1" x2={`${todayPct}%`} y2="17" />
      )}

      {events.map((e, i) => {
        const t = parseISODate(e.date).getTime();
        const x = clamp(pct(t));
        const past = t <= today.getTime();
        return (
          <line
            key={`${e.date}-${i}`}
            className={[
              'strip__tick',
              past ? 'strip__tick--past' : 'strip__tick--future',
              e.precision === 'week' ? 'strip__tick--approx' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            x1={`${x}%`}
            y1="4"
            x2={`${x}%`}
            y2="12.5"
          />
        );
      })}
    </svg>
  );
}
