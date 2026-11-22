/**
 * Data-integrity checks over stored daily candles. Pure: takes candle series, returns findings.
 *
 * Checks per symbol:
 * - possibleCorporateAction: a close-to-close move of at least largeMovePercent. When the price
 *   ratio is near a typical split/bonus ratio (1/2, 1/3, 1/5, 1/10, ...) it is marked
 *   ratioMatch = true, which strongly suggests the candles are NOT adjusted for that event.
 * - duplicateDate: the same candle date stored more than once.
 * - missingTradingDay: a market day (a date on which at least marketDayCoverageFraction of the
 *   symbols whose history spans that date have a candle) with no candle for this symbol, inside
 *   the symbol's own first..last range. Derived from the data itself because the holiday list
 *   only covers 2026.
 * - nonPositivePrice: an open/high/low/close at or below zero (or not a number).
 * - zeroVolumeStreak: at least zeroVolumeStreakDays consecutive candles with zero volume.
 *
 * Blocking findings (blockingIssueTypes) are used by the backtest and scanner to exclude a
 * symbol entirely or only the signal dates whose look-back or holding window touches them.
 */
import type { AngelOneCandle } from "../types/angelone.js";

export type IntegrityIssueType =
  | "possibleCorporateAction"
  | "duplicateDate"
  | "missingTradingDay"
  | "nonPositivePrice"
  | "zeroVolumeStreak";

export const INTEGRITY_ISSUE_TYPES: readonly IntegrityIssueType[] = [
  "possibleCorporateAction",
  "duplicateDate",
  "missingTradingDay",
  "nonPositivePrice",
  "zeroVolumeStreak",
];

export interface CandleIntegritySettings {
  /** Absolute close-to-close move, in percent, that is flagged as a possible corporate action. */
  largeMovePercent: number;
  /** Price ratios (old close / new close, or the inverse) typical of splits and bonus issues. */
  corporateActionRatios: number[];
  /** Relative tolerance for matching a ratio, e.g. 0.03 = within 3% (a -30% crash, ratio 1.43, must not match 1.5). */
  ratioTolerance: number;
  /** Share of covering symbols that must have a candle on a date for it to count as a market day. */
  marketDayCoverageFraction: number;
  /** Fewest covering symbols needed before missing days are judged at all. */
  minimumSymbolsForMarketCalendar: number;
  /** Consecutive zero-volume candles that count as a streak. */
  zeroVolumeStreakDays: number;
  /** Findings that make a symbol or window unusable for signals. */
  blockingIssueTypes: IntegrityIssueType[];
}

export const DEFAULT_CANDLE_INTEGRITY_SETTINGS: CandleIntegritySettings = {
  largeMovePercent: 25,
  corporateActionRatios: [1.5, 2, 3, 4, 5, 10],
  ratioTolerance: 0.03,
  marketDayCoverageFraction: 0.8,
  minimumSymbolsForMarketCalendar: 5,
  zeroVolumeStreakDays: 3,
  // Missing days are reported but do not block: a few gaps (suspensions, late listing data)
  // distort indicators far less than an unadjusted split does.
  blockingIssueTypes: ["possibleCorporateAction", "duplicateDate", "nonPositivePrice", "zeroVolumeStreak"],
};

export interface IntegritySeries {
  symbol: string;
  symboltoken: string;
  candles: AngelOneCandle[];
}

export interface CorporateActionFinding {
  date: string;
  previousDate: string;
  previousClose: number;
  close: number;
  changePercent: number;
  /** max(previousClose / close, close / previousClose). */
  priceRatio: number;
  /** Nearest typical split/bonus ratio when within tolerance, else null. */
  matchedRatio: number | null;
  ratioMatch: boolean;
}

export interface ZeroVolumeStreakFinding {
  startDate: string;
  endDate: string;
  candleCount: number;
}

export interface SymbolIntegrityReport {
  symbol: string;
  symboltoken: string;
  candleCount: number;
  firstDate: string | null;
  lastDate: string | null;
  possibleCorporateActions: CorporateActionFinding[];
  duplicateDates: string[];
  missingTradingDays: string[];
  nonPositivePriceDates: string[];
  zeroVolumeStreaks: ZeroVolumeStreakFinding[];
  /** Dates of blocking findings, sorted (used to build exclusion windows). */
  blockingDates: string[];
  issueTypes: IntegrityIssueType[];
}

