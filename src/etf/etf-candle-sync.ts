/**
 * etf_sync_candles: stores daily candles for ETFs through the shared incremental updater
 * (src/candles/daily-candle-updater.ts), so range splitting, the "complete candle" cutoff,
 * resume-from-last-stored-date and rate-limit stops behave exactly as for stocks.
 *
 * Optional backfill: the shared updater only moves forward, so ETFs whose stored history
 * starts after the wanted start date are extended backwards here, newest range first.
 * Each saved range moves the earliest stored date back, so a stopped backfill resumes.
 *
 * Each call processes at most `maxEtfs` ETFs that need candles; calling again continues
 * with the rest, because the plan is always derived from what is already stored.
 */
import { Neon } from "../database/index.js";
import { AppError, toAppError } from "../core/errors.js";
import { latestCompleteCandleDate } from "../candles/candle-cutoff.js";
import { buildDailyCandleUpdateSettings, createProductionUpdaterDependencies } from "../candles/candles.service.js";
import { normalizeCandleDate, type SqlClient } from "../candles/candles.repository.js";
import {
  candlesWithinDates,
  runDailyCandleUpdate,
  splitIntoRequestRanges,
  type CandleRequestRange,
  type DailyCandleUpdateSettings,
  type DailyCandleUpdaterDependencies,
  type FailedSymbol,
  type UpdaterStock,
} from "../candles/daily-candle-updater.js";
import { addCalendarDays } from "../util/ist.js";
import { ETF_CONFIG } from "./etf.config.js";
import type { EtfRecord } from "./etf.types.js";
import { calendarDaysBetween } from "./etf-metrics.js";

export interface EtfCandleSyncRequest {
  etfs: EtfRecord[];
  historyYears: number;
  maxEtfs: number;
  dryRun: boolean;
  /** Also fetch older history for ETFs whose stored candles start after the wanted start date. */
  backfill?: boolean;
}

export interface EtfCandleSyncBatchItem {
  symbol: string;
  symboltoken: string;
  lastStoredDate: string | null;
  fromDate: string;
  toDate: string;
  requestCount: number;
}

export interface EtfBackfillPlan {
  symbol: string;
  symboltoken: string;
  earliestStoredDate: string;
  fromDate: string;
  toDate: string;
  /** Newest range first. */
  requestRanges: CandleRequestRange[];
}

export interface EtfBackfillBatchItem {
  symbol: string;
  symboltoken: string;
  earliestStoredDate: string;
  fromDate: string;
  toDate: string;
  requestCount: number;
}

export interface EtfBackfillSummary {
  enabled: boolean;
  needingBackfillCount: number;
  batch: EtfBackfillBatchItem[];
  savedCandleCount: number;
  /** ETFs where Angel One returned no candles before `noCandlesBefore`; their history cannot go further back. */
  noOlderData: { symbol: string; symboltoken: string; noCandlesBefore: string }[];
}

export interface EtfCandleSyncSummary {
  dryRun: boolean;
  cutoffDate: string;
  historyYears: number;
  historyStartDate: string;
  selectedEtfCount: number;
  upToDateCount: number;
  /** ETFs needing forward candles, backfill, or both. */
  needingCandlesCount: number;
  /** Forward (new candles) plan for this call's batch. */
  batch: EtfCandleSyncBatchItem[];
  backfill: EtfBackfillSummary;
  /** ETFs in this call's batch whose sync finished. */
  updatedCount: number;
  savedCandleCount: number;
  failed: FailedSymbol[];
  stoppedEarly: string | null;
  /** ETFs still needing candles after this call (failed ones included). */
  remainingCount: number;
  nextStep: string | null;
}

export interface EtfSyncDependencies extends Omit<DailyCandleUpdaterDependencies, "listStocks"> {
  /** Earliest stored candle_date per token (tokens with no rows are absent). Used only for backfill. */
  getEarliestCandleDates: (exchange: string, symbolTokens: string[]) => Promise<Map<string, string>>;
}

