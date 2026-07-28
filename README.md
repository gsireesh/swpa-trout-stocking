# PFBC Trout Stocking Map

A two-pane SPA over the Pennsylvania Fish & Boat Commission's adult trout
stocking schedule: a sortable list of stocked stream reaches on the left, and a
map of the actual stream geometry on the right.

- **Left pane** — one row per stocked reach, sortable by distance from your
  current location, by how recently it was stocked, or by what's stocking next.
  Filter by species, by free text, or to reaches with a stocking still to come.
- **Right pane** — the reaches drawn as real polylines on OpenStreetMap tiles.
  Selecting a row frames that reach; clicking a stream selects its row.
- **Directions** — each expanded reach hands off to Google Maps. The destination
  is a section *limit*, not the reach midpoint: PFBC defines limits by bridges and
  road crossings, which is where you actually park, whereas a midpoint is often
  mid-channel with no road near it. The closer limit to you leads; the other end
  is a secondary link.
- **Stocking meets** — the meeting place for each stocking trip appears as an
  overlay on the *map*, not in the list. It is only actionable on the day (it is
  where you turn up to help stock the truck), so it would be trivia in the list;
  the map pane has the room to state it plainly. A stocking happening **today**
  gets a "Find this place" link.

### Why meeting places aren't map pins

They are free text with no coordinates — informal local landmarks like
`CO GO's Bakersville RT31` or `Foul Tip Bar Int. 281 & Brownstown Hill Road`.
Nominatim resolved **0 of 8** samples, and missed even a full street address
(`1096 Route 210, Shelocta, PA`) and a named park, while `Ligonier, PA` resolved
fine — so it is the strings, not the request. There is no honest way to compute a
pin, so the text is displayed and today's meet links to a Google Maps *search*,
which handles fuzzy local names far better than any geocoder tried.

PFBC also spells the same landmark several ways (`Pavilion at Star Lake entrance
on RT 18` vs `…entrance RT 18`), so places are grouped on a normalised key that
drops punctuation, case and filler words — merging 4 duplicate pairs. Route
markers and numbers are deliberately left intact: wrongly merging two real
places is worse than listing one twice.

The data is **pre-scraped and committed** to `public/data/stockings.json`. The
app never talks to PFBC at runtime — the schedule is published about once a
year, and hotlinking their site on every page load would be rude.

```bash
npm install
npm run dev        # http://localhost:5173
```

## Deploying

Built for GitHub Pages as its own project repo. Because the personal site
`gsireesh.github.io` has a custom domain (`siree.sh`), **project repos for that
account are served under the same domain**, so this lands at:

```
https://siree.sh/<repo-name>/
```

No changes to the Jekyll site are needed. `.github/workflows/deploy.yml`
typechecks, tests, builds and publishes on every push to `main`.

`base` is not hard-coded. CI sets `BASE_PATH=/<repo-name>/` from the repository
name, so renaming the repo can't silently break every asset URL, and local
`npm run dev` / `npm run preview` stay at `/`.

```bash
BASE_PATH=/my-repo/ npm run build   # reproduce the CI build locally
npm run preview                     # serve it
```

### Why not put the build inside the Jekyll repo?

It would land at `siree.sh/trout/` and works in principle, but the al-folio
pipeline is hostile to a pre-built bundle:

- **`jekyll-minifier` would re-minify it.** It runs uglify-js, which cannot parse
  ES2020 — and this bundle contains 30 `??` and one `?.`. The app path would have
  to be added to the plugin's `exclude` list or the deploy silently ships a broken
  bundle.
- **The deploy workflow's `paths:` filter lists neither `.css` nor `.json`**, so
  refreshing the stocking data alone would not trigger a rebuild.
- `purgecss` is safe as configured (it only touches `_site/assets/css/*.css`), but
  that is one config edit away from stripping the app's stylesheet.

A separate repo avoids all three. If you'd rather have the shorter URL, the
minifier exclusion is the one change that is genuinely required.

### Refreshing the deployed data

`public/data/stockings.json` **is** the backing store — there is no runtime API
call. So updating the schedule is:

```bash
npm run scrape -- --refresh   # re-fetch from PFBC
git commit -am "Refresh stocking data"
git push                      # deploy
```

## Scope: the county whitelist

`src/config.ts` holds `COUNTY_WHITELIST`. It currently covers Allegheny plus the
surrounding counties:

> Allegheny, Armstrong, Beaver, Butler, Washington, Westmoreland, Fayette,
> Greene, Indiana, Lawrence, Somerset

**An empty array means "include everything"** — all 67 counties, statewide. The
whitelist is applied in two places:

- the scraper, which only fetches what the whitelist covers, and
- the app at load time, so you can narrow the view without re-scraping.

