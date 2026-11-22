/**
 * backtest_swing: chronological 70/30 split, each segment run separately from the same
 * initial equity (no parameter optimisation), plus data coverage and limitations.
 */
import type { ChargeRates, StrategyConfig } from "./trading-config.js";
import { candleDate } from "./swing-rules.js";
import { runBacktest, splitInSampleOutOfSample, type SignalGenerator, type SymbolSeries, swingSignalGenerator } from "./backtest-engine.js";
import { summarizeBacktest } from "./backtest-report.js";

export function describeDataCoverage(seriesList: SymbolSeries[]) {
  const withCandles = seriesList.filter((series) => series.candles.length > 0);
  const firstDates = withCandles.map((series) => candleDate(series.candles[0])).sort();
  const lastDates = withCandles.map((series) => candleDate(series.candles[series.candles.length - 1])).sort();
  const earliestDate = firstDates[0] ?? null;
  const latestDate = lastDates[lastDates.length - 1] ?? null;
  const candleCounts = withCandles.map((series) => series.candles.length).sort((first, second) => first - second);
  return {
    symbolsWithCandles: withCandles.length,
    symbolsWithoutCandles: seriesList.length - withCandles.length,
    earliestCandleDate: earliestDate,
    latestCandleDate: latestDate,
    yearsOfData:
      earliestDate && latestDate
        ? Math.round(((Date.parse(latestDate) - Date.parse(earliestDate)) / (365.25 * 86_400_000)) * 100) / 100
        : 0,
    medianCandlesPerSymbol: candleCounts.length > 0 ? candleCounts[Math.floor(candleCounts.length / 2)] : 0,
  };
}

export function backtestLimitations(coverage: ReturnType<typeof describeDataCoverage>, strategy: StrategyConfig): string[] {
  return [
    "Survivorship bias: the universe is TODAY's index constituents applied to all of history; stocks that were removed or delisted are missing, which usually flatters results.",
    `Data: the stored candles span ${coverage.earliestCandleDate ?? "n/a"} to ${coverage.latestCandleDate ?? "n/a"} (about ${coverage.yearsOfData} years). The first ${strategy.universe.minimumHistoryCandles} candles of each symbol are warm-up only, so the tested period is much shorter, and the in-sample and out-of-sample windows each cover only a few months.`,
    "Past results do not predict future results. Small samples (few trades) give very wide uncertainty; a single regime (e.g. one trending market) can dominate.",
    "Fills are modelled on daily bars only: the stop is assumed to fill exactly at the stop price (or the open on a gap), slippage is a flat assumption, and a bar touching both stop and target counts as a stop.",
    "Charges use UNVERIFIED rates; the DP charge on sells is UNKNOWN and set to 0. Corporate actions (splits, bonuses, dividends) are not adjusted unless the stored candles already are; that is UNKNOWN.",
    "All thresholds are untested default hypotheses; nothing was optimised, and none should be tuned on the out-of-sample segment.",
  ];
}

export function runSwingBacktest(
  seriesList: SymbolSeries[],
  strategy: StrategyConfig,
  rates: ChargeRates,
  initialEquity: number,
  tradeListLimit: number,
  signalGenerator: SignalGenerator = swingSignalGenerator,
) {
  const coverage = describeDataCoverage(seriesList);
  const limitations = backtestLimitations(coverage, strategy);
  const split = splitInSampleOutOfSample(seriesList, strategy);
  if (split === null) {
    return { strategy: strategy.name, dataCoverage: coverage, split: null, inSample: null, outOfSample: null, limitations, message: "Not enough history to run the backtest." };
  }
  const segmentResult = (segment: { startDate: string; endDate: string }) => {
    const run = runBacktest(seriesList, strategy, rates, { initialEquity, ...segment }, signalGenerator);
    return { summary: summarizeBacktest(run), trades: run.trades.slice(-tradeListLimit) };
  };
  return {
    strategy: strategy.name,
    settings: { initialEquity, slippageBps: strategy.backtest.slippageBps, maximumOpenPositions: strategy.backtest.maximumOpenPositions, riskPercent: strategy.plan.riskPercent, inSampleFraction: strategy.backtest.inSampleFraction },
    dataCoverage: coverage,
    split,
    inSample: segmentResult(split.inSample),
    outOfSample: segmentResult(split.outOfSample),
    limitations,
  };
}