/**
 * First date to fetch for an ETF with no stored candles: `historyYears` before the cutoff,
 * or the NSE listing date when the ETF is younger (avoids requests for dates before listing).
 */
export function toUpdaterStock(etf: EtfRecord, historyStartDate: string): UpdaterStock {
  return {
    symbol: etf.tradingSymbol,
    symboltoken: etf.symboltoken,
    bootstrapFromDate: etf.listingDate !== null && etf.listingDate > historyStartDate ? etf.listingDate : historyStartDate,
  };
}

/**
 * Backfill plan from `wantedStartDate` to the day before the earliest stored candle, or null when
 * nothing is stored (the forward sync bootstraps it) or stored history already starts within
 * `toleranceDays` of the wanted start (weekends, holidays).
 */
export function planEtfBackfill(
  stock: UpdaterStock,
  wantedStartDate: string,
  earliestStoredDate: string | undefined,
  maxCalendarDaysPerRequest: number,
  toleranceDays: number,
): EtfBackfillPlan | null {
  if (earliestStoredDate === undefined || calendarDaysBetween(wantedStartDate, earliestStoredDate) <= toleranceDays) {
    return null;
  }
  const toDate = addCalendarDays(earliestStoredDate, -1);
  return {
    symbol: stock.symbol,
    symboltoken: stock.symboltoken,
    earliestStoredDate,
    fromDate: wantedStartDate,
    toDate,
    requestRanges: splitIntoRequestRanges(wantedStartDate, toDate, maxCalendarDaysPerRequest).reverse(),
  };
}

interface BackfillRunResult {
  completedTokens: Set<string>;
  savedCandleCount: number;
  failed: FailedSymbol[];
  noOlderData: EtfBackfillSummary["noOlderData"];
  stoppedEarly: string | null;
}

/** Fetches each plan newest range first; stops an ETF at the first range with no candles. */
async function runBackfill(
  plans: EtfBackfillPlan[],
  dependencies: EtfSyncDependencies,
  settings: DailyCandleUpdateSettings,
): Promise<BackfillRunResult> {
  const result: BackfillRunResult = { completedTokens: new Set(), savedCandleCount: 0, failed: [], noOlderData: [], stoppedEarly: null };
  let consecutiveRateLimitFailures = 0;
  for (const plan of plans) {
    try {
      let earliestDate = plan.earliestStoredDate;
      for (const requestRange of plan.requestRanges) {
        const fetchedCandles = await dependencies.fetchDailyCandles(settings.exchange, plan.symboltoken, requestRange.fromdate, requestRange.todate);
        const rangeCandles = candlesWithinDates(fetchedCandles, requestRange.fromdate.slice(0, 10), plan.toDate);
        if (rangeCandles.length === 0) {
          result.noOlderData.push({ symbol: plan.symbol, symboltoken: plan.symboltoken, noCandlesBefore: earliestDate });
          break;
        }
        result.savedCandleCount += await dependencies.saveDailyCandles(settings.exchange, plan.symboltoken, plan.symbol, rangeCandles);
        earliestDate = rangeCandles.map((candle) => String(candle[0]).slice(0, 10)).sort()[0];
      }
      result.completedTokens.add(plan.symboltoken);
      consecutiveRateLimitFailures = 0;
    } catch (error: unknown) {
      const appError = toAppError(error);
      result.failed.push({ symbol: plan.symbol, symboltoken: plan.symboltoken, reason: `[backfill] ${appError.message}` });
      dependencies.writeWarning(`[etf-backfill] ${plan.symbol} failed: ${appError.message}`);
      consecutiveRateLimitFailures = appError.code === "RATE_LIMIT_ERROR" ? consecutiveRateLimitFailures + 1 : 0;
      if (consecutiveRateLimitFailures >= settings.maxConsecutiveRateLimitFailures) {
        result.stoppedEarly = `Backfill stopped after ${consecutiveRateLimitFailures} consecutive rate-limited ETFs; re-run later to resume.`;
        break;
      }
    }
  }
  return result;
}

