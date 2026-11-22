/**
 * Incremental daily-candle updater.
 *
 * For each symbol it fetches only the dates after the last stored candle_date (or a
 * bootstrap window for new symbols), up to the latest *complete* trading day:
 * today's candle is never requested or stored before 15:30 IST + a buffer.
 *
 * Backfill (opt-in, settings.backfill): for symbols that already have candles but whose
 * earliest stored candle is newer than cutoff - bootstrapCalendarDays, it also fetches the
 * older history, NEWEST chunk first. Each saved chunk moves the earliest stored date back
 * contiguously, so a stopped run resumes from the earliest stored date without gaps. An empty
 * chunk means the symbol's history (listing) has been reached and its backfill stops.
 *
 * Resumable: candles are saved after every request range, and the plan is derived
 * from what is already in the database, so re-running after a crash, a rate-limit
 * stop or a Ctrl+C continues where it left off.
 *
 * All I/O is injected so the logic is tested without the broker or the database.
 * The production fetcher goes through call(), i.e. the shared rate limiter and backoff.
 */
import { AppError, toAppError } from "../core/errors.js";
import type { AngelOneCandle } from "../types/angelone.js";
import { addCalendarDays } from "../util/ist.js";
import { latestCompleteCandleDate } from "./candle-cutoff.js";

export interface UpdaterStock {
  symbol: string;
  symboltoken: string;
  /** Optional: first date to fetch when the symbol has no stored candles (overrides bootstrapCalendarDays). */
  bootstrapFromDate?: string;
}

export interface CandleRequestRange {
  fromdate: string;
  todate: string;
}

export type UpdateDirection = "forward" | "backfill";

export interface CandleUpdatePlan {
  symbol: string;
  symboltoken: string;
  direction: UpdateDirection;
  lastStoredDate: string | null;
  /** Earliest stored candle date (backfill plans only). */
  earliestStoredDate?: string | null;
  fromDate: string;
  toDate: string;
  /** Forward plans: oldest first. Backfill plans: newest first. */
  requestRanges: CandleRequestRange[];
}

export interface DailyCandleUpdateSettings {
  exchange: string;
  dryRun: boolean;
  /** Calendar days of history wanted: fetched for new symbols, and the backfill target for existing ones. */
  bootstrapCalendarDays: number;
  /** Max calendar days per getCandleData request. The official per-interval limit is UNKNOWN. */
  maxCalendarDaysPerRequest: number;
  /** Minutes after 15:30 IST before today's candle counts as complete. */
  marketCloseBufferMinutes: number;
  /** Stop the run after this many consecutive RATE_LIMIT_ERROR symbols (already retried by call()). */
  maxConsecutiveRateLimitFailures: number;
  /** Also fetch older history for symbols whose stored history is shorter than bootstrapCalendarDays. */
  backfill?: boolean;
}

export interface DailyCandleUpdaterDependencies {
  listStocks: () => Promise<UpdaterStock[]>;
  getLatestCandleDates: (exchange: string, symbolTokens: string[]) => Promise<Map<string, string>>;
  /** Earliest stored candle date per token; required only when backfill is on. */
  getEarliestCandleDates?: (exchange: string, symbolTokens: string[]) => Promise<Map<string, string>>;
  fetchDailyCandles: (exchange: string, symbolToken: string, fromdate: string, todate: string) => Promise<AngelOneCandle[]>;
  saveDailyCandles: (exchange: string, symbolToken: string, symbol: string, candles: AngelOneCandle[]) => Promise<number>;
  now: () => Date;
  writeInfo: (message: string) => void;
  writeWarning: (message: string) => void;
}

export interface FailedSymbol {
  symbol: string;
  symboltoken: string;
  reason: string;
}

export interface DailyCandleUpdateSummary {
  exchange: string;
  dryRun: boolean;
  backfill: boolean;
  checkedAt: string;
  cutoffDate: string;
  /** Oldest date wanted: cutoffDate - bootstrapCalendarDays. */
  historyTargetDate: string;
  totalStocks: number;
  upToDateCount: number;
  plannedCount: number;
  backfillPlannedCount: number;
  /** Upper bound of getCandleData requests in the plan (backfill stops early at a listing date). */
  plannedRequestCount: number;
  updatedCount: number;
  backfilledCount: number;
  /** Symbols whose backfill reached an empty chunk (history starts later than the target). */
  backfillHistoryStartReachedCount: number;
  savedCandleCount: number;
  failedStocks: FailedSymbol[];
  stoppedEarly: string | null;
  plans: CandleUpdatePlan[];
}

/** Splits an inclusive date range into consecutive ranges of at most `maxCalendarDays` days, oldest first. */
export function splitIntoRequestRanges(fromDate: string, toDate: string, maxCalendarDays: number): CandleRequestRange[] {
  assertPositiveChunk(maxCalendarDays);
  const requestRanges: CandleRequestRange[] = [];
  let rangeStart = fromDate;
  while (rangeStart <= toDate) {
    const candidateEnd = addCalendarDays(rangeStart, maxCalendarDays - 1);
    const rangeEnd = candidateEnd < toDate ? candidateEnd : toDate;
    requestRanges.push({ fromdate: `${rangeStart} 00:00`, todate: `${rangeEnd} 15:30` });
    rangeStart = addCalendarDays(rangeEnd, 1);
  }
  return requestRanges;
}