export type AdjustmentVerdict = "UNADJUSTED_EVENTS_FOUND" | "NO_EVIDENCE_OF_UNADJUSTED_EVENTS" | "NO_DATA";

export interface CandleIntegrityReport {
  checkedSymbols: number;
  symbolsWithCandles: number;
  flaggedSymbolCount: number;
  blockedSymbolCount: number;
  issueCounts: Record<IntegrityIssueType, { symbols: number; findings: number }>;
  marketCalendar: { marketDayCount: number; judged: boolean };
  adjustment: { verdict: AdjustmentVerdict; ratioMatchedMoves: number; otherLargeMoves: number; explanation: string };
  settings: CandleIntegritySettings;
  symbols: SymbolIntegrityReport[];
}

function candleDateOf(candle: AngelOneCandle): string {
  return String(candle[0]).slice(0, 10);
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Nearest configured ratio within tolerance, or null. */
export function matchCorporateActionRatio(priceRatio: number, settings: CandleIntegritySettings): number | null {
  let bestRatio: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const ratio of settings.corporateActionRatios) {
    const distance = Math.abs(priceRatio / ratio - 1);
    if (distance <= settings.ratioTolerance && distance < bestDistance) {
      bestRatio = ratio;
      bestDistance = distance;
    }
  }
  return bestRatio;
}

/**
 * Market days = dates on which at least marketDayCoverageFraction of the symbols whose
 * first..last range covers the date have a candle. Null when there are too few symbols to judge.
 */
export function deriveMarketDays(seriesList: IntegritySeries[], settings: CandleIntegritySettings): Set<string> | null {
  const ranges = seriesList
    .filter((series) => series.candles.length > 0)
    .map((series) => {
      const dates = series.candles.map(candleDateOf).sort();
      return { firstDate: dates[0], lastDate: dates[dates.length - 1], dates: new Set(dates) };
    });
  if (ranges.length < settings.minimumSymbolsForMarketCalendar) return null;
  const allDates = [...new Set(ranges.flatMap((range) => [...range.dates]))].sort();
  const marketDays = new Set<string>();
  for (const date of allDates) {
    let coveringCount = 0;
    let presentCount = 0;
    for (const range of ranges) {
      if (date < range.firstDate || date > range.lastDate) continue;
      coveringCount++;
      if (range.dates.has(date)) presentCount++;
    }
    if (coveringCount >= settings.minimumSymbolsForMarketCalendar && presentCount / coveringCount >= settings.marketDayCoverageFraction) {
      marketDays.add(date);
    }
  }
  return marketDays;
}