export async function syncEtfCandles(
  request: EtfCandleSyncRequest,
  dependencies: EtfSyncDependencies,
  settings: DailyCandleUpdateSettings,
): Promise<EtfCandleSyncSummary> {
  const backfillEnabled = request.backfill === true;
  const cutoffDate = latestCompleteCandleDate(dependencies.now(), settings.marketCloseBufferMinutes);
  const historyStartDate = addCalendarDays(cutoffDate, -Math.ceil(request.historyYears * 365.25));
  const updaterStocks = request.etfs.map((etf) => toUpdaterStock(etf, historyStartDate));

  // Plan (no broker calls): forward candles via the shared updater, then optional backfill.
  const planning = await runDailyCandleUpdate(
    { ...dependencies, listStocks: async () => updaterStocks },
    { ...settings, dryRun: true },
  );
  const forwardPlansByToken = new Map(planning.plans.map((plan) => [plan.symboltoken, plan]));
  const backfillPlansByToken = new Map<string, EtfBackfillPlan>();
  if (backfillEnabled && updaterStocks.length > 0) {
    const earliestDates = await dependencies.getEarliestCandleDates(settings.exchange, updaterStocks.map((stock) => stock.symboltoken));
    for (const stock of updaterStocks) {
      const backfillPlan = planEtfBackfill(
        stock,
        stock.bootstrapFromDate ?? historyStartDate,
        earliestDates.get(stock.symboltoken),
        settings.maxCalendarDaysPerRequest,
        ETF_CONFIG.maxStartCandleGapDays,
      );
      if (backfillPlan !== null) {
        backfillPlansByToken.set(stock.symboltoken, backfillPlan);
      }
    }
  }

  const needingTokens = updaterStocks
    .map((stock) => stock.symboltoken)
    .filter((symbolToken) => forwardPlansByToken.has(symbolToken) || backfillPlansByToken.has(symbolToken));
  const batchTokens = needingTokens.slice(0, request.maxEtfs);
  const batchForwardPlans = batchTokens.flatMap((symbolToken) => forwardPlansByToken.get(symbolToken) ?? []);
  const batchBackfillPlans = batchTokens.flatMap((symbolToken) => backfillPlansByToken.get(symbolToken) ?? []);

  const summary: EtfCandleSyncSummary = {
    dryRun: request.dryRun,
    cutoffDate,
    historyYears: request.historyYears,
    historyStartDate,
    selectedEtfCount: request.etfs.length,
    upToDateCount: request.etfs.length - needingTokens.length,
    needingCandlesCount: needingTokens.length,
    batch: batchForwardPlans.map((plan) => ({
      symbol: plan.symbol,
      symboltoken: plan.symboltoken,
      lastStoredDate: plan.lastStoredDate,
      fromDate: plan.fromDate,
      toDate: plan.toDate,
      requestCount: plan.requestRanges.length,
    })),
    backfill: {
      enabled: backfillEnabled,
      needingBackfillCount: backfillPlansByToken.size,
      batch: batchBackfillPlans.map((plan) => ({
        symbol: plan.symbol,
        symboltoken: plan.symboltoken,
        earliestStoredDate: plan.earliestStoredDate,
        fromDate: plan.fromDate,
        toDate: plan.toDate,
        requestCount: plan.requestRanges.length,
      })),
      savedCandleCount: 0,
      noOlderData: [],
    },
    updatedCount: 0,
    savedCandleCount: 0,
    failed: [],
    stoppedEarly: null,
    remainingCount: needingTokens.length,
    nextStep: null,
  };

  if (!request.dryRun && batchTokens.length > 0) {
    // Forward pass for this batch; record which tokens were actually attempted (a rate-limit stop skips the rest).
    const forwardAttemptedTokens = new Set<string>();
    const forwardTokens = new Set(batchForwardPlans.map((plan) => plan.symboltoken));
    const forwardRun = await runDailyCandleUpdate(
      {
        ...dependencies,
        listStocks: async () => updaterStocks.filter((stock) => forwardTokens.has(stock.symboltoken)),
        fetchDailyCandles: (exchange, symbolToken, fromdate, todate) => {
          forwardAttemptedTokens.add(symbolToken);
          return dependencies.fetchDailyCandles(exchange, symbolToken, fromdate, todate);
        },
      },
      { ...settings, dryRun: false },
    );
    const forwardFailedTokens = new Set(forwardRun.failedStocks.map((failedStock) => failedStock.symboltoken));
    const backfillRun =
      forwardRun.stoppedEarly === null
        ? await runBackfill(batchBackfillPlans, dependencies, settings)
        : { completedTokens: new Set<string>(), savedCandleCount: 0, failed: [], noOlderData: [], stoppedEarly: null };

    const completedTokens = batchTokens.filter(
      (symbolToken) =>
        (!forwardTokens.has(symbolToken) || (forwardAttemptedTokens.has(symbolToken) && !forwardFailedTokens.has(symbolToken))) &&
        (!backfillPlansByToken.has(symbolToken) || backfillRun.completedTokens.has(symbolToken)),
    );
    summary.updatedCount = completedTokens.length;
    summary.backfill.savedCandleCount = backfillRun.savedCandleCount;
    summary.backfill.noOlderData = backfillRun.noOlderData;
    summary.savedCandleCount = forwardRun.savedCandleCount + backfillRun.savedCandleCount;
    summary.failed = [...forwardRun.failedStocks, ...backfillRun.failed];
    summary.stoppedEarly = forwardRun.stoppedEarly ?? backfillRun.stoppedEarly;
    summary.remainingCount = needingTokens.length - completedTokens.length;
  }

  if (summary.remainingCount > 0) {
    summary.nextStep = request.dryRun
      ? "Dry run: nothing was fetched or saved. Call again with dryRun false to sync this batch."
      : "Call etf_sync_candles again with the same inputs to continue with the remaining ETFs.";
  }
  return summary;
}

