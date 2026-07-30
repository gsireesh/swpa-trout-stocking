# Water temperature model

How `public/data/thermal.json` is produced, what it's worth, and where it breaks.

Written after the fact as a single account, because the work involved several
course corrections that are easier to understand in order than in isolation.

- **Goal:** estimate whether a stocked reach is cold enough to fish without
  killing released trout.
- **Constraint:** the app is a static SPA. No backend, no API keys, no proxy.
- **Status:** calibrated and committed, **not wired into the UI**. The accuracy
  varies enough by reach that wiring it in is a product decision, not a
  mechanical one.
- **Region:** everything below was measured on the 11 south-western counties
  (Allegheny and its neighbours), which is also the app's shipped scope — chosen
  partly so these figures describe the whole dataset rather than a corner of it.
  `bandsApplyTo()` still enforces the boundary, so widening `COUNTY_WHITELIST`
  degrades gracefully instead of quoting SW PA numbers for Erie County.

---

## 1. The problem, and the asymmetry that solves it

The obvious source is USGS real-time gauges. In this region they're inadequate
for this purpose, as expected:

- 147 active PA stream gauges report water temperature; 34 fall in the
  11-county area.
- Only **16 of 164 stocked reaches** share a named stream with one.
- For most reaches the *nearest* gauge is the Ohio, Allegheny or Monongahela —
  thermally nothing like a small stocked tributary. Using them would be worse
  than useless.

But there are two different coverage questions, and they have opposite answers:

| | Coverage of the 164 reaches |
| --- | --- |
| **Real-time** water temperature | **~10%** |
| **Historical** water temperature | **~95%** of reaches have *some* nearby data |

The Water Quality Portal (`waterqualitydata.us`, EPA/USGS) holds **1,824 stream
monitoring sites** in these counties, with timestamped discrete samples going
back years — on creeks as small as Beaverdam Run and Allen Creek.

**So: learn each creek's thermal personality offline from the dense historical
record, then drive it at runtime with cheap current weather.** History says how
this creek behaves; weather says what today is doing.

An important caveat that surfaced later: "some nearby data" is not the same as
"enough data to fit a model." The real figure for reaches with usable
same-water history is **14%**, not 95%. See §5.

---

## 2. Data sources

Everything is keyless and CORS-open (`Access-Control-Allow-Origin: *`), verified,
which is what keeps this a static SPA.

| Source | Used for | When |
| --- | --- | --- |
| WQP `Station/search` + `Result/search` | Historical water temperature: 1,824 sites, 413,789 raw samples | Offline |
| Open-Meteo **archive** (ERA5-Land) | Daily mean air temperature 2018-01-01 → present, per 0.1° cell | Offline |
| Open-Meteo **forecast** (`past_days`) | Recent daily mean air temperature | **Runtime** |
| USGS NWIS `dv` (daily values) | Independent validation: daily mean *and max* water temp | Offline |
| USGS NWIS `iv` (instantaneous) | Live end-to-end sanity check | Offline |

API quirks worth remembering:

- WQP `Result/search` needs `dataProfile=resultPhysChem`, and `countycode` must
  be **repeated** as separate parameters — comma-joining returns HTTP 400, and
  11 counties in one request returns 500. One request per county.
- Open-Meteo's rate limit is weighted by *response size*, not request count. 20
  locations × 3,123 days tripped 429 at only a handful of requests. Batches of 5
  with a 2.5 s gap work.
- ERA5 reanalysis lags real time by ~5 days, so the calibration window ends
  six days back.

Every fetch is cached under `scripts/.cache/`, so re-running any analysis after a
code change costs zero requests to anybody's server.

---

## 3. The model

Per reach:

```
Tw  =  w · Tgw  +  (1 − w) · EWMA_h(Tair)  +  c
```