/** Same chunking, but walking back from `toDate`: newest range first, only the oldest may be short. */
export function splitIntoRequestRangesNewestFirst(fromDate: string, toDate: string, maxCalendarDays: number): CandleRequestRange[] {
  assertPositiveChunk(maxCalendarDays);
  const requestRanges: CandleRequestRange[] = [];
  let rangeEnd = toDate;
  while (rangeEnd >= fromDate) {
    const candidateStart = addCalendarDays(rangeEnd, -(maxCalendarDays - 1));
    const rangeStart = candidateStart > fromDate ? candidateStart : fromDate;
    requestRanges.push({ fromdate: `${rangeStart} 00:00`, todate: `${rangeEnd} 15:30` });
    rangeEnd = addCalendarDays(rangeStart, -1);
  }
  return requestRanges;
}

function assertPositiveChunk(maxCalendarDays: number): void {
  if (!Number.isSafeInteger(maxCalendarDays) || maxCalendarDays <= 0) {
    throw new AppError("VALIDATION_ERROR", "[VALIDATION_ERROR] maxCalendarDaysPerRequest must be a positive integer.");
  }
}

/** Plan for one symbol, or null when it is already up to date. */
export function planSymbolUpdate(
  stock: UpdaterStock,
  lastStoredDate: string | undefined,
  cutoffDate: string,
  settings: Pick<DailyCandleUpdateSettings, "bootstrapCalendarDays" | "maxCalendarDaysPerRequest">,
): CandleUpdatePlan | null {
  const fromDate =
    lastStoredDate !== undefined
      ? addCalendarDays(lastStoredDate, 1)
      : stock.bootstrapFromDate ?? addCalendarDays(cutoffDate, -settings.bootstrapCalendarDays);
  if (fromDate > cutoffDate) {
    return null;
  }
  return {
    symbol: stock.symbol,
    symboltoken: stock.symboltoken,
    direction: "forward",
    lastStoredDate: lastStoredDate ?? null,
    fromDate,
    toDate: cutoffDate,
    requestRanges: splitIntoRequestRanges(fromDate, cutoffDate, settings.maxCalendarDaysPerRequest),
  };
}

/**
 * Backfill plan for a symbol that already has candles, or null when its earliest stored
 * candle is already at or before the history target (or it has no candles: the forward
 * bootstrap covers that).
 */
export function planSymbolBackfill(
  stock: UpdaterStock,
  earliestStoredDate: string | undefined,
  lastStoredDate: string | undefined,
  cutoffDate: string,
  settings: Pick<DailyCandleUpdateSettings, "bootstrapCalendarDays" | "maxCalendarDaysPerRequest">,
): CandleUpdatePlan | null {
  if (earliestStoredDate === undefined) return null;
  const historyTargetDate = addCalendarDays(cutoffDate, -settings.bootstrapCalendarDays);
  if (earliestStoredDate <= historyTargetDate) return null;
  const toDate = addCalendarDays(earliestStoredDate, -1);
  return {
    symbol: stock.symbol,
    symboltoken: stock.symboltoken,
    direction: "backfill",
    lastStoredDate: lastStoredDate ?? null,
    earliestStoredDate,
    fromDate: historyTargetDate,
    toDate,
    requestRanges: splitIntoRequestRangesNewestFirst(historyTargetDate, toDate, settings.maxCalendarDaysPerRequest),
  };
}

/** Keeps only candles inside [fromDate, toDate] (guards against partial "today" candles and overlap). */
export function candlesWithinDates(candles: AngelOneCandle[], fromDate: string, toDate: string): AngelOneCandle[] {
  return candles.filter((candle) => {
    const candleDate = String(candle[0]).slice(0, 10);
    return candleDate >= fromDate && candleDate <= toDate;
  });
}

/** Rough wall-clock estimate for a plan at the getCandleData rate limit (ignores latency and backoff). */
export function estimateRequestMinutes(requestCount: number, requestsPerSecond: number): number {
  return Math.round((requestCount / requestsPerSecond / 60) * 10) / 10;
}

async function executePlan(
  plan: CandleUpdatePlan,
  dependencies: DailyCandleUpdaterDependencies,
  settings: DailyCandleUpdateSettings,
): Promise<{ savedCount: number; historyStartReached: boolean }> {
  let savedCount = 0;
  for (const requestRange of plan.requestRanges) {
    let fetchedCandles: AngelOneCandle[];
    try {
      fetchedCandles = await dependencies.fetchDailyCandles(settings.exchange, plan.symboltoken, requestRange.fromdate, requestRange.todate);
    } catch (error: unknown) {
      if (plan.direction === "backfill" && toAppError(error).code === "NO_DATA") return { savedCount, historyStartReached: true };
      throw error;
    }
    const rangeFrom = plan.direction === "backfill" ? requestRange.fromdate.slice(0, 10) : plan.fromDate;
    const rangeTo = plan.direction === "backfill" ? requestRange.todate.slice(0, 10) : plan.toDate;
    const completeCandles = candlesWithinDates(fetchedCandles, rangeFrom, rangeTo);
    if (completeCandles.length > 0) {
      savedCount += await dependencies.saveDailyCandles(settings.exchange, plan.symboltoken, plan.symbol, completeCandles);
    } else if (plan.direction === "backfill") {
      return { savedCount, historyStartReached: true };
    }
  }
  return { savedCount, historyStartReached: false };
}