export function checkSymbolIntegrity(
  series: IntegritySeries,
  marketDays: Set<string> | null,
  settings: CandleIntegritySettings = DEFAULT_CANDLE_INTEGRITY_SETTINGS,
): SymbolIntegrityReport {
  const sortedCandles = [...series.candles].sort((first, second) => candleDateOf(first).localeCompare(candleDateOf(second)));
  const dates = sortedCandles.map(candleDateOf);

  const duplicateDates = [...new Set(dates.filter((date, dateIndex) => dateIndex > 0 && dates[dateIndex - 1] === date))];

  const nonPositivePriceDates: string[] = [];
  for (const candle of sortedCandles) {
    const prices = [candle[1], candle[2], candle[3], candle[4]].map(Number);
    if (!prices.every((price) => Number.isFinite(price) && price > 0)) nonPositivePriceDates.push(candleDateOf(candle));
  }

  const possibleCorporateActions: CorporateActionFinding[] = [];
  for (let candleIndex = 1; candleIndex < sortedCandles.length; candleIndex++) {
    const previousClose = Number(sortedCandles[candleIndex - 1][4]);
    const close = Number(sortedCandles[candleIndex][4]);
    if (!(previousClose > 0) || !(close > 0) || dates[candleIndex] === dates[candleIndex - 1]) continue;
    const changePercent = (close / previousClose - 1) * 100;
    if (Math.abs(changePercent) < settings.largeMovePercent) continue;
    const priceRatio = Math.max(previousClose / close, close / previousClose);
    const matchedRatio = matchCorporateActionRatio(priceRatio, settings);
    possibleCorporateActions.push({
      date: dates[candleIndex],
      previousDate: dates[candleIndex - 1],
      previousClose,
      close,
      changePercent: roundTo(changePercent, 2),
      priceRatio: roundTo(priceRatio, 4),
      matchedRatio,
      ratioMatch: matchedRatio !== null,
    });
  }

  const zeroVolumeStreaks: ZeroVolumeStreakFinding[] = [];
  let streakStartIndex = -1;
  for (let candleIndex = 0; candleIndex <= sortedCandles.length; candleIndex++) {
    const isZeroVolume = candleIndex < sortedCandles.length && Number(sortedCandles[candleIndex][5]) === 0;
    if (isZeroVolume && streakStartIndex < 0) streakStartIndex = candleIndex;
    if (!isZeroVolume && streakStartIndex >= 0) {
      const candleCount = candleIndex - streakStartIndex;
      if (candleCount >= settings.zeroVolumeStreakDays) {
        zeroVolumeStreaks.push({ startDate: dates[streakStartIndex], endDate: dates[candleIndex - 1], candleCount });
      }
      streakStartIndex = -1;
    }
  }

  const missingTradingDays: string[] = [];
  if (marketDays !== null && dates.length > 0) {
    const ownDates = new Set(dates);
    const firstDate = dates[0];
    const lastDate = dates[dates.length - 1];
    for (const marketDay of [...marketDays].sort()) {
      if (marketDay > firstDate && marketDay < lastDate && !ownDates.has(marketDay)) missingTradingDays.push(marketDay);
    }
  }

  const blocking = new Set(settings.blockingIssueTypes);
  const blockingDateSet = new Set<string>();
  if (blocking.has("possibleCorporateAction")) possibleCorporateActions.forEach((finding) => blockingDateSet.add(finding.date));
  if (blocking.has("duplicateDate")) duplicateDates.forEach((date) => blockingDateSet.add(date));
  if (blocking.has("nonPositivePrice")) nonPositivePriceDates.forEach((date) => blockingDateSet.add(date));
  if (blocking.has("missingTradingDay")) missingTradingDays.forEach((date) => blockingDateSet.add(date));
  if (blocking.has("zeroVolumeStreak")) {
    for (const streak of zeroVolumeStreaks) {
      dates.filter((date) => date >= streak.startDate && date <= streak.endDate).forEach((date) => blockingDateSet.add(date));
    }
  }

  const issueTypes = INTEGRITY_ISSUE_TYPES.filter((issueType) => {
    switch (issueType) {
      case "possibleCorporateAction":
        return possibleCorporateActions.length > 0;
      case "duplicateDate":
        return duplicateDates.length > 0;
      case "missingTradingDay":
        return missingTradingDays.length > 0;
      case "nonPositivePrice":
        return nonPositivePriceDates.length > 0;
      case "zeroVolumeStreak":
        return zeroVolumeStreaks.length > 0;
    }
  });

  return {
    symbol: series.symbol,
    symboltoken: series.symboltoken,
    candleCount: sortedCandles.length,
    firstDate: dates[0] ?? null,
    lastDate: dates[dates.length - 1] ?? null,
    possibleCorporateActions,
    duplicateDates,
    missingTradingDays,
    nonPositivePriceDates,
    zeroVolumeStreaks,
    blockingDates: [...blockingDateSet].sort(),
    issueTypes,
  };
}

function findingCount(report: SymbolIntegrityReport, issueType: IntegrityIssueType): number {
  switch (issueType) {
    case "possibleCorporateAction":
      return report.possibleCorporateActions.length;
    case "duplicateDate":
      return report.duplicateDates.length;
    case "missingTradingDay":
      return report.missingTradingDays.length;
    case "nonPositivePrice":
      return report.nonPositivePriceDates.length;
    case "zeroVolumeStreak":
      return report.zeroVolumeStreaks.length;
  }
}