| Term | Meaning |
| --- | --- |
| `Tgw` | Climatological mean annual air temperature at the reach — a standard proxy for shallow groundwater / baseflow temperature. Comes out ~11.1 °C (51.9 °F) locally, which matches real SW PA groundwater. Computed offline, shipped. |
| `EWMA_h(Tair)` | Exponentially weighted mean of recent daily mean air temperature, half-life `h` days. Fitted from `{0,1,2,3,5,7,10,14,21}`; **median fitted value 3 days**. |
| `w` | Groundwater weight, clamped to [0,1]. A spring-fed creek sits near `Tgw` and barely moves; a runoff-fed creek tracks the air. **Median 0.08** (p10 0.00, p90 0.32). |
| `c` | Residual offset. Fitted **separately for summer** — see §7, bug 2. |

Two deliberate choices:

**Only `temperature_2m` is used.** Open-Meteo's soil-temperature layers were an
attractive groundwater proxy — ERA5 soil at depth read 19.1–20.5 °C while air
swung 10.1–29.9 °C, beautifully damped. But the archive (ERA5) and forecast
(ICON) APIs expose *different depth layers under different names*. Calibrating on
one and predicting with the other would bake in a bias impossible to validate.
The climatological-mean-air-temperature proxy is available identically from both.

**`w` is the transferable parameter.** Per site, fitting slope+intercept on
lagged air temp is algebraically equivalent to this form. The reason for
parameterising it this way is that `w` is physically bounded and meaningful, so it
can be *borrowed* by a reach with no data of its own, where a raw regression
intercept could not.

---

## 4. Fitting

**Per site.** For each candidate half-life: build (EWMA air temp, observed water
temp) pairs, run least squares, derive `w = 1 − slope` clamped to [0,1],
re-derive the offset from the training mean, then score *the clamped model* —
not the unconstrained fit. Pick the half-life with the lowest RMSE.

**Per reach.** Rather than requiring one well-sampled site, pool every sample
from all contributing sites and fit once. Three sites with four samples each on
the same creek are jointly fittable where none is individually. A site
contributes if:

- it is on the **same named water**, within 8 miles, **or**
- it sits within 0.25 mi of the channel **and** matches the reach's size class.

**Tiers.** Every reach ends up in one of three, and the tier determines the
uncertainty shown:

| Tier | Rule | Count |
| --- | --- | --- |
| `own-history` | Enough pooled samples on this water (≥8 across ≥3 months) | 23 (14%) |
| `nearest-site` | Borrow `w`, `h`, `c` from a fitted site that is size-compatible and within 12 effective miles; use this reach's own local `Tgw` | 123 (75%) |
| `regional` | Single pooled regression fitted across all sites | 18 (11%) |

---

## 5. Data hygiene — what had to be thrown out, and why

This was most of the work, and skipping any of it produced confidently wrong
numbers.

**Variable column layouts.** The PFBC schedule pages serve *four* different
column sets for the events grid (`Revisions` and `Week Of` appear only when
needed). An early parser using fixed indices silently dropped every event on 106
of 164 reaches. Columns are now located by header label. This is why
`scripts/scrape.test.ts` pins all four layouts with real captured fixtures.

**Non-natural monitoring points.** WQP types them "Stream", but one of the
highest-volume sites was `McGee Run 1 @ lift station` — sewage infrastructure,
thermally decoupled from weather. Excluded by name pattern (lift station,
outfall, effluent, WWTP, STP, discharge, AMD, lagoon, tailrace, intake).

**One study dominating everything.** 14 continuous loggers, each with ~24,000
readings, supplied **73% of all 413,789 samples** — and all 14 are from a single
acid-mine-drainage restoration study in the Stonycreek watershed. AMD streams
receive warm mine discharge, so they run 6–8 °F warmer than *any* air-driven
model predicts. Their bias is real, not noise. Capped at **4 samples per site per
calendar month**, which drops 413,789 → 5,474 and restores one-site-one-vote.

**Name matching, not proximity.** The worst failure mode here is lending a big
river's thermal behaviour to a small creek. Proximity alone did exactly that:
Cowanshannock Creek was "calibrated" on Allegheny River samples 1.83 mi away, and
Dunbar Creek on a Youghiogheny site. Fixed by:

