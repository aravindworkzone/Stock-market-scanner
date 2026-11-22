/**
 * Applies candle-integrity findings to the backtest and scanner universe. Pure.
 *
 * Window mode blocks signal day t (candle index i) when a blocking finding lies within
 * - the look-back: candle indices i - minimumHistoryCandles + 1 .. i (indicators would read it), or
 * - the holding period: indices i + 1 .. i + timeStopTradingDays + 1 (entry bar through the time stop).
 * Symbol mode drops every symbol with any blocking finding. "none" changes nothing.
 */
import {
  checkCandleIntegrity,
  checkSymbolIntegrity,
  DEFAULT_CANDLE_INTEGRITY_SETTINGS,
  type CandleIntegrityReport,
  type CandleIntegritySettings,
  type SymbolIntegrityReport,
} from "../candles/candle-integrity.js";
import type { SymbolSeries } from "./backtest-engine.js";
import { candleDate } from "./swing-rules.js";
import type { StrategyConfig } from "./trading-config.js";

export interface IntegrityExclusionSummary {
  mode: StrategyConfig["dataIntegrity"]["exclusionMode"];
  symbolsChecked: number;
  symbolsWithBlockingFindings: number;
  excludedSymbolCount: number;
  excludedSymbols: string[];
  partiallyBlockedSymbolCount: number;
  blockedSignalDays: number;
  totalSignalDays: number;
}

/** Signal dates of one series blocked by its blocking dates (window mode). */
export function blockedSignalDatesForSeries(series: SymbolSeries, blockingDates: string[], strategy: StrategyConfig): Set<string> {
  const blocked = new Set<string>();
  if (blockingDates.length === 0) return blocked;
  const dates = series.candles.map(candleDate);
  const blockingSet = new Set(blockingDates);
  const lookBack = strategy.universe.minimumHistoryCandles;
  const lookAhead = strategy.plan.timeStopTradingDays + 1;
  dates.forEach((date, blockingIndex) => {
    if (!blockingSet.has(date)) return;
    const firstAffected = Math.max(0, blockingIndex - lookAhead);
    const lastAffected = Math.min(dates.length - 1, blockingIndex + lookBack - 1);
    for (let signalIndex = firstAffected; signalIndex <= lastAffected; signalIndex++) blocked.add(dates[signalIndex]);
  });
  return blocked;
}

export function applyIntegrityExclusion(
  seriesList: SymbolSeries[],
  strategy: StrategyConfig,
  integrityReport: CandleIntegrityReport = checkCandleIntegrity(seriesList),
): { seriesList: SymbolSeries[]; exclusion: IntegrityExclusionSummary } {
  const mode = strategy.dataIntegrity.exclusionMode;
  const reportByToken = new Map(integrityReport.symbols.map((report) => [report.symboltoken, report]));
  const blockingOf = (series: SymbolSeries) => reportByToken.get(series.symboltoken)?.blockingDates ?? [];
  const totalSignalDays = seriesList.reduce((sum, series) => sum + series.candles.length, 0);
  const symbolsWithBlockingFindings = seriesList.filter((series) => blockingOf(series).length > 0);
  const baseSummary = { mode, symbolsChecked: seriesList.length, symbolsWithBlockingFindings: symbolsWithBlockingFindings.length, totalSignalDays };

  if (mode === "none") {
    return { seriesList, exclusion: { ...baseSummary, excludedSymbolCount: 0, excludedSymbols: [], partiallyBlockedSymbolCount: 0, blockedSignalDays: 0 } };
  }
  if (mode === "symbol") {
    const excluded = symbolsWithBlockingFindings.map((series) => series.symbol).sort();
    return {
      seriesList: seriesList.filter((series) => blockingOf(series).length === 0),
      exclusion: {
        ...baseSummary,
        excludedSymbolCount: excluded.length,
        excludedSymbols: excluded,
        partiallyBlockedSymbolCount: 0,
        blockedSignalDays: symbolsWithBlockingFindings.reduce((sum, series) => sum + series.candles.length, 0),
      },
    };
  }

  let blockedSignalDays = 0;
  let partiallyBlockedSymbolCount = 0;
  const fullyBlocked: string[] = [];
  const windowedSeries = seriesList.map((series) => {
    const blockedDates = blockedSignalDatesForSeries(series, blockingOf(series), strategy);
    if (blockedDates.size === 0) return series;
    blockedSignalDays += blockedDates.size;
    if (blockedDates.size >= series.candles.length) fullyBlocked.push(series.symbol);
    else partiallyBlockedSymbolCount++;
    return { ...series, blockedSignalDates: blockedDates };
  });
  return {
    seriesList: windowedSeries,
    exclusion: {
      ...baseSummary,
      excludedSymbolCount: fullyBlocked.length,
      excludedSymbols: fullyBlocked.sort(),
      partiallyBlockedSymbolCount,
      blockedSignalDays,
    },
  };
}

/**
 * Scanner check for one symbol whose last candle is the signal day: the reason it must be skipped,
 * or null. Missing days are judged only by a cross-sectional calendar, so they are not checked here.
 */
export function scannerIntegrityFailure(
  series: SymbolSeries,
  strategy: StrategyConfig,
  settings: CandleIntegritySettings = DEFAULT_CANDLE_INTEGRITY_SETTINGS,
): string | null {
  const mode = strategy.dataIntegrity.exclusionMode;
  if (mode === "none" || series.candles.length === 0) return null;
  const report: SymbolIntegrityReport = checkSymbolIntegrity(series, null, settings);
  if (report.blockingDates.length === 0) return null;
  if (mode === "symbol") return `integrity: blocking findings on ${report.blockingDates.slice(0, 5).join(", ")}`;
  const lookBackDates = new Set(series.candles.slice(-strategy.universe.minimumHistoryCandles).map(candleDate));
  const inWindow = report.blockingDates.filter((date) => lookBackDates.has(date));
  return inWindow.length > 0 ? `integrity: blocking findings within the last ${strategy.universe.minimumHistoryCandles} candles on ${inWindow.slice(0, 5).join(", ")}` : null;
}
