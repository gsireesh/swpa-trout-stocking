import { parseISODate } from '../lib/data.ts';

interface Props {
  domain: [string, string];
  today: Date;
}

/**
 * The scale every row's season strip is drawn against, printed once at the top
 * of the list rather than repeated on each row. Aligned to the same horizontal
 * padding as the strips, so month positions read straight down the column.
 */
export default function SeasonAxis({ domain, today }: Props) {
  const startMs = parseISODate(domain[0]).getTime();
  const endMs = parseISODate(domain[1]).getTime();
  const span = Math.max(1, endMs - startMs);
  const clamp = (n: number) => Math.max(0, Math.min(100, n));
  const pct = (t: number) => clamp(((t - startMs) / span) * 100);

  const months: Array<{ label: string; x: number }> = [];
  const cursor = new Date(parseISODate(domain[0]).getFullYear(), parseISODate(domain[0]).getMonth(), 1);
  while (cursor.getTime() <= endMs) {
    months.push({
      label: cursor.toLocaleDateString(undefined, { month: 'short' }),
      x: pct(cursor.getTime()),
    });
    cursor.setMonth(cursor.getMonth() + 1);
  }

  const todayX = pct(today.getTime());
  const todayInRange = today.getTime() >= startMs && today.getTime() <= endMs;

  return (
    <div className="axis">
      <svg className="axis__svg" height="26" role="img" aria-label="Stocking season timeline scale">
        {months.map((m) => (
          <g key={m.label}>
            <text className="axis__month" x={`${m.x}%`} y="9" dx={m.x === 0 ? 0 : 2}>
              {m.label}
            </text>
            <line className="axis__tick" x1={`${m.x}%`} y1="14" x2={`${m.x}%`} y2="20" />
          </g>
        ))}
        <line className="axis__line" x1="0" y1="20" x2="100%" y2="20" />
        {todayInRange && (
          <line className="axis__today" x1={`${todayX}%`} y1="12" x2={`${todayX}%`} y2="25" />
        )}
      </svg>
      <p className="axis__legend">
        <span className="axis__key axis__key--past" /> stocked
        <span className="axis__key axis__key--future" /> to come
        <span className="axis__key axis__key--approx" /> week only
        <span className="axis__key axis__key--today" /> today
      </p>
    </div>
  );
}
