import type { EtfCategory } from "./etf.types.js";

/** ETF module settings. Changing a value here changes tool defaults; tools that expose an input can override it per call. */
export const ETF_CONFIG = {
  exchange: "NSE",

  /** NSE's published list of every listed ETF (symbol, tracked index, asset class, listing date, ISIN). */
  listCsvUrl: "https://nsearchives.nseindia.com/content/equities/eq_etfseclist.csv",
  /** Cache key; the disk copy is <DATA_DIR>/etf/nse-etf-list.json. */
  listCacheName: "NSE ETF LIST",
  listCacheDirectoryName: "etf",
  /** Hours a fetched ETF list is reused before re-fetching. On failure the last good copy is used and flagged stale. */
  listCacheHours: 24,
  listFetchTimeoutMilliseconds: 15_000,

  /** Trading days per year used to annualise daily volatility. */
  tradingDaysPerYear: 252,
  /** Trailing CAGR windows reported by etf_returns, in years. */
  returnYears: [1, 3, 5],
  /** A CAGR start candle may be at most this many calendar days before the target date (holidays, suspensions). */
  maxStartCandleGapDays: 10,
  /** A day-over-day close change at or beyond this fraction (0.4 = 40%) is flagged as a possible unadjusted split. */
  suspectedCorporateActionMove: 0.4,
  /** Minimum daily returns needed to report volatility. */
  minimumDailyReturnsForVolatility: 20,

  risk: {
    defaultLookbackYears: 3,
  },

  liquidity: {
    /** Trading days averaged by etf_liquidity by default (about 3 months). */
    defaultLookbackTradingDays: 60,
    /** Pass threshold for average daily traded value, in rupees (1 crore). */
    defaultMinimumAverageTradedValue: 10_000_000,
  },

  sync: {
    /** Years of history fetched for an ETF with no stored candles: 5-year CAGR plus a buffer. */
    defaultHistoryYears: 6,
    /** ETFs synced per call; getCandleData is rate limited, so a full run takes several calls. */
    defaultMaxEtfsPerCall: 20,
  },

  /** AMFI fundamentals provider (src/etf/etf-fundamentals.amfi.ts). */
  amfi: {
    baseUrl: "https://www.amfiindia.com",
    navAllUrl: "https://portal.amfiindia.com/spages/NAVAll.txt",
    /** AMFI TER sub-category ids holding ETFs: 104-110 (Exchange Traded Funds) and the legacy 51 (Gold ETF), 52 (Other ETFs). */
    terCategoryIds: [104, 105, 106, 107, 108, 109, 110, 51, 52],
    /** Month-ends tried, newest first, when looking for published tracking error. */
    trackingErrorMonthsToTry: 3,
    /** Hours each AMFI dataset is reused; on failure the last saved copy is used and flagged stale. */
    cacheHours: 24,
    cacheDirectoryName: "etf/amfi",
    // The all-fund AUM response is about 2 MB and can be slow.
    fetchTimeoutMilliseconds: 120_000,
    /** AMFI answers bursts with HTTP 429; all AMFI requests share this pace (not an official limit). */
    rateLimit: { requestsPerSecond: 1, burst: 2 },
    /** Retries after HTTP 429 (Retry-After is honoured when sent). */
    backoff: { maxRetries: 3, initialDelayMilliseconds: 5_000, multiplier: 2, maxDelayMilliseconds: 60_000 },
    /** NAVAll fund-house name -> name in AMFI's fund-house list, where the two differ. */
    fundHouseAliases: { "Zerodha CASE Mutual Fund": "Zerodha Mutual Fund" } as Record<string, string>,
  },

  /** Shared by etf_compare and etf_rank_longterm. */
  comparison: {
    riskLookbackYears: 3,
  },

  /**
   * etf_rank_longterm score. Each component is a percentile rank (0-100) within the ranked peers;
   * the score is the weighted average over the components that have data. Weights must sum to 1.
   */
  rank: {
    /** CAGR window used as the return component. */
    cagrYears: 3,
    /** An ETF is ranked only if components with data carry at least this share of the total weight. */
    minimumWeightCoverage: 0.7,
    weights: {
      expenseRatio: 0.2,
      trackingError: 0.15,
      cagr: 0.2,
      volatility: 0.1,
      maxDrawdown: 0.1,
      liquidity: 0.15,
      aum: 0.1,
    },
  },
} as const;

export interface EtfCategoryRule {
  category: EtfCategory;
  /** Tested against the NSE "ETF Underlying" column (asset class). */
  assetClass: RegExp;
  /** Tested against the tracked index ("Underlying Key", falling back to "Underlying Asset"). Omitted = any. */
  underlyingIndex?: RegExp;
}

const EQUITY = /^equity$/i;

/**
 * Ordered category rules: the first matching rule wins; no match gives "other".
 * Factor and equal-weight indices go to smart_beta before size buckets, so
 * "Nifty Midcap 150 Momentum 50" is smart_beta, not mid_cap.
 */
export const ETF_CATEGORY_RULES: EtfCategoryRule[] = [
  { category: "international", assetClass: /^global indices$/i },
  { category: "gold", assetClass: /^commodity$/i, underlyingIndex: /gold/i },
  { category: "silver", assetClass: /^commodity$/i, underlyingIndex: /silver/i },
  { category: "liquid", assetClass: /^debt$/i, underlyingIndex: /overnight|liquid|1d rate/i },
  { category: "debt", assetClass: /^debt$/i },
  { category: "hybrid", assetClass: /^hybrid$/i },
  {
    category: "smart_beta",
    assetClass: EQUITY,
    underlyingIndex: /momentum|quality|value|low[- ]?volatility|alpha|equal weight|dividend|esg|shariah/i,
  },
  { category: "small_cap", assetClass: EQUITY, underlyingIndex: /^(nifty smallcap ?\d+|bse smallcap( \d+)?)$/i },
  { category: "mid_cap", assetClass: EQUITY, underlyingIndex: /^(nifty midcap ?\d+|bse midcap( \d+| select)?)$/i },
  {
    category: "large_cap",
    assetClass: EQUITY,
    underlyingIndex: /^(nifty 50|nifty next 50|nifty 100|bse sensex|bse sensex next (30|50))$/i,
  },
  {
    category: "broad_market",
    assetClass: EQUITY,
    underlyingIndex:
      /^(nifty (200|500|next 100|total market|largemidcap 250|500 multicap 50:25:25)|bse (200|500|total market)|ftse india equity|msci india)$/i,
  },
  {
    category: "sector_thematic",
    assetClass: EQUITY,
    underlyingIndex:
      /bank|\bit\b|pharma|health|hospital|auto|fmcg|psu|\bpse\b|cpse|bharat 22|infra|consumption|defence|metal|energy|oil|realty|financial|capital market|insurance|manufacturing|tourism|railway|internet|chemical|cement|services|power|commodit|mnc|ipo|logistics|sector/i,
  },
];
