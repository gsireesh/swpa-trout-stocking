/** A single [latitude, longitude] pair, in the order Leaflet expects. */
export type LatLng = [number, number];

/** One stream reach can be a multi-part polyline, so geometry is an array of paths. */
export type Path = LatLng[];

export type Species = 'brook' | 'brown' | 'rainbow' | 'golden';

export const ALL_SPECIES: Species[] = ['brook', 'brown', 'rainbow', 'golden'];

export const SPECIES_LABEL: Record<Species, string> = {
  brook: 'Brook',
  brown: 'Brown',
  rainbow: 'Rainbow',
  golden: 'Golden Rainbow',
};

/**
 * How precisely PFBC pinned the date down. Some trips are published only as a
 * "Week Of" date, with no committed day — worth showing differently, since you
 * can't plan an afternoon around them.
 */
export type DatePrecision = 'day' | 'week';

/** One scheduled (or completed) stocking trip on a section. */
export interface StockingEvent {
  /**
   * ISO `YYYY-MM-DD`. PFBC publishes `MM/DD/YY`; the scraper normalises it.
   * For `precision: 'week'` this is the start of the published week.
   */
  date: string;
  precision: DatePrecision;
  county: string | null;
  species: Species[];
  meetingPlace: string | null;
  /** Local time as published, e.g. "12:30 PM". */
  time: string | null;
  hatchery: string | null;
  /** PFBC's "Revisions" column, e.g. "Rescheduled From Feb 18 2026". */
  note: string | null;
}

/** A described endpoint of a stream section. Coordinates may be missing upstream. */
export interface SectionLimit {
  description: string | null;
  lat: number | null;
  lon: number | null;
}

/**
 * A regulation designation covering the reach, e.g. "Stocked Trout Water" or
 * "Delayed Harvest Artificial Lures Only". A reach can carry more than one,
 * and they change what you're allowed to do, so all of them are kept.
 */
export interface Regulation {
  name: string;
  link: string | null;
}

/** A stocked reach of water — the unit shown in the list and drawn on the map. */
export interface Section {
  /** `${waterId}-${secNum}`, matching PFBC's own GIS_Key. */
  id: string;
  waterId: number;
  water: string;
  /** Section number; 0 for lakes, which have no upper/lower limits. */
  secNum: number;
  county: string | null;
  upper: SectionLimit;
  lower: SectionLimit;
  lengthMiles: number | null;
  /**
   * Ground elevation along the reach, in feet, from USGS 3DEP.
   *
   * Worth surfacing because altitude is the strongest freely-available predictor
   * of how cold a small stream runs: summer water temperature falls about
   * 7 °F per 1,000 ft, more than twice the atmospheric lapse rate. See
   * `docs/water-temperature-model.md` §11.
   */
  elevationFt: { low: number; high: number; mid: number } | null;
  /** Representative point, used for map centring and as a distance fallback. */
  midpoint: LatLng;
  /** Real stream geometry from the PFBC ArcGIS layer; empty if unavailable. */
  paths: Path[];
  regulations: Regulation[];
  /** PFBC flags this section as carrying special regulations. */
  specialRegs: boolean;
  /** Season totals for the year, from the ArcGIS layer (not per-event). */
  totals: {
    adult: number | null;
    brook: number | null;
    brown: number | null;
    rainbow: number | null;
    golden: number | null;
    brood: number | null;
  };
  events: StockingEvent[];
}

export interface Dataset {
  /** When the scraper ran, ISO 8601. */
  generatedAt: string;
  stockingYear: number;
  /** Whitelist in effect at scrape time; empty means statewide. */
  counties: string[];
  sections: Section[];
}
