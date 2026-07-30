import { useCallback, useEffect, useMemo, useState } from 'react';

import { scopeLabel } from './config.ts';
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
import SectionList from './components/SectionList.tsx';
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

  // Kept in step with the masthead, so the tab can't advertise a region the data
  // doesn't cover the way the heading briefly did.
  useEffect(() => {
    document.title = `Trout Stocking · ${scopeLabel()}`;
  }, []);

  const views = useMemo(
    () => (dataset ? buildViews(dataset.sections, geo.origin, today) : []),
    [dataset, geo.origin, today],
  );

  /**
   * Filtered but unsorted. The map draws a set, not a sequence, so handing it a
   * sort-independent array means changing the sort does not touch it at all —
   * worth ~250 ms per sort with a thousand reaches on screen.
   */
  const matching = useMemo(() => applyFilters(views, filters), [views, filters]);

  const visible = useMemo(() => sortViews(matching, sortMode), [matching, sortMode]);

  /** Shared time domain for every season strip, so the strips are comparable. */
  const domain = useMemo<[string, string]>(
    () =>
      seasonDomain(
        views.flatMap((v) => v.section.events.map((e) => e.date)),
        dataset?.stockingYear ?? new Date().getFullYear(),
      ),
    [views, dataset],
  );

  // Stable identities, so the memoised rows don't invalidate on every render.
  const handleSelect = useCallback(
    (id: string) => setSelectedId((current) => (current === id ? null : id)),
    [],
  );
  const handleHover = useCallback((id: string | null) => setHoveredId(id), []);

  const toggleSpecies = (s: Species) =>
    setFilters((f) => ({
      ...f,
      species: f.species.includes(s) ? f.species.filter((x) => x !== s) : [...f.species, s],
    }));

  const upcomingCount = views.filter((v) => v.nextStocked).length;
  /*
   * Counted from the reaches actually on screen, not from the whitelist recorded
   * at scrape time. The app can narrow scope without re-scraping, so a statewide
   * file viewed through an 11-county whitelist reported "0 counties" when this
   * read `dataset.counties`.
   */
  const countyCount = useMemo(
    () => new Set(views.map((v) => v.section.county).filter(Boolean)).size,
    [views],
  );
  const selectedSection =
    visible.find((v) => v.section.id === selectedId)?.section ?? null;

  return (
    <div className="app">
      <section className="pane pane--list">
        <header className="masthead">
          <h1 className="masthead__title">
            Trout Stocking
            <span className="masthead__region">{scopeLabel()}</span>
          </h1>
          <p className="masthead__meta">
            {dataset ? (
              <>
                <b>{dataset.stockingYear}</b> schedule · {views.length} reaches ·{' '}
                {countyCount === 67 ? 'all 67 counties' : `${countyCount} counties`}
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
        ) : !dataset ? (
          // Explicitly gated on the dataset: the list needs the stocking year, and
          // reading it off a null dataset used to be masked by an empty `.map()`.
          <p className="empty">Loading the stocking schedule…</p>
        ) : visible.length === 0 ? (
          <p className="empty">
            Nothing matches those filters. Clear the search or turn a species back on.
          </p>
        ) : (
          <>
            <SeasonAxis domain={domain} today={today} />
            <SectionList
              views={visible}
              domain={domain}
              today={today}
              year={dataset.stockingYear}
              origin={geo.origin}
              selectedId={selectedId}
              onSelect={handleSelect}
              onHover={handleHover}
            />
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
          views={matching}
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
