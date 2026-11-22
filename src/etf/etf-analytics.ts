/**
 * Builds the per-ETF reports behind etf_returns, etf_risk and etf_liquidity from stored
 * daily candles. Report builders are pure (bars in, report out); loading is injected.
 */
import { toAppError } from "../core/errors.js";
import { getDailyCandles, toAngelOneCandles } from "../candles/candles.repository.js";
import { addCalendarDays, istDateString } from "../util/ist.js";
import { ETF_CONFIG } from "./etf.config.js";
import type { DailyBar, DataCoverage, EtfListSourceInfo, EtfRecord, SuspectedCorporateAction } from "./etf.types.js";
import {
  PRICE_BASIS_NOTE,
  calculateAnnualizedVolatility,
  calculateAverageTradedValue,
  calculateMaxDrawdown,
  calculateTrailingCagr,
  calculateWorstRollingReturn,
  describeCoverage,
  detectSuspectedCorporateActions,
  subtractCalendarYears,
  toDailyBars,
  type AverageTradedValue,
  type MaxDrawdown,
  type TrailingReturn,
  type WorstRollingReturn,
} from "./etf-metrics.js";
import { loadEtfUniverse, resolveEtfSymbols, type EtfUniverse } from "./etf-universe.js";

export type LoadDailyBars = (symboltoken: string, fromDate: string, toDate: string) => Promise<DailyBar[]>;

/** Reads daily_candles (read-only) for one ETF. */
export const loadStoredDailyBars: LoadDailyBars = async (symboltoken, fromDate, toDate) => {
  const storedCandles = await getDailyCandles(ETF_CONFIG.exchange, symboltoken, fromDate, toDate);
  return toDailyBars(toAngelOneCandles(storedCandles.data as Record<string, unknown>[]));
};

export interface EtfIdentity {
  symbol: string;
  name: string;
  symboltoken: string;
  category: EtfRecord["category"];
  underlyingIndex: string;
}

export function toEtfIdentity(etf: EtfRecord): EtfIdentity {
  return {
    symbol: etf.symbol,
    name: etf.securityName,
    symboltoken: etf.symboltoken,
    category: etf.category,
    underlyingIndex: etf.underlyingIndex,
  };
}

export interface PriceBasis {
  adjusted: false;
  note: string;
  suspectedCorporateActions: SuspectedCorporateAction[];
}

function describePriceBasis(bars: DailyBar[]): PriceBasis {
  return {
    adjusted: false,
    note: PRICE_BASIS_NOTE,
    suspectedCorporateActions: detectSuspectedCorporateActions(bars, ETF_CONFIG.suspectedCorporateActionMove),
  };
}

// ---------- etf_returns ----------

export interface EtfReturnsReport extends EtfIdentity {
  coverage: DataCoverage;
  returns: TrailingReturn[];
  priceBasis: PriceBasis;
}

export function returnsFromDate(today: string): string {
  return subtractCalendarYears(today, Math.max(...ETF_CONFIG.returnYears));
}

export function buildReturnsReport(etf: EtfRecord, bars: DailyBar[], requestedFromDate: string): EtfReturnsReport {
  const priceBasis = describePriceBasis(bars);
  return {
    ...toEtfIdentity(etf),
    coverage: describeCoverage(bars, requestedFromDate, "longer return windows are null"),
    returns: ETF_CONFIG.returnYears.map((years) =>
      calculateTrailingCagr(bars, years, {
        maxStartGapDays: ETF_CONFIG.maxStartCandleGapDays,
        suspectedActions: priceBasis.suspectedCorporateActions,
      }),
    ),
    priceBasis,
  };
}

// ---------- etf_risk ----------

export interface EtfRiskReport extends EtfIdentity {
  lookbackYears: number;
  coverage: DataCoverage;
  annualizedVolatilityPercent: number | null;
  volatilityReason: string | null;
  dailyReturnCount: number;
  maxDrawdown: MaxDrawdown;
  worstRolling1YearReturn: WorstRollingReturn;
  priceBasis: PriceBasis;
}

export function riskFromDate(today: string, lookbackYears: number): string {
  return subtractCalendarYears(today, lookbackYears);
}

export function buildRiskReport(etf: EtfRecord, bars: DailyBar[], requestedFromDate: string, lookbackYears: number): EtfRiskReport {
  const volatility = calculateAnnualizedVolatility(bars, {
    tradingDaysPerYear: ETF_CONFIG.tradingDaysPerYear,
    minimumDailyReturns: ETF_CONFIG.minimumDailyReturnsForVolatility,
  });
  const priceBasis = describePriceBasis(bars);
  return {
    ...toEtfIdentity(etf),
    lookbackYears,
    coverage: describeCoverage(bars, requestedFromDate, "metrics cover the stored period only"),
    annualizedVolatilityPercent: volatility.annualizedVolatilityPercent,
    volatilityReason: volatility.reason,
    dailyReturnCount: volatility.dailyReturnCount,
    maxDrawdown: calculateMaxDrawdown(bars),
    worstRolling1YearReturn: calculateWorstRollingReturn(bars, 1, { maxStartGapDays: ETF_CONFIG.maxStartCandleGapDays }),
    priceBasis: {
      ...priceBasis,
      note:
        priceBasis.suspectedCorporateActions.length > 0
          ? `${PRICE_BASIS_NOTE} Suspected unadjusted moves are listed below; volatility and drawdown include them and are overstated.`
          : PRICE_BASIS_NOTE,
    },
  };
}

// ---------- etf_liquidity ----------