/** Earliest stored candle_date per token. Read-only. */
export async function getEarliestCandleDates(
  exchange: string,
  symbolTokens: string[],
  sqlClient: SqlClient = Neon as unknown as SqlClient,
): Promise<Map<string, string>> {
  if (symbolTokens.length === 0) {
    return new Map();
  }
  try {
    const earliestRows = await sqlClient`
      SELECT symbol_token, MIN(candle_date) AS first_candle_date
      FROM daily_candles
      WHERE exchange = ${exchange}
        AND symbol_token = ANY(${symbolTokens})
      GROUP BY symbol_token
    `;
    return new Map(earliestRows.map((earliestRow) => [String(earliestRow.symbol_token), normalizeCandleDate(earliestRow.first_candle_date)]));
  } catch (error: unknown) {
    const databaseError = error as { message?: string; code?: string };
    throw new AppError(
      "DATABASE_ERROR",
      `[DATABASE_ERROR] Failed to read earliest candle dates: ${databaseError.message ?? "Unknown error"} | Code: ${databaseError.code ?? "N/A"}`,
    );
  }
}

/** Production wiring: Angel One via the shared rate-limited getHistoricalCandles, Neon daily_candles. */
export function createEtfSyncDependencies(): EtfSyncDependencies {
  // The index name only seeds listStocks, which syncEtfCandles always replaces with the ETF list.
  const { listStocks: _unusedIndexListStocks, ...sharedDependencies } = createProductionUpdaterDependencies("NIFTY 50");
  return { ...sharedDependencies, getEarliestCandleDates: (exchange, symbolTokens) => getEarliestCandleDates(exchange, symbolTokens) };
}

export function createEtfSyncSettings(): DailyCandleUpdateSettings {
  return buildDailyCandleUpdateSettings({ exchange: ETF_CONFIG.exchange });
}
