import { useEffect, useMemo, useState } from 'react';

import { COUNTY_WHITELIST } from './config.ts';
import { ALL_SPECIES, SPECIES_LABEL, type Dataset, type Species } from './types.ts';
import {
  applyFilters,
  buildViews,
  loadDataset,
  seasonDomain,
  sortViews,
  startOfToday,
  SORT_DESCRIPTIONS,
  SORT_LABELS,
  type Filters,
  type SortMode,
} from './lib/data.ts';
import { useGeolocation } from './lib/useGeolocation.ts';
import SeasonAxis from './components/SeasonAxis.tsx';
import SectionRow from './components/SectionRow.tsx';
import MeetingPoints from './components/MeetingPoints.tsx';
import StockingMap from './components/StockingMap.tsx';

export default function App() {
  const [dataset, setDataset] = useState<Dataset | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [sortMode, setSortMode] = useState<SortMode>('distance');
  const [filters, setFilters] = useState<Filters>({
    species: [],
    query: '',
    upcomingOnly: false,
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const geo = useGeolocation();
  // Pinned once per session so rows don't reshuffle if the tab is left open past midnight.
  const today = useMemo(startOfToday, []);

  useEffect(() => {
    loadDataset().then(setDataset, (err: Error) => setLoadError(err.message));
  }, []);

  const views = useMemo(
    () => (dataset ? buildViews(dataset.sections, geo.origin, today) : []),
    [dataset, geo.origin, today],
  );

  const visible = useMemo(
    () => sortViews(applyFilters(views, filters), sortMode),
    [views, filters, sortMode],
  );

  /** Shared time domain for every season strip, so the strips are comparable. */
  const domain = useMemo<[string, string]>(
    () =>
      seasonDomain(
        views.flatMap((v) => v.section.events.map((e) => e.date)),
        dataset?.stockingYear ?? new Date().getFullYear(),
      ),
    [views, dataset],
  );

  const toggleSpecies = (s: Species) =>
    setFilters((f) => ({
      ...f,
      species: f.species.includes(s) ? f.species.filter((x) => x !== s) : [...f.species, s],
    }));

  const upcomingCount = views.filter((v) => v.nextStocked).length;
  const selectedSection =
    visible.find((v) => v.section.id === selectedId)?.section ?? null;

  return (
    <div className="app">
      <section className="pane pane--list">
        <header className="masthead">
          <h1 className="masthead__title">
            Trout Stocking
            <span className="masthead__region">Southwestern Pennsylvania</span>
          </h1>
          <p className="masthead__meta">
            {dataset ? (
              <>
                <b>{dataset.stockingYear}</b> schedule · {views.length} reaches ·{' '}
                {COUNTY_WHITELIST.length === 0
                  ? 'all counties'
                  : `${dataset.counties.length} counties`}
              </>
            ) : (
              'Loading…'
            )}
          </p>
        </header>

        <div className="controls">
          <label className="search">
            <span className="visually-hidden">Search by water, county, or meeting place</span>
            <input
              type="search"
              placeholder="Search water, county, or meeting place"
              value={filters.query}
              onChange={(e) => setFilters((f) => ({ ...f, query: e.target.value }))}
            />
          </label>

          <div className="sorts" role="group" aria-label="Sort order">
            {(Object.keys(SORT_LABELS) as SortMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                className={`sort${sortMode === mode ? ' sort--on' : ''}`}
                aria-pressed={sortMode === mode}
                aria-label={SORT_DESCRIPTIONS[mode]}
                title={SORT_DESCRIPTIONS[mode]}
                onClick={() => setSortMode(mode)}
              >
                {SORT_LABELS[mode]}
              </button>
            ))}
          </div>

          <div className="filters">
            {ALL_SPECIES.map((s) => (
              <button
                key={s}
                type="button"
                className={`chip chip--${s} chip--toggle${
                  filters.species.includes(s) ? ' chip--on' : ''
                }`}
                aria-pressed={filters.species.includes(s)}
                onClick={() => toggleSpecies(s)}
              >
                {SPECIES_LABEL[s]}
              </button>
            ))}
            <label className="switch">
              <input
                type="checkbox"
                checked={filters.upcomingOnly}
                onChange={(e) => setFilters((f) => ({ ...f, upcomingOnly: e.target.checked }))}
              />
              Still to come ({upcomingCount})
            </label>
          </div>

          {geo.isFallback && (
            <p className="notice">
              {geo.status === 'locating'
                ? 'Finding your location…'
                : (geo.message ?? 'Using downtown Pittsburgh for distances.')}
              {geo.status !== 'locating' && (
                <button type="button" className="notice__action" onClick={geo.retry}>
                  Try again
                </button>
              )}
            </p>
          )}
        </div>

        {loadError ? (
          <p className="empty">
            {loadError}
            <br />
            <code>npm run scrape</code> writes the dataset this page reads.
          </p>
        ) : visible.length === 0 && dataset ? (
          <p className="empty">
            Nothing matches those filters. Clear the search or turn a species back on.
          </p>
        ) : (
          <>
            <SeasonAxis domain={domain} today={today} />
            <ol className="rows">
            {visible.map((view) => (
              <SectionRow
                key={view.section.id}
                view={view}
                domain={domain}
                today={today}
                year={dataset!.stockingYear}
                origin={geo.origin}
                selected={view.section.id === selectedId}
                onSelect={() =>
                  setSelectedId((id) => (id === view.section.id ? null : view.section.id))
                }
                onHover={setHoveredId}
              />
            ))}
            </ol>
          </>
        )}

        {dataset && (
          <footer className="colophon">
            Data from the Pennsylvania Fish &amp; Boat Commission, captured{' '}
            {new Date(dataset.generatedAt).toLocaleDateString()}. Dates change — confirm against{' '}
            <a href="https://www.pa.gov/agencies/fishandboat" target="_blank" rel="noreferrer">
              fishandboat.com
            </a>{' '}
            before you drive.
          </footer>
        )}
      </section>

      <section className="pane pane--map">
        <StockingMap
          views={visible}
          origin={geo.origin}
          originIsFallback={geo.isFallback}
          selectedId={selectedId}
          hoveredId={hoveredId}
          onSelect={setSelectedId}
        />
        <MeetingPoints section={selectedSection} today={today} />
      </section>
    </div>
  );
}