- Measuring distance to the **actual stream polyline**, not just the reach's
  three endpoint/midpoint coordinates.
- Requiring a shared distinctive word in the stream name (stop-words like
  `creek`, `run`, `north`, `fork` removed) for any match beyond 0.25 mi.
- A crude `river`/`creek` size class, with a 15-mile effective-distance penalty
  for borrowing across it.

Big-river-donor-for-small-creek went from widespread to **zero**.

**Corrupt coordinates.** PFBC's `Mid_Long` is garbage on at least one reach
(longitude 259.66). Midpoints are computed from geometry; every coordinate is
validated against a Pennsylvania bounding box.

---

## 6. Validation — three layers, deliberately

The layers exist because the cheapest one is also the most flattering.

**Layer 1 — internal cross-validation** (`calibrate.ts`). Leave-one-year-out
within each site, leave-one-site-out across sites, against baselines (global
mean; monthly climatology). Catches gross errors. **Shares every bias the WQP
samples have**, so its numbers cannot be trusted as accuracy claims.

**Layer 2 — independent gauge validation** (`validateGauges.ts`). USGS daily
values at 30 regional gauges over eight summers: **28,060 summer gauge-days**
never seen in training. Compares against daily **mean** (is the model sound?) and
daily **max** (is it useful, since peak temperature is what kills fish?).

**Layer 3 — live end-to-end** (`validateLive.ts`). Uses the shipped
coefficients, today's real forecast data, and the actual runtime code path in
`src/lib/thermal.ts`, against instantaneous gauge readings.

### Results — summer, vs USGS daily maximum

| Tier | Coverage | RMSE | Bias | p90 abs error |
| --- | --- | --- | --- | --- |
| same-stream | 14% | **2.93 °F** | −0.14 °F | 4.9 °F |
| nearest-site | 75% | **7.34 °F** | −2.97 °F | 12.5 °F |
| regional | 11% | 4.22 °F (n=1,915) | −3.06 °F | 6.5 °F |

> **Read the same-stream row with care.** Every gauge in that tier is a *river*
> — 5 rivers, 0 small creeks. Large water has huge thermal mass and stable flow,
> so it is intrinsically far easier to predict than a two-mile stocked creek.
> That 2.93 °F does **not** transfer to the 161 small creeks that make up almost
> all of this dataset. See §10 for what small creeks actually achieve.

For reference, a monthly-climatology baseline gives 6.5 °F summer RMSE — so the
borrowed tier is barely better than "look up the calendar."

**The shipped `uncertaintyF` values come from this table, not from layer 1.**
Layer 1 claimed 3.53 °F for the borrowed tier where the truth is 7.34 °F. That
gap is the single most important lesson in this document: validating against the
same source you trained on can flatter a model by a factor of two.

### The decision metric

RMSE is not the thing. The thing is: *how often would we tell someone to go
fishing when the water is lethal?* Across those 28,060 summer days, using the
shipped bands:

| Outcome | Rate |
| --- | --- |
| **Dangerous** — said fishable, actually too warm | **0.79%** |
| Over-cautious — said too warm, actually fine | 0.51% |
| Correctly said too warm | 31% |
| Hedged to "borderline" | ~65% |

The wide bands are doing exactly the intended work: they convert most wrong point
estimates into "borderline" rather than a confident wrong answer.

### Layer 3, and why it looks worse

n=4, RMSE 6.34 °F, verdict agreement 1/4. Two large misses: Youghiogheny below
the lake reads 59.2 °F against a 66.0 °F estimate; Loyalhanna at Latrobe reads
77.0 °F against 67.9 °F.

**Three of the four checkable gauges are at dams.** Gauges on stocked trout water
in SW PA are disproportionately sited at reservoirs, so layer 3 is a worst-case
sample of exactly the case the model cannot handle. Trust the 28,060-day figure;
treat layer 3 as a dam-failure detector, which is what it turned out to be.

---

## 7. Bugs the validation caught

Recorded because each produced plausible-looking output while being wrong.