export async function runDailyCandleUpdate(
  dependencies: DailyCandleUpdaterDependencies,
  settings: DailyCandleUpdateSettings,
): Promise<DailyCandleUpdateSummary> {
  const backfill = settings.backfill === true;
  const checkedAt = dependencies.now();
  const cutoffDate = latestCompleteCandleDate(checkedAt, settings.marketCloseBufferMinutes);
  const stocks = await dependencies.listStocks();
  const symbolTokens = stocks.map((stock) => stock.symboltoken);
  const latestCandleDates = await dependencies.getLatestCandleDates(settings.exchange, symbolTokens);
  let earliestCandleDates = new Map<string, string>();
  if (backfill) {
    if (dependencies.getEarliestCandleDates === undefined) {
      throw new AppError("VALIDATION_ERROR", "[VALIDATION_ERROR] Backfill needs getEarliestCandleDates.");
    }
    earliestCandleDates = await dependencies.getEarliestCandleDates(settings.exchange, symbolTokens);
  }

  const plans: CandleUpdatePlan[] = [];
  const backfillPlans: CandleUpdatePlan[] = [];
  for (const stock of stocks) {
    const plan = planSymbolUpdate(stock, latestCandleDates.get(stock.symboltoken), cutoffDate, settings);
    if (plan !== null) plans.push(plan);
    if (backfill) {
      const backfillPlan = planSymbolBackfill(stock, earliestCandleDates.get(stock.symboltoken), latestCandleDates.get(stock.symboltoken), cutoffDate, settings);
      if (backfillPlan !== null) backfillPlans.push(backfillPlan);
    }
  }
  const allPlans = [...plans, ...backfillPlans];

  const summary: DailyCandleUpdateSummary = {
    exchange: settings.exchange,
    dryRun: settings.dryRun,
    backfill,
    checkedAt: checkedAt.toISOString(),
    cutoffDate,
    historyTargetDate: addCalendarDays(cutoffDate, -settings.bootstrapCalendarDays),
    totalStocks: stocks.length,
    upToDateCount: stocks.length - plans.length,
    plannedCount: plans.length,
    backfillPlannedCount: backfillPlans.length,
    plannedRequestCount: allPlans.reduce((sum, plan) => sum + plan.requestRanges.length, 0),
    updatedCount: 0,
    backfilledCount: 0,
    backfillHistoryStartReachedCount: 0,
    savedCandleCount: 0,
    failedStocks: [],
    stoppedEarly: null,
    plans: allPlans,
  };

  dependencies.writeInfo(
    `[candles] ${plans.length}/${stocks.length} symbols need candles up to ${cutoffDate}` +
      (backfill ? `; ${backfillPlans.length} need backfill to ${summary.historyTargetDate}` : "") +
      `; up to ${summary.plannedRequestCount} requests${settings.dryRun ? " (dry run: nothing fetched or saved)" : ""}.`,
  );
  if (settings.dryRun) {
    return summary;
  }

  let consecutiveRateLimitFailures = 0;
  for (const plan of allPlans) {
    try {
      const { savedCount, historyStartReached } = await executePlan(plan, dependencies, settings);
      if (plan.direction === "forward") summary.updatedCount++;
      else summary.backfilledCount++;
      if (historyStartReached) summary.backfillHistoryStartReachedCount++;
      summary.savedCandleCount += savedCount;
      consecutiveRateLimitFailures = 0;
    } catch (error: unknown) {
      const appError = toAppError(error);
      summary.failedStocks.push({ symbol: plan.symbol, symboltoken: plan.symboltoken, reason: appError.message });
      dependencies.writeWarning(`[candles] ${plan.symbol} ${plan.direction} failed: ${appError.message}`);

      consecutiveRateLimitFailures = appError.code === "RATE_LIMIT_ERROR" ? consecutiveRateLimitFailures + 1 : 0;
      if (consecutiveRateLimitFailures >= settings.maxConsecutiveRateLimitFailures) {
        summary.stoppedEarly = `Stopped after ${consecutiveRateLimitFailures} consecutive rate-limited symbols; re-run later to resume.`;
        dependencies.writeWarning(`[candles] ${summary.stoppedEarly}`);
        break;
      }
    }
  }

  dependencies.writeInfo(
    `[candles] Updated ${summary.updatedCount} symbols, backfilled ${summary.backfilledCount}, saved ${summary.savedCandleCount} candles, ${summary.failedStocks.length} failed.`,
  );
  return summary;
}
