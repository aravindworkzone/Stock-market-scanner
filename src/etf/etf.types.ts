/** ETF categories used by etf_list filters. Assigned by the ordered rules in etf.config.ts. */
export const ETF_CATEGORIES = [
  "large_cap",
  "mid_cap",
  "small_cap",
  "broad_market",
  "smart_beta",
  "sector_thematic",
  "gold",
  "silver",
  "debt",
  "liquid",
  "international",
  "hybrid",
  "other",
] as const;

export type EtfCategory = (typeof ETF_CATEGORIES)[number];

/** One row of NSE's published ETF list (eq_etfseclist.csv). */
export interface NseEtfListing {
  /** NSE symbol without series, e.g. NIFTYBEES. */
  symbol: string;
  securityName: string;
  /** "Underlying Asset" column, free text, e.g. "Nifty 50" or "Gold". */
  underlyingAsset: string;
  /** "Underlying Key" column: the index or asset tracked, e.g. "Nifty Midcap 150". */
  underlyingIndex: string;
  /** "ETF Underlying" column: EQUITY, DEBT, COMMODITY, GLOBAL INDICES or Hybrid. */
  assetClass: string;
  /** YYYY-MM-DD, or null when NSE's date could not be parsed. */
  listingDate: string | null;
  isin: string;
}

/** An NSE ETF matched to its Angel One instrument. */
export interface EtfRecord extends NseEtfListing {
  /** Angel One trading symbol, e.g. NIFTYBEES-EQ. */
  tradingSymbol: string;
  symboltoken: string;
  category: EtfCategory;
}

export interface EtfListSourceInfo {
  source: "network" | "memory-cache" | "disk-cache";
  fetchedAt: string;
  stale: boolean;
  staleReason?: string;
}

/** One stored daily candle reduced to what the ETF metrics use. */
export interface DailyBar {
  date: string;
  close: number;
  volume: number;
}

export interface DataCoverage {
  requestedFromDate: string;
  firstCandleDate: string | null;
  lastCandleDate: string | null;
  candleCount: number;
  /** Calendar years between the first and last stored candle. */
  coveredYears: number;
  note: string | null;
}

/** A day-over-day close move large enough to suggest an unadjusted split or unit consolidation. */
export interface SuspectedCorporateAction {
  date: string;
  previousDate: string;
  previousClose: number;
  close: number;
  changePercent: number;
}