1. **Clamping without re-centering.** `w` was clamped to [0,1] but the offset was
   still derived from the *unclamped* regression intercept. A fit with slope 1.8
   got slope forced to 1.0 while keeping an intercept fitted for a steeper line —
   predicting wildly cold at high air temperatures. Symptom: −5.7 °F summer bias
   and a p90 per-site RMSE of **35 °F**. Fix: derive the offset from the training
   mean so clamping cannot shift the level.

2. **One straight line across all seasons.** The true air–water relationship
   flattens at both extremes, so a single linear fit underpredicts summer. Cost
   about **2.8 °F** of summer cold bias. Fix: a summer-specific offset
   (`cSummer`), fitted on June–September only.

3. **Mean vs max.** WQP grab samples cluster 09:00–15:00, so the model learned
   late-morning temperature — but the afternoon peak is what kills fish. Measured
   the gap at regional gauges (**+2.12 °F**) and applied it as `PEAK_OFFSET_C`
   when predicting a peak.

   Fixes 2 and 3 together took same-stream RMSE from 3.83 → **2.93 °F** and bias
   from −2.64 → **−0.14 °F**.

4. **Pooled metrics hiding everything.** With 14 loggers carrying 73% of the
   samples, a pooled RMSE described those 14 sites, not the model. Fix: report
   per-site RMSE distributions alongside pooled, and cap per site-month.

5. **Cache key by batch index.** Archive responses were cached as
   `archive-...-<batchIndex>.json`; changing the batch size silently returned the
   wrong number of locations. Fix: cache one file per grid cell.

6. **A phantom parent row.** The PFBC grid ends with a blank `noprint` footer row.
   Counting it as a data row would shift every reach's events by one. It must be
   skipped *before* the child-grid index increments.

---

## 8. What ships, and how uncertainty is used

`public/data/thermal.json` (32 KB):

```jsonc
{
  "model": "Tw = w*Tgw + (1-w)*EWMA_h(Tair) + c",
  "uncertaintyF": { "own-history": 3.0, "nearest-site": 7.3, "regional": 7.5 },
  "crossValidationF": { /* layer-1 numbers, retained and labelled as optimistic */ },
  "cells":   { "40.60,-79.90": { "tgw": 11.07 } },
  "reaches": { "6063-2": { "w": 0, "c": 2.005, "cSummer": 3.1, "halfLife": 7,
                           "tier": "nearest-site", "cell": "40.60,-79.90" } }
}
```

Runtime cost is one Open-Meteo call per 0.1° grid cell, deduped across visible
reaches and cacheable for hours.

`src/lib/thermal.ts` holds the prediction and the verdict logic, covered by 16
tests. Thresholds: good below **65 °F**, stress above **68 °F**, lethal near
**75 °F**.

```ts
verdictFor(estimateF, uncertaintyF)
//  'good'      when estimate + band  <  65
//  'too-warm'  when estimate − band  >  68
//  'marginal'  otherwise — the band straddles the threshold
```

The band is the whole design. An estimate whose interval crosses 68 °F is
reported as *borderline*, never as a confident side. A 60 °F estimate on the
±7.3 °F tier is honestly "borderline", because the interval reaches 67 °F.

---

## 9. Known limits

- **Dam-influenced reaches are wrong in both directions** and need flagging and
  excluding before any UI. Bottom-release tailwaters run cold (Yough, −7 °F
  error); re-equilibrated reaches below dams run warm (Loyalhanna, +9 °F). Air
  temperature cannot explain reservoir operations.
- **AMD streams are unpredictable from weather.** Warm mine discharge dominates.
  These deserve a low-confidence flag, not an estimate.