export interface EtfLiquidityReport extends EtfIdentity, AverageTradedValue {
  lookbackTradingDays: number;
  minimumAverageTradedValue: number;
  /** null when the average could not be computed. */
  passes: boolean | null;
  lastCandleDate: string | null;
  note: string | null;
}

/** Calendar window wide enough to contain `lookbackTradingDays` trading days. */
export function liquidityFromDate(today: string, lookbackTradingDays: number): string {
  return addCalendarDays(today, -(lookbackTradingDays * 2 + 30));
}

export function buildLiquidityReport(
  etf: EtfRecord,
  bars: DailyBar[],
  lookbackTradingDays: number,
  minimumAverageTradedValue: number,
): EtfLiquidityReport {
  const tradedValue = calculateAverageTradedValue(bars, lookbackTradingDays);
  const shortWindow = tradedValue.tradingDaysUsed > 0 && tradedValue.tradingDaysUsed < lookbackTradingDays;
  return {
    ...toEtfIdentity(etf),
    ...tradedValue,
    lookbackTradingDays,
    minimumAverageTradedValue,
    passes: tradedValue.averageDailyTradedValue === null ? null : tradedValue.averageDailyTradedValue >= minimumAverageTradedValue,
    lastCandleDate: bars.length > 0 ? bars[bars.length - 1].date : null,
    note: shortWindow
      ? `Only ${tradedValue.tradingDaysUsed} of ${lookbackTradingDays} trading days are stored; the average uses those.`
      : tradedValue.reason !== null
        ? "Run etf_sync_candles for this ETF first."
        : null,
  };
}

// ---------- shared runner ----------

export interface EtfAnalysisDependencies {
  loadUniverse: () => Promise<EtfUniverse>;
  loadBars: LoadDailyBars;
  now: () => Date;
}

export const defaultAnalysisDependencies: EtfAnalysisDependencies = {
  loadUniverse: () => loadEtfUniverse(),
  loadBars: loadStoredDailyBars,
  now: () => new Date(),
};

export interface EtfAnalysisResult<TReport> {
  results: TReport[];
  notFound: string[];
  failed: { symbol: string; reason: string }[];
  etfListSource: EtfListSourceInfo;
}

/**
 * Resolves symbols to ETFs, loads each ETF's stored bars for [fromDate(today), today], and builds its report.
 * One ETF failing (e.g. a database error) is reported in `failed` and does not stop the others.
 */
export async function analyzeEtfs<TReport>(
  symbols: string[],
  dependencies: EtfAnalysisDependencies,
  fromDateForToday: (today: string) => string,
  buildReport: (etf: EtfRecord, bars: DailyBar[], requestedFromDate: string) => TReport,
): Promise<EtfAnalysisResult<TReport>> {
  const universe = await dependencies.loadUniverse();
  const { found, notFound } = resolveEtfSymbols(universe.etfs, symbols);
  const { results, failed } = await analyzeResolvedEtfs(found, dependencies, fromDateForToday, buildReport);
  return { results, notFound, failed, etfListSource: universe.listSource };
}

/** analyzeEtfs for ETFs that are already resolved. */
export async function analyzeResolvedEtfs<TReport>(
  etfs: EtfRecord[],
  dependencies: Pick<EtfAnalysisDependencies, "loadBars" | "now">,
  fromDateForToday: (today: string) => string,
  buildReport: (etf: EtfRecord, bars: DailyBar[], requestedFromDate: string) => TReport,
): Promise<{ results: TReport[]; failed: { symbol: string; reason: string }[] }> {
  const today = istDateString(dependencies.now());
  const requestedFromDate = fromDateForToday(today);
  // Read a little earlier than requested so a window starting on a holiday or weekend still has a start close.
  const loadFromDate = addCalendarDays(requestedFromDate, -ETF_CONFIG.maxStartCandleGapDays);
  const results: TReport[] = [];
  const failed: { symbol: string; reason: string }[] = [];
  for (const etf of etfs) {
    try {
      results.push(buildReport(etf, await dependencies.loadBars(etf.symboltoken, loadFromDate, today), requestedFromDate));
    } catch (error: unknown) {
      failed.push({ symbol: etf.symbol, reason: toAppError(error).message });
    }
  }
  return { results, failed };
}

// ---------- snapshot for etf_compare / etf_rank_longterm ----------

export interface EtfSnapshot {
  returns: EtfReturnsReport;
  risk: EtfRiskReport;
  liquidity: EtfLiquidityReport;
}

export interface EtfSnapshotOptions {
  today: string;
  riskLookbackYears: number;
  lookbackTradingDays: number;
  minimumAverageTradedValue: number;
}

/**
 * Returns, risk and liquidity for one ETF from one load of stored bars (which must start at
 * least at returnsFromDate minus the gap tolerance). Risk uses only the last riskLookbackYears.
 */
export function buildEtfSnapshot(etf: EtfRecord, bars: DailyBar[], options: EtfSnapshotOptions): EtfSnapshot {
  const riskRequestedFromDate = riskFromDate(options.today, options.riskLookbackYears);
  const riskLoadFromDate = addCalendarDays(riskRequestedFromDate, -ETF_CONFIG.maxStartCandleGapDays);
  return {
    returns: buildReturnsReport(etf, bars, returnsFromDate(options.today)),
    risk: buildRiskReport(etf, bars.filter((bar) => bar.date >= riskLoadFromDate), riskRequestedFromDate, options.riskLookbackYears),
    liquidity: buildLiquidityReport(etf, bars, options.lookbackTradingDays, options.minimumAverageTradedValue),
  };
}
