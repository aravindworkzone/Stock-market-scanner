/**
 * Pure ETF metrics on stored daily closes. No I/O; every function takes bars oldest-first.
 * A metric that cannot be computed from the data returns null with a reason, never an estimate.
 */
import type { AngelOneCandle } from "../types/angelone.js";
import type { DailyBar, DataCoverage, SuspectedCorporateAction } from "./etf.types.js";

const MILLISECONDS_PER_DAY = 86_400_000;
const DAYS_PER_YEAR = 365.25;

export const PRICE_BASIS_NOTE =
  "Prices are Angel One daily closes as stored: not adjusted for splits or unit consolidations, and price-only (any distributions are excluded).";

export function roundTo(value: number, decimalPlaces: number): number {
  const factor = 10 ** decimalPlaces;
  return Math.round(value * factor) / factor;
}

/** Converts stored candles to bars sorted by date, one per date (the last occurrence wins). */
export function toDailyBars(candles: AngelOneCandle[]): DailyBar[] {
  const barsByDate = new Map<string, DailyBar>();
  for (const candle of candles) {
    const date = String(candle[0]).slice(0, 10);
    barsByDate.set(date, { date, close: Number(candle[4]), volume: Number(candle[5]) });
  }
  return [...barsByDate.values()].sort((left, right) => left.date.localeCompare(right.date));
}

export function calendarDaysBetween(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / MILLISECONDS_PER_DAY);
}

/** Same month and day `years` earlier; 29 Feb maps to 28 Feb in a non-leap year. */
export function subtractCalendarYears(date: string, years: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const targetYear = year - years;
  const lastDayOfMonth = new Date(Date.UTC(targetYear, month, 0)).getUTCDate();
  return `${targetYear}-${String(month).padStart(2, "0")}-${String(Math.min(day, lastDayOfMonth)).padStart(2, "0")}`;
}