Shrinking the list is free. Growing it needs a `npm run scrape` to pull the new
counties. Emptying it entirely means a statewide scrape: ~1,030 reaches and
roughly 700 schedule pages instead of the current 164 and 119.

## Refreshing the data

```bash
npm run scrape                # use the on-disk cache where present
npm run scrape -- --refresh   # re-fetch every page from PFBC
npm run scrape -- --limit 5   # only the first 5 waters, for a smoke test
```

Every page fetched is cached under `scripts/.cache/`, so re-running the ETL
after a code change costs zero requests. The scraper goes sequentially with an
800 ms delay and a descriptive User-Agent; a full cold run is ~119 requests over
about two minutes.

Run this when PFBC publishes a new year (then bump `STOCKING_YEAR` in
`src/config.ts`), or mid-season if you want to pick up reschedules.

## Where the data comes from

Two sources, joined on `RFP_WaterID` + section number:

| Source | Provides |
| --- | --- |
| ArcGIS `TroutStockedSections_<year>` ([MapServer](https://fbweb.pa.gov/arcgis/rest/services/PFBC_Map_Services/TroutStockedSections_2026/MapServer/0)) | Stream **geometry** (polylines), county, reach length, regulations, season fish totals |
| `TroutStocking_ATW_GIS_RFP.aspx?RFP_WaterID=N` | The **dated events**: date, species, meeting place, time, hatchery, reschedule notes |

Using the ArcGIS geometry means the map draws the real shape of each reach
rather than a straight line between its endpoints.

### Source quirks the scraper handles

These are all real, and each one silently corrupted the output before it was
handled — hence `npm test`.

- **The events table has four different column layouts.** PFBC omits the
  `Revisions` and `Week Of` columns when no row in a given grid needs them, so
  columns are located by header label, never by fixed index.
- **`Week Of` rows leave `Date` blank.** These are trips PFBC has only committed
  to a week, not a day. They're kept, flagged as `precision: 'week'`, and drawn
  with a dashed tick.
- **`Mid_Long` is corrupt on at least one reach** (a longitude of `259.66`), so
  the representative point is computed from the geometry and every coordinate is
  validated against Pennsylvania's bounding box.
- **The same reach appears several times in the ArcGIS layer**, once per
  regulation designation covering it, with slightly different digitised
  geometry. Those rows are merged: richest geometry wins, regulations are unioned.
- **The parent grid ends with a blank footer row**, which must not consume a
  child-grid index or every reach's events would shift by one.

## Elevation

Every reach carries a ground elevation from **USGS 3DEP**, sampled at five points
along the polyline so a long reach reports a range rather than one number.
Resolution matters here: a 90 m DEM averages the streambed together with the
valley walls and read Deer Creek's upper limit at 1,004 ft where 3DEP gives
930 ft.

Elevation is in the app because it is the strongest *freely available* predictor
of how cold a small stream runs. Summer water temperature falls about **9 °F per
1,000 ft** — nearly three times the atmospheric lapse rate — because altitude
carries everything else that keeps a stream cold: high reaches are headwaters, so
they are smaller, steeper, shadier and more spring-fed.

| Elevation | Summer mean water temp, small creeks | Sites |
| --- | --- | --- |
| < 1000 ft | 70.5 °F | 69 |
| 1000–1500 ft | 64.3 °F | 36 |
| 1500–2000 ft | 62.0 °F | 11 |
| 2000+ ft | 58.3 °F | 9 |

A ~12 °F spread from valley floor to ridge, crossing the 68 °F trout-stress
threshold at roughly 1,000–1,200 ft. Reaches within about 30 miles of Pittsburgh
are nearly all below 1,000 ft, which is why the **Highest** sort exists.

Those figures are *regional averages from historical monitoring*, and the UI says
so wherever they appear. They are not a prediction for any individual creek, and
they are withheld for rivers, which cool less than half as fast with altitude.
Derivation: [`docs/water-temperature-model.md`](docs/water-temperature-model.md)
§11, reproducible with `npm run analyze:elevation`.

## Water temperature (calibrated, not yet in the UI)

`public/data/thermal.json` holds a per-reach water-temperature model, fitted
offline. It is **not wired into the app yet** — the numbers below are why that
decision needs making deliberately.

> Full write-up, including the validation strategy and the bugs it caught:
> [`docs/water-temperature-model.md`](docs/water-temperature-model.md).

```bash
npm run calibrate         # fit the model, write thermal.json
npm run validate:gauges   # independent check vs 8 summers of USGS daily values
npm run validate:live     # end-to-end check vs live gauges, right now
```

### How it works

Real-time water temperature exists for ~10% of stocked reaches. *Historical*
water temperature is far richer: the Water Quality Portal has 1,824 stream
monitoring sites in these 11 counties. So each creek's thermal behaviour is
learned from history offline, and driven at runtime by one keyless weather call:

```
Tw = w · Tgw + (1 − w) · EWMA_h(Tair) + c
```

- `Tgw` — climatological mean annual air temperature, a standard proxy for
  baseflow temperature (~52 °F here, which matches real SW PA groundwater).
- `EWMA_h` — exponentially weighted recent daily mean air temp; `h` is fitted
  per reach and comes out at a median of 3 days.
- `w` — groundwater weight in [0,1]. Spring-fed creeks sit near `Tgw` and barely
  move; runoff-fed creeks track the air.
- `c` — offset, fitted **separately for summer**, because one straight line
  across all seasons underpredicts warm months.

Only `temperature_2m` is used. The ERA5 archive and the forecast API name their
soil-temperature layers differently, so calibrating on one and predicting with
the other would bake in a bias that couldn't be validated.

### Measured accuracy

Validated against USGS **daily maxima** — the peak that actually kills released
trout — over 28,060 summer gauge-days that were never part of training:

| Tier | Coverage | Summer RMSE vs daily max | Bias |
| --- | --- | --- | --- |
| `own-history` — samples on this same water | 23 reaches (14%) | **2.9 °F** | −0.1 °F |
| `nearest-site` — borrowed from another nearby stream | 123 reaches (75%) | **7.3 °F** | −3.0 °F |
| `regional` — pooled model only | 18 reaches (11%) | ~7.5 °F | −3.1 °F |

The shipped `uncertaintyF` values come from **this** table, not from the
cross-validation inside `calibrate.ts`. That cross-validation shares the Water
Quality Portal's sampling biases and claimed 3.5 °F for the borrowed tier where
the true figure is 7.3 °F — a reminder that validating against the same source
you trained on can flatter a model badly.

### What that means in practice

Because the uncertainty band is applied honestly, a wrong point estimate
degrades to "borderline" instead of a confident wrong answer. Across those
28,060 summer days:

- **0.79%** were called fishable when the water was actually too warm.
- 0.51% were called too warm when the water was fine.
- ~65% came out "borderline", which is low information but not misleading.

So it is defensible as a *fishability indicator with a visible band and stated
provenance*. It is **not** good enough to print a bare number, and for the 86%
of reaches on the borrowed or regional tiers a ±7 °F band means "borderline"
most of the summer.

### Known limits

- **Dam-influenced reaches are wrong in both directions.** The Youghiogheny
  below the lake reads 59 °F against a 66 °F estimate (cold bottom release);
  Loyalhanna at Latrobe reads 77 °F against 68 °F. Air temperature cannot
  explain reservoir releases. These need flagging and excluding.
- **Acid-mine-drainage streams run warmer than any air-driven model predicts.**
  14 continuous loggers in the Stonycreek watershed supplied 73% of all raw
  samples before per-site capping; they are genuinely anomalous, not noisy.
- Matching sites to reaches relies on stream *names*, because proximity alone
  assigned Allegheny River samples to small tributaries. Proper NHD network
  tracing would fix this and probably move reaches from the 7.3 °F tier to the
  2.9 °F one — the single highest-value improvement available.

## Layout

```
src/
  config.ts            county whitelist + stocking year (shared with the ETL)
  types.ts             Dataset / Section / StockingEvent
  App.tsx              two-pane shell, filter + sort state
  components/
    SectionRow.tsx     one reach in the list, expanding to its full schedule
    SeasonStrip.tsx    per-row timeline of the season
    SeasonAxis.tsx     the shared scale the strips are read against
    StockingMap.tsx    Leaflet map, polylines, selection framing
  lib/
    data.ts            derive last/next stocking, filter, sort
    elevation.ts       elevation display + what altitude implies about temperature
    geo.ts             distance to the nearest point on a reach
    thermal.ts         water-temperature prediction (calibrated, not wired in)
    useGeolocation.ts  position, degrading to a Pittsburgh fallback
scripts/
  scrape.ts            the ETL (schedule, geometry, elevation)
  calibrate.ts         fit the water-temperature model
  validateGauges.ts    independent validation vs USGS daily values
  analyzeElevation.ts  altitude vs stream temperature
  lib/elevation.ts     3DEP / DEM lookups, cached per coordinate
  fixtures/            captured pages covering all four column layouts
```

Distance is measured to the **closest point on the reach**, not to its midpoint —
what matters is how far to the nearest water you could actually fish. If
geolocation is denied or unavailable, distances fall back to downtown Pittsburgh
and the list says so.

## Checks

```bash
npm test         # parser fixtures + sorting, filtering, distance, whitelist
npm run typecheck
npm run build
```

## Caveats

Stocking dates move, especially early in the season when PFBC reschedules around
weather and ice. The list shows PFBC's reschedule notes where they exist, but
confirm against [fishandboat.com](https://www.pa.gov/agencies/fishandboat)
before driving anywhere. Season fish totals come from the annual ArcGIS layer and
are per-reach for the year, not per trip.
