import { z } from "zod";
import { ETF_CONFIG } from "./etf.config.js";
import { ETF_CATEGORIES } from "./etf.types.js";

const READ_ONLY_TOOL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  // The ETF list comes from NSE (network); candle metrics read the database.
  openWorldHint: true,
} as const;

const etfSymbolsInput = z
  .array(z.string().trim().min(1).max(30))
  .min(1)
  .max(20)
  .describe("NSE ETF symbols from etf_list, 1 to 20, e.g. [\"NIFTYBEES\", \"GOLDBEES\"]; a -EQ suffix is accepted");

const CATEGORY_LIST = ETF_CATEGORIES.join(", ");

/** ETF tool definitions, referenced by registerEtfTools (src/etf/index.ts). */
export default {
  etf_list: {
    title: "List ETFs",
    description:
      `List NSE-listed ETFs (BeES and every other ETF on NSE's published ETF list) with each one's Angel One symboltoken, tracked index, asset class, category, listing date and ISIN. Optional category filter: ${CATEGORY_LIST}. Categories come from fixed rules on NSE's tracked-index and asset-class columns (src/etf/etf.config.ts); factor and equal-weight ETFs are smart_beta even when they track a mid or small cap index. The list is fetched from NSE and cached for ${ETF_CONFIG.listCacheHours} hours; if NSE is unreachable the last saved copy is used and flagged stale. Results are sorted by symbol and paginated. Use this first to get ETF symbols for etf_sync_candles, etf_returns, etf_risk and etf_liquidity. For stocks use search_instruments or get_index_stocks instead. Read-only; does not place trades.`,
    inputSchema: {
      category: z.enum(ETF_CATEGORIES).optional()
        .describe("Only ETFs in this category, e.g. large_cap or gold; omit for all"),
      offset: z.number().int().min(0).default(0)
        .describe("Number of ETFs to skip (sorted by symbol), default 0"),
      limit: z.number().int().min(1).max(400).default(100)
        .describe("Number of ETFs to return, default 100, max 400"),
    },
    annotations: READ_ONLY_TOOL,
  },

  etf_sync_candles: {
    title: "Sync ETF Daily Candles",
    description:
      `Fetch daily candles for ETFs from Angel One and store them in the database, so etf_returns, etf_risk, etf_liquidity and the stored-candle indicator tools (e.g. calculate_all_indicators) have data. Use when those tools report no or too few candles. Incremental and resumable: an ETF with no stored candles is fetched from historyYears ago, or from its NSE listing date if later; an ETF with stored candles is extended forward from its last stored date; up-to-date ETFs are skipped. With backfill true, ETFs whose stored candles start after that date are also fetched backwards to it (newest range first, so it resumes); an ETF stops early when Angel One has no older candles, listed in backfill.noOlderData. Long ranges are split into several requests and go through the shared Angel One rate limiter, so each call syncs at most maxEtfs ETFs (several minutes for a full batch); call again with the same inputs until remainingCount is 0. Today's candle is stored only after 15:30 IST plus a buffer. With neither symbols nor category, every NSE ETF is selected. Use dryRun to see the plan without calling the broker. Writes only to the daily_candles table; never places trades or reads account data.`,
    inputSchema: {
      symbols: z.array(z.string().trim().min(1).max(30)).min(1).max(100).optional()
        .describe("NSE ETF symbols from etf_list to sync, up to 100; omit to select by category or all ETFs"),
      category: z.enum(ETF_CATEGORIES).optional()
        .describe("Only sync ETFs in this category (combined with symbols if both are given)"),
      historyYears: z.number().int().min(1).max(15).default(ETF_CONFIG.sync.defaultHistoryYears)
        .describe(`Years of history wanted: fetched for ETFs with no stored candles, and the backfill target; default ${ETF_CONFIG.sync.defaultHistoryYears} (covers 5-year CAGR)`),
      maxEtfs: z.number().int().min(1).max(50).default(ETF_CONFIG.sync.defaultMaxEtfsPerCall)
        .describe(`Maximum ETFs fetched in this call, default ${ETF_CONFIG.sync.defaultMaxEtfsPerCall}; call again to continue`),
      dryRun: z.boolean().default(false)
        .describe("true = only report which ETFs need candles and the date ranges; no broker calls, nothing saved"),
      backfill: z.boolean().default(false)
        .describe("true = also fetch older history back to historyYears (or the listing date) for ETFs whose stored candles start later"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },

  etf_returns: {
    title: "ETF Trailing Returns",
    description:
      `Trailing ${ETF_CONFIG.returnYears.join(", ")}-year CAGR for up to 20 ETFs from stored daily closes, each with start and end dates and closes and the total return. A window is null with a reason when stored history is shorter than the window or has a gap; coverage shows the stored date range. Prices are unadjusted Angel One closes (price return; distributions excluded). Day moves of ${ETF_CONFIG.suspectedCorporateActionMove * 100}% or more are listed as suspected unadjusted splits, and windows containing them carry a warning. Get symbols from etf_list; if coverage shows no candles, run etf_sync_candles first. For volatility and drawdown use etf_risk; for traded value use etf_liquidity. Reads the database only; does not call the broker or place trades.`,
    inputSchema: {
      symbols: etfSymbolsInput,
    },
    annotations: READ_ONLY_TOOL,
  },

  etf_risk: {
    title: "ETF Risk",
    description:
      `Risk metrics for up to 20 ETFs from stored daily closes over the last lookbackYears: annualized volatility (sample standard deviation of daily log returns x sqrt(${ETF_CONFIG.tradingDaysPerYear})), maximum drawdown with peak, trough and recovery dates, and the worst rolling 1-year return with its dates. Each metric is null with a reason when there is too little data; coverage shows the stored date range when it is shorter than requested. Prices are unadjusted; suspected unadjusted splits (day moves of ${ETF_CONFIG.suspectedCorporateActionMove * 100}% or more) are listed and would overstate volatility and drawdown. Get symbols from etf_list; run etf_sync_candles first if there are no candles. For CAGR use etf_returns; for traded value use etf_liquidity. Reads the database only; does not call the broker or place trades.`,
    inputSchema: {
      symbols: etfSymbolsInput,
      lookbackYears: z.number().int().min(1).max(10).default(ETF_CONFIG.risk.defaultLookbackYears)
        .describe(`Years of history to measure, default ${ETF_CONFIG.risk.defaultLookbackYears}`),
    },
    annotations: READ_ONLY_TOOL,
  },

  etf_liquidity: {
    title: "ETF Liquidity",
    description:
      `Average daily traded value (close x volume, in rupees) for up to 20 ETFs over the last lookbackTradingDays stored candles, and pass/fail against a minimum (default ${ETF_CONFIG.liquidity.defaultMinimumAverageTradedValue} rupees = 1 crore). Close x volume approximates exchange turnover; it is not the official NSE traded value. passes is null when no candles are stored; when fewer days are stored than requested, the average uses those and says so. Check lastCandleDate: an old date means candles are stale (run etf_sync_candles). Get symbols from etf_list. For returns use etf_returns; for volatility and drawdown use etf_risk. Reads the database only; does not call the broker or place trades.`,
    inputSchema: {
      symbols: etfSymbolsInput,
      lookbackTradingDays: z.number().int().min(5).max(250).default(ETF_CONFIG.liquidity.defaultLookbackTradingDays)
        .describe(`Number of most recent stored trading days to average, default ${ETF_CONFIG.liquidity.defaultLookbackTradingDays}`),
      minimumAverageTradedValue: z.number().positive().default(ETF_CONFIG.liquidity.defaultMinimumAverageTradedValue)
        .describe(`Pass threshold for average daily traded value in rupees, default ${ETF_CONFIG.liquidity.defaultMinimumAverageTradedValue} (1 crore)`),
    },
    annotations: READ_ONLY_TOOL,
  },

  etf_fundamentals: {
    title: "ETF Fundamentals",
    description:
      `Expense ratio (TER, %), average AUM (rupees crore, latest quarterly average), tracking error (annualised %, latest month-end) and index tracked for up to 20 ETFs, from the fundamentals provider (currently AMFI, amfiindia.com). Each value has its as-of date or period, and is null with a reason when the provider has no value; values are never estimated. The index tracked comes from NSE's ETF list; benchmark is the provider's name for it (e.g. "Nifty 50 TRI"). AMFI data is cached for ${ETF_CONFIG.amfi.cacheHours} hours; the first call of a day can take about a minute, and if AMFI is unreachable the last saved copy is used and flagged stale in sources. Get symbols from etf_list. For price-based returns, risk or liquidity use etf_returns, etf_risk or etf_liquidity; to see everything side by side use etf_compare. Read-only; does not call the broker or place trades.`,
    inputSchema: {
      symbols: etfSymbolsInput,
    },
    annotations: READ_ONLY_TOOL,
  },

  etf_compare: {
    title: "Compare ETFs",
    description:
      `Side-by-side comparison of 2 to 5 ETFs in one table (rows are metrics, columns are ETFs): category, index tracked, benchmark, fund house, expense ratio, tracking error, AUM, 1/3/5-year CAGR, annualized volatility, max drawdown and worst rolling 1-year return (over the last ${ETF_CONFIG.comparison.riskLookbackYears} years), average daily traded value and liquidity pass/fail. Each row says whether higher or lower is better; null cells carry their reason in nullReasons. warnings flags suspected unadjusted splits and ETFs whose candles end earlier than a peer's. Prices are unadjusted stored closes (price return). Fundamentals come from the provider (AMFI); if it fails, those rows are null and the price rows still work. Use etf_rank_longterm to rank a whole category with a score instead; use the single-metric tools for more detail. Run etf_sync_candles first for ETFs without candles. Read-only; does not place trades.`,
    inputSchema: {
      symbols: z.array(z.string().trim().min(1).max(30)).min(2).max(5)
        .describe("2 to 5 NSE ETF symbols from etf_list, e.g. [\"NIFTYBEES\", \"JUNIORBEES\"]"),
      lookbackTradingDays: z.number().int().min(5).max(250).default(ETF_CONFIG.liquidity.defaultLookbackTradingDays)
        .describe(`Trading days averaged for traded value, default ${ETF_CONFIG.liquidity.defaultLookbackTradingDays}`),
      minimumAverageTradedValue: z.number().positive().default(ETF_CONFIG.liquidity.defaultMinimumAverageTradedValue)
        .describe(`Liquidity pass threshold in rupees, default ${ETF_CONFIG.liquidity.defaultMinimumAverageTradedValue} (1 crore)`),
    },
    annotations: READ_ONLY_TOOL,
  },

  etf_rank_longterm: {
    title: "Rank ETFs for Long-Term Holding",
    description:
      `Rank ETFs for long-term holding with a transparent score. Peers are a category and/or a symbol list (one is required; rank within one category, since mixing e.g. gold and equity compares unlike assets). Components and default weights (ETF_CONFIG.rank in src/etf/etf.config.ts): expense ratio ${ETF_CONFIG.rank.weights.expenseRatio} (lower better), tracking error ${ETF_CONFIG.rank.weights.trackingError} (lower), ${ETF_CONFIG.rank.cagrYears}-year CAGR ${ETF_CONFIG.rank.weights.cagr} (higher), volatility ${ETF_CONFIG.rank.weights.volatility} (lower), max drawdown ${ETF_CONFIG.rank.weights.maxDrawdown} (smaller fall better), average daily traded value ${ETF_CONFIG.rank.weights.liquidity} (higher), AUM ${ETF_CONFIG.rank.weights.aum} (higher). Each component is a percentile score (0-100) within the peers; the score is the weighted average of the components an ETF has, with missing ones left out and the remaining weights rescaled. ETFs whose available components carry less than ${ETF_CONFIG.rank.minimumWeightCoverage * 100}% of the weight are listed as unranked with what is missing. Every component shows raw value, percentile, weight, effective weight and contribution. Values affected by a suspected unadjusted split are excluded. This is a ranking of past data and costs, not a forecast or advice. Run etf_sync_candles for the peers first. Use etf_compare for a side-by-side view of a few ETFs. Read-only; does not place trades.`,
    inputSchema: {
      category: z.enum(ETF_CATEGORIES).optional()
        .describe("Rank the ETFs in this category, e.g. large_cap; combined with symbols if both are given"),
      symbols: z.array(z.string().trim().min(1).max(30)).min(2).max(100).optional()
        .describe("Rank these NSE ETF symbols (2 to 100) instead of, or within, a category"),
      limit: z.number().int().min(1).max(100).default(20)
        .describe("Number of ranked ETFs to return, default 20"),
      minimumAverageTradedValue: z.number().positive().default(ETF_CONFIG.liquidity.defaultMinimumAverageTradedValue)
        .describe(`Liquidity pass threshold in rupees shown per ETF, default ${ETF_CONFIG.liquidity.defaultMinimumAverageTradedValue} (1 crore); it does not filter`),
    },
    annotations: READ_ONLY_TOOL,
  },
};