export function checkCandleIntegrity(
  seriesList: IntegritySeries[],
  settings: CandleIntegritySettings = DEFAULT_CANDLE_INTEGRITY_SETTINGS,
): CandleIntegrityReport {
  const marketDays = deriveMarketDays(seriesList, settings);
  const symbols = seriesList.map((series) => checkSymbolIntegrity(series, marketDays, settings));
  const issueCounts = Object.fromEntries(
    INTEGRITY_ISSUE_TYPES.map((issueType) => [
      issueType,
      {
        symbols: symbols.filter((report) => findingCount(report, issueType) > 0).length,
        findings: symbols.reduce((sum, report) => sum + findingCount(report, issueType), 0),
      },
    ]),
  ) as CandleIntegrityReport["issueCounts"];

  const allMoves = symbols.flatMap((report) => report.possibleCorporateActions);
  const ratioMatchedMoves = allMoves.filter((move) => move.ratioMatch).length;
  const otherLargeMoves = allMoves.length - ratioMatchedMoves;
  const symbolsWithCandles = symbols.filter((report) => report.candleCount > 0).length;
  let adjustment: CandleIntegrityReport["adjustment"];
  if (symbolsWithCandles === 0) {
    adjustment = { verdict: "NO_DATA", ratioMatchedMoves, otherLargeMoves, explanation: "No candles to check." };
  } else if (ratioMatchedMoves > 0) {
    adjustment = {
      verdict: "UNADJUSTED_EVENTS_FOUND",
      ratioMatchedMoves,
      otherLargeMoves,
      explanation: `${ratioMatchedMoves} one-day moves match a split/bonus ratio, so at least those symbols are stored UNADJUSTED. Confirm a few against the NSE corporate-action list; a ratio match can also be a genuine crash or rally.`,
    };
  } else {
    adjustment = {
      verdict: "NO_EVIDENCE_OF_UNADJUSTED_EVENTS",
      ratioMatchedMoves,
      otherLargeMoves,
      explanation: "No one-day move matches a split/bonus ratio. Either no such event happened in the stored window or the candles are adjusted; this check cannot tell which.",
    };
  }

  return {
    checkedSymbols: seriesList.length,
    symbolsWithCandles,
    flaggedSymbolCount: symbols.filter((report) => report.issueTypes.length > 0).length,
    blockedSymbolCount: symbols.filter((report) => report.blockingDates.length > 0).length,
    issueCounts,
    marketCalendar: { marketDayCount: marketDays?.size ?? 0, judged: marketDays !== null },
    adjustment,
    settings,
    symbols,
  };
}

/** Compact view: totals plus every flagged symbol with its dates (long missing-day lists truncated). */
export function summarizeIntegrityReport(report: CandleIntegrityReport, flaggedSymbolLimit: number, missingDayListLimit = 20) {
  const flagged = report.symbols.filter((symbolReport) => symbolReport.issueTypes.length > 0);
  const ordered = [...flagged].sort(
    (first, second) =>
      second.blockingDates.length - first.blockingDates.length ||
      second.missingTradingDays.length - first.missingTradingDays.length ||
      first.symbol.localeCompare(second.symbol),
  );
  return {
    checkedSymbols: report.checkedSymbols,
    symbolsWithCandles: report.symbolsWithCandles,
    flaggedSymbolCount: report.flaggedSymbolCount,
    blockedSymbolCount: report.blockedSymbolCount,
    issueCounts: report.issueCounts,
    marketCalendar: report.marketCalendar,
    adjustment: report.adjustment,
    settings: report.settings,
    flaggedSymbolsShown: Math.min(ordered.length, flaggedSymbolLimit),
    flaggedSymbols: ordered.slice(0, flaggedSymbolLimit).map((symbolReport) => ({
      symbol: symbolReport.symbol,
      symboltoken: symbolReport.symboltoken,
      candleCount: symbolReport.candleCount,
      firstDate: symbolReport.firstDate,
      lastDate: symbolReport.lastDate,
      issueTypes: symbolReport.issueTypes,
      possibleCorporateActions: symbolReport.possibleCorporateActions,
      duplicateDates: symbolReport.duplicateDates,
      nonPositivePriceDates: symbolReport.nonPositivePriceDates,
      zeroVolumeStreaks: symbolReport.zeroVolumeStreaks,
      missingTradingDayCount: symbolReport.missingTradingDays.length,
      missingTradingDays: symbolReport.missingTradingDays.slice(0, missingDayListLimit),
      blockingDates: symbolReport.blockingDates,
    })),
  };
}