/** Index of the last bar dated on or before `date`, or -1. */
export function findLastBarOnOrBefore(bars: DailyBar[], date: string): number {
  let low = 0;
  let high = bars.length - 1;
  let foundIndex = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (bars[middle].date <= date) {
      foundIndex = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return foundIndex;
}

export function describeCoverage(bars: DailyBar[], requestedFromDate: string, requiredNote?: string): DataCoverage {
  if (bars.length === 0) {
    return {
      requestedFromDate,
      firstCandleDate: null,
      lastCandleDate: null,
      candleCount: 0,
      coveredYears: 0,
      note: "No stored candles. Run etf_sync_candles for this ETF first.",
    };
  }
  const firstCandleDate = bars[0].date;
  const lastCandleDate = bars[bars.length - 1].date;
  const shortHistory = firstCandleDate > requestedFromDate;
  return {
    requestedFromDate,
    firstCandleDate,
    lastCandleDate,
    candleCount: bars.length,
    coveredYears: roundTo(calendarDaysBetween(firstCandleDate, lastCandleDate) / DAYS_PER_YEAR, 2),
    note: shortHistory
      ? `Stored history starts ${firstCandleDate}, after the requested ${requestedFromDate}${requiredNote ? `; ${requiredNote}` : ""}.`
      : null,
  };
}

/** Day-over-day close moves of at least `moveThreshold` (0.4 = 40%) in either direction. */
export function detectSuspectedCorporateActions(bars: DailyBar[], moveThreshold: number): SuspectedCorporateAction[] {
  const suspectedActions: SuspectedCorporateAction[] = [];
  for (let barIndex = 1; barIndex < bars.length; barIndex++) {
    const previousBar = bars[barIndex - 1];
    const currentBar = bars[barIndex];
    const change = currentBar.close / previousBar.close - 1;
    if (Math.abs(change) >= moveThreshold) {
      suspectedActions.push({
        date: currentBar.date,
        previousDate: previousBar.date,
        previousClose: previousBar.close,
        close: currentBar.close,
        changePercent: roundTo(change * 100, 2),
      });
    }
  }
  return suspectedActions;
}

export interface TrailingReturn {
  years: number;
  cagrPercent: number | null;
  totalReturnPercent: number | null;
  startDate: string | null;
  startClose: number | null;
  endDate: string | null;
  endClose: number | null;
  /** Why the value is null. */
  reason: string | null;
  /** Suspected unadjusted corporate actions inside the window, which make the value unreliable. */
  warnings: string[];
}

/**
 * Trailing CAGR ending at the last bar. The start is the last bar on or before the same
 * calendar date `years` earlier, and must be within `maxStartGapDays` of it.
 */
export function calculateTrailingCagr(
  bars: DailyBar[],
  years: number,
  options: { maxStartGapDays: number; suspectedActions: SuspectedCorporateAction[] },
): TrailingReturn {
  const emptyResult: TrailingReturn = {
    years, cagrPercent: null, totalReturnPercent: null, startDate: null, startClose: null, endDate: null, endClose: null, reason: null, warnings: [],
  };
  if (bars.length === 0) {
    return { ...emptyResult, reason: "No stored candles." };
  }
  const endBar = bars[bars.length - 1];
  const targetStartDate = subtractCalendarYears(endBar.date, years);
  const startIndex = findLastBarOnOrBefore(bars, targetStartDate);
  if (startIndex === -1) {
    return {
      ...emptyResult,
      endDate: endBar.date,
      endClose: endBar.close,
      reason: `Stored history starts ${bars[0].date}; a ${years}-year return needs a close on or before ${targetStartDate}.`,
    };
  }
  const startBar = bars[startIndex];
  const startGapDays = calendarDaysBetween(startBar.date, targetStartDate);
  if (startGapDays > options.maxStartGapDays) {
    return {
      ...emptyResult,
      endDate: endBar.date,
      endClose: endBar.close,
      reason: `No stored close within ${options.maxStartGapDays} days before ${targetStartDate} (nearest earlier close is ${startBar.date}); gap in stored history.`,
    };
  }
  const elapsedYears = calendarDaysBetween(startBar.date, endBar.date) / DAYS_PER_YEAR;
  const growthFactor = endBar.close / startBar.close;
  const warnings = options.suspectedActions
    .filter((suspectedAction) => suspectedAction.date > startBar.date && suspectedAction.date <= endBar.date)
    .map(
      (suspectedAction) =>
        `Close moved ${suspectedAction.changePercent}% on ${suspectedAction.date}; possible unadjusted split or consolidation, so this return may be wrong.`,
    );
  return {
    years,
    cagrPercent: roundTo((growthFactor ** (1 / elapsedYears) - 1) * 100, 2),
    totalReturnPercent: roundTo((growthFactor - 1) * 100, 2),
    startDate: startBar.date,
    startClose: startBar.close,
    endDate: endBar.date,
    endClose: endBar.close,
    reason: null,
    warnings,
  };
}

/** Sample standard deviation of daily log returns, annualised by sqrt(tradingDaysPerYear). */
export function calculateAnnualizedVolatility(
  bars: DailyBar[],
  options: { tradingDaysPerYear: number; minimumDailyReturns: number },
): { annualizedVolatilityPercent: number | null; dailyReturnCount: number; reason: string | null } {
  const dailyLogReturns: number[] = [];
  for (let barIndex = 1; barIndex < bars.length; barIndex++) {
    dailyLogReturns.push(Math.log(bars[barIndex].close / bars[barIndex - 1].close));
  }
  if (dailyLogReturns.length < options.minimumDailyReturns) {
    return {
      annualizedVolatilityPercent: null,
      dailyReturnCount: dailyLogReturns.length,
      reason: `Needs at least ${options.minimumDailyReturns} daily returns; ${dailyLogReturns.length} available.`,
    };
  }
  const meanReturn = dailyLogReturns.reduce((sum, dailyReturn) => sum + dailyReturn, 0) / dailyLogReturns.length;
  const variance =
    dailyLogReturns.reduce((sum, dailyReturn) => sum + (dailyReturn - meanReturn) ** 2, 0) / (dailyLogReturns.length - 1);
  return {
    annualizedVolatilityPercent: roundTo(Math.sqrt(variance) * Math.sqrt(options.tradingDaysPerYear) * 100, 2),
    dailyReturnCount: dailyLogReturns.length,
    reason: null,
  };
}

export interface MaxDrawdown {
  /** Negative percent, e.g. -23.4; 0 when the closes never fell below a prior peak. */
  maxDrawdownPercent: number | null;
  peakDate: string | null;
  peakClose: number | null;
  troughDate: string | null;
  troughClose: number | null;
  /** First date the close regained the peak, or null if not yet recovered. */
  recoveryDate: string | null;
  reason: string | null;
}

/** Largest peak-to-trough fall in closing prices. */
export function calculateMaxDrawdown(bars: DailyBar[]): MaxDrawdown {
  if (bars.length < 2) {
    return {
      maxDrawdownPercent: null, peakDate: null, peakClose: null, troughDate: null, troughClose: null, recoveryDate: null,
      reason: `Needs at least 2 stored closes; ${bars.length} available.`,
    };
  }
  let runningPeakIndex = 0;
  let worstDrawdown = 0;
  let worstPeakIndex = 0;
  let worstTroughIndex = 0;
  for (let barIndex = 1; barIndex < bars.length; barIndex++) {
    if (bars[barIndex].close > bars[runningPeakIndex].close) {
      runningPeakIndex = barIndex;
    }
    const drawdown = bars[barIndex].close / bars[runningPeakIndex].close - 1;
    if (drawdown < worstDrawdown) {
      worstDrawdown = drawdown;
      worstPeakIndex = runningPeakIndex;
      worstTroughIndex = barIndex;
    }
  }
  if (worstDrawdown === 0) {
    return { maxDrawdownPercent: 0, peakDate: null, peakClose: null, troughDate: null, troughClose: null, recoveryDate: null, reason: null };
  }
  const peakClose = bars[worstPeakIndex].close;
  const recoveryBar = bars.slice(worstTroughIndex + 1).find((bar) => bar.close >= peakClose);
  return {
    maxDrawdownPercent: roundTo(worstDrawdown * 100, 2),
    peakDate: bars[worstPeakIndex].date,
    peakClose,
    troughDate: bars[worstTroughIndex].date,
    troughClose: bars[worstTroughIndex].close,
    recoveryDate: recoveryBar?.date ?? null,
    reason: null,
  };
}

export interface WorstRollingReturn {
  worstReturnPercent: number | null;
  startDate: string | null;
  endDate: string | null;
  /** Number of rolling windows evaluated (one per end date). */
  windowCount: number;
  reason: string | null;
}

/**
 * Worst return over any rolling `years` window: for each end bar, the start is the last bar on
 * or before the same date `years` earlier (within `maxStartGapDays`).
 */
export function calculateWorstRollingReturn(
  bars: DailyBar[],
  years: number,
  options: { maxStartGapDays: number },
): WorstRollingReturn {
  let worstReturn: number | null = null;
  let worstStartDate: string | null = null;
  let worstEndDate: string | null = null;
  let windowCount = 0;
  for (let endIndex = 0; endIndex < bars.length; endIndex++) {
    const targetStartDate = subtractCalendarYears(bars[endIndex].date, years);
    const startIndex = findLastBarOnOrBefore(bars, targetStartDate);
    if (startIndex === -1 || calendarDaysBetween(bars[startIndex].date, targetStartDate) > options.maxStartGapDays) {
      continue;
    }
    windowCount++;
    const windowReturn = bars[endIndex].close / bars[startIndex].close - 1;
    if (worstReturn === null || windowReturn < worstReturn) {
      worstReturn = windowReturn;
      worstStartDate = bars[startIndex].date;
      worstEndDate = bars[endIndex].date;
    }
  }
  if (worstReturn === null) {
    return {
      worstReturnPercent: null, startDate: null, endDate: null, windowCount: 0,
      reason: `Needs more than ${years} year(s) of stored history without gaps; ${bars.length === 0 ? "no candles stored" : `stored history spans ${bars[0].date} to ${bars[bars.length - 1].date}`}.`,
    };
  }
  return { worstReturnPercent: roundTo(worstReturn * 100, 2), startDate: worstStartDate, endDate: worstEndDate, windowCount, reason: null };
}

export interface AverageTradedValue {
  /** Mean of close x volume over the bars used, in rupees. */
  averageDailyTradedValue: number | null;
  tradingDaysUsed: number;
  fromDate: string | null;
  toDate: string | null;
  reason: string | null;
}

/** Average of close x volume over the last `lookbackTradingDays` stored bars (fewer if fewer are stored). */
export function calculateAverageTradedValue(bars: DailyBar[], lookbackTradingDays: number): AverageTradedValue {
  const recentBars = bars.slice(-lookbackTradingDays);
  if (recentBars.length === 0) {
    return { averageDailyTradedValue: null, tradingDaysUsed: 0, fromDate: null, toDate: null, reason: "No stored candles." };
  }
  const totalTradedValue = recentBars.reduce((sum, bar) => sum + bar.close * bar.volume, 0);
  return {
    averageDailyTradedValue: Math.round(totalTradedValue / recentBars.length),
    tradingDaysUsed: recentBars.length,
    fromDate: recentBars[0].date,
    toDate: recentBars[recentBars.length - 1].date,
    reason: null,
  };
}