- **The 75% tier is limited by *matching*, not modelling.** It is inaccurate
  because it borrows from a different stream, not because the equation is wrong —
  same-stream fits are good. Proper **NHD network tracing** (`RFP_WaterID` →
  NHDPlus reach, or WQP's `HUCTwelveDigitCode` for subwatershed matching) would
  move reaches from the 7.3 °F tier toward the 2.9 °F one. This is the single
  highest-value improvement available, worth more than any refinement of the
  equation.
- WQP samples are daytime-biased, so nocturnal minima are extrapolated, not
  learned.

---

## 10. How much data do the small creeks actually have?

Run `npx tsx scripts/analyzeCoverage.ts` to reproduce all of this.

**Sample depth, not stream size, is the binding constraint.** Leave-one-year-out
summer CV, sliced by size class and record depth:

| Water | Samples | Per-site median RMSE | Per-site p90 | Sites |
| --- | --- | --- | --- | --- |
| Small creeks | 20–49 | 3.43 °F | **8.01 °F** | 21 |
| Small creeks | **≥50** | **2.52 °F** | 3.34 °F | 17 |
| Rivers / lakes | any depth | 1.97–2.55 °F | 2.8–4.7 °F | 37 |

Rivers are easy at any depth. Small creeks are noisy and need roughly **50
observations across several years** to pin the relationship down — but once they
have it, they are as predictable as rivers. The approach is sound for small
creeks; the data usually isn't there.

**What the 164 stocked reaches actually have** (161 of them are small creeks):

| Matched samples | Reaches |
| --- | --- |
| 0 | **88 (54%)** |
| 1–7 | 15 |
| ≥8 | 61 (37%) |
| ≥20 | 44 (27%) |
| **≥50, ≥2 years, ≥3 months** | **36 (22%)** |

Of those 36, four are the acid-mine-drainage logger reaches (Huling Run, Toms
Run, Tubmill Creek, Beaverdam Run) which are thermally anomalous and should be
excluded, leaving **~32 genuinely usable reaches**.

**Of the 88 reaches with nothing:**

- 17 have ≥50 samples on a site within 2 miles that name-matching missed —
  recoverable with NHD network tracing.
- 19 are only reachable within 5 miles — marginal.
- **52 (32% of all reaches) have no meaningful data within 5 miles.** Nobody has
  measured these creeks. No modelling improvement can fix that.

**Where the well-measured reaches are.** Only **5 of 36 lie within 30 miles of
Pittsburgh**; 22 fall in the 30–50 mile band and Somerset County alone holds 14.
The good coverage is concentrated in the Laurel Highlands (Laurel Hill Creek has
five deep-record sections), Greene County, and Slippery Rock Creek. So the
question this data can answer is not "where do I fish tonight" but "is it worth
driving to Laurel Hill this weekend."

**A validation gap that cannot currently be closed.** The 2.52 °F figure comes
from same-source cross-validation, not the independent gauge check — because
**no small creek in the region has both a real-time gauge and a deep Water
Quality Portal record**. There is nothing to validate small creeks against.
Treat 2.52 °F as optimistic. It is more trustworthy than the leave-one-site-out
number that overstated the borrowed tier by 2× (that failure was spatial
transfer; this is temporal CV at a single well-sampled site), but it is not
independently confirmed.

**The "borderline everywhere" problem is partly self-inflicted.**
`GOOD_MAX_F` (65 °F) and `STRESS_F` (68 °F) sit only 3 °F apart, so a full-RMSE
band guarantees a wide `marginal` zone. Even at ±3 °F you only get a crisp
verdict below ~62 °F or above ~71 °F. Defining `good` as "upper bound below the
68 °F stress threshold" rather than "below 65 °F" would widen the useful range
considerably, and is worth revisiting before any UI work.

## 11. Altitude

`npm run analyze:elevation`. 175 sites with ≥4 summer samples, elevations from
USGS 3DEP, spanning 680–2,690 ft.

**Yes, and strongly — but not for the obvious reason.**

| Relationship | Slope | r |
| --- | --- | --- |
| Summer water temp vs elevation, small creeks | **−9.0 °F / 1000 ft** | −0.76 |
| Summer water temp vs elevation, rivers | −3.1 °F / 1000 ft | −0.42 |
| Mean annual **air** temp vs elevation | −3.0 °F / 1000 ft | −0.82 |

The atmospheric lapse rate is −3.0 °F/1000 ft, textbook. But small-creek water
cools **~2.7× faster than that** with altitude. Altitude is doing far more to the
water than it does to the air, because elevation travels with everything else
that keeps a stream cold: high reaches are headwaters — smaller, steeper, more
shaded, shorter sun exposure, and more groundwater-fed. Rivers are a third as
sensitive, since they integrate a whole watershed.

That last mechanism is measurable directly: **the groundwater weight `w` rises
+0.187 per 1000 ft (r = 0.65).** High streams really are more spring-buffered.

**Elevation source matters, and fixing it strengthened the result.** These
figures were first computed from 0.1° weather-grid elevations, which average the
streambed together with the valley walls and read ~74 ft too high in narrow
valleys. Recomputing on 3DEP moved the small-creek slope from −7.3 to
**−9.0 °F/1000 ft** and r from −0.67 to **−0.76**: the coarse DEM was attenuating
a real relationship, exactly as measurement error in a predictor should. The app
stores 3DEP elevations for the same reason.

**Practical summary, which needs no model at all:**

| Elevation | Summer mean water temp (small creeks) | Sites |
| --- | --- | --- |
| < 1000 ft | 70.5 °F | 69 |
| 1000–1500 ft | 64.3 °F | 36 |
| 1500–2000 ft | 62.0 °F | 11 |
| 2000+ ft | 58.3 °F | 9 |

A ~12 °F spread from valley floor to ridge, crossing the 68 °F stress threshold
at roughly **1,000–1,200 ft**. Elevation alone is a serviceable fishability
heuristic, and it is nearly free.

This table is what the app ships in `src/lib/elevation.ts`. Note the band figures
are *means*: a band averaging 64 °F still holds plenty of creeks and plenty of
days above 68 °F, so the app requires 5 °F of headroom before it will call a band
cold, leaving the 1,000–1,500 ft band honestly hedged.

**Does the model need an elevation term? No.** Residual summer bias vs elevation
is **−0.00 °F/1000 ft (r = −0.02)** — perfectly flat. Elevation is already fully
absorbed, because `w` and `c` are fitted from each site's own history and local
air temperature is already elevation-downscaled.

But note the corollary: that absorption is exactly *why* the borrowed-donor tier
fails. Borrowing `w` and `c` from a site 1,000 ft lower imports the wrong thermal
level. Since `w` correlates with elevation at r = 0.56, **choosing donors by
elevation similarity — not just distance and size class — is a principled
improvement to the 75% tier**, and cheaper than NHD tracing.

**Caveats.** Elevation is confounded with stream size, shading and geology —
headwaters are high, small and shaded at once — so these are associations, not
isolated causal effects of altitude. The two highest bands rest on only 11 and 9
small-creek sites, so their exact values are soft even though the ordering is
robust. And the reach figure is ground elevation at sampled points along the
channel, not a measure of the water itself.

## 12. Files and commands

```
scripts/calibrate.ts        fit the model, write thermal.json + site-fits.json
scripts/validateGauges.ts   independent validation vs USGS daily values
scripts/validateLive.ts     live end-to-end check vs current gauge readings
scripts/lib/fetchCache.ts   polite cached HTTP, CSV parsing
scripts/lib/streams.ts      site-to-reach matching: polyline distance, names, size class
scripts/analyzeCoverage.ts  data depth and predictability, sliced by stream size
scripts/analyzeElevation.ts altitude vs stream temperature
src/lib/thermal.ts          runtime prediction + verdict (shared with the app)
src/lib/thermal.test.ts     16 tests over the prediction path
```

```bash
npm run calibrate         # re-fit (uses cache; add -- --refresh to re-fetch)
npm run validate:gauges   # the numbers you should trust
npm run validate:live     # today's spot check
```

Re-run `validate:gauges` and update `MEASURED_UNCERTAINTY_F` in `calibrate.ts`
whenever the model changes. Those constants are what the UI would show; leaving
them stale would misrepresent the model's accuracy.
