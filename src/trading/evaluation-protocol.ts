/**
 * Evaluation protocol for the pre-registered swing variants.
 *
 * - Tradable dates (after the warm-up) are split chronologically: oldest 50% = development,
 *   next 25% = validation, newest 25% = FINAL TEST. Each segment is run separately from the same
 *   initial equity; earlier candles are used only to warm up indicators.
 * - The final test is computed only when confirmFinalTest is true AND the data spans at least
 *   minimumYearsForFinalTest years. Every computed final test is appended, with a timestamp, to
 *   the final-test log, so repeated peeking is visible. Results never feed back into the rules.
 * - Every segment reports trades, win rate, average R, expectancy, profit factor, max drawdown,
 *   longest losing streak, a breakout/pullback split and a bootstrap 95% CI for average R.
 * - A cost-sensitivity run doubles the charges and the slippage on development + validation.
 * - Fewer than 100 trades in total for a variant => "INSUFFICIENT SAMPLE: no conclusion possible".
 */
import fs from "node:fs";
import path from "node:path";
import type { ChargeRates, StrategyConfig } from "./trading-config.js";
import { scaleChargeRates } from "./trading-config.js";
import { candleDate, roundTo } from "./swing-rules.js";
import {
  createMemoizedSignalGenerator,
  runBacktest,
  swingSignalGenerator,
  type BacktestRun,
  type BacktestTrade,
  type SignalGenerator,
  type SymbolSeries,
} from "./backtest-engine.js";
import { summarizeBacktest, tradeStatistics } from "./backtest-report.js";
import { describeDataCoverage } from "./swing-backtest.js";
import { applyIntegrityExclusion, type IntegrityExclusionSummary } from "./integrity-exclusion.js";
import { checkCandleIntegrity, type CandleIntegrityReport } from "../candles/candle-integrity.js";

export const MINIMUM_TOTAL_TRADES_FOR_CONCLUSION = 100;
export const INSUFFICIENT_SAMPLE_MESSAGE = "INSUFFICIENT SAMPLE: no conclusion possible";
export const SEGMENT_FRACTIONS = { development: 0.5, validation: 0.25 } as const;
export const COST_SENSITIVITY_MULTIPLIER = 2;

export type SegmentName = "development" | "validation" | "finalTest";

export interface EvaluationSegment {
  name: SegmentName;
  startDate: string;
  endDate: string;
  dateCount: number;
}

/** Dates on which at least one symbol has minimumHistoryCandles candles, oldest first. */
export function tradableDates(seriesList: SymbolSeries[], strategy: StrategyConfig): string[] {
  const minimumCandles = strategy.universe.minimumHistoryCandles;
  const firstTradable = seriesList
    .filter((series) => series.candles.length >= minimumCandles)
    .map((series) => candleDate(series.candles[minimumCandles - 1]))
    .sort()[0];
  if (firstTradable === undefined) return [];
  return [...new Set(seriesList.flatMap((series) => series.candles.map(candleDate)))].filter((date) => date >= firstTradable).sort();
}

/** 50 / 25 / 25 chronological split of the tradable dates; null when any segment would be empty. */
export function splitEvaluationSegments(seriesList: SymbolSeries[], strategy: StrategyConfig): Record<SegmentName, EvaluationSegment> | null {
  const dates = tradableDates(seriesList, strategy);
  const developmentEnd = Math.floor(dates.length * SEGMENT_FRACTIONS.development);
  const validationEnd = Math.floor(dates.length * (SEGMENT_FRACTIONS.development + SEGMENT_FRACTIONS.validation));
  if (developmentEnd < 1 || validationEnd <= developmentEnd || validationEnd >= dates.length) return null;
  const segment = (name: SegmentName, fromIndex: number, toIndexExclusive: number): EvaluationSegment => ({
    name,
    startDate: dates[fromIndex],
    endDate: dates[toIndexExclusive - 1],
    dateCount: toIndexExclusive - fromIndex,
  });
  return {
    development: segment("development", 0, developmentEnd),
    validation: segment("validation", developmentEnd, validationEnd),
    finalTest: segment("finalTest", validationEnd, dates.length),
  };
}

/** Deterministic PRNG (mulberry32) so the bootstrap is reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Percentile bootstrap 95% CI of the mean; null with fewer than 2 values. */
export function bootstrapMeanConfidenceInterval(values: number[], resampleCount = 10_000, seed = 20_261_122) {
  if (values.length < 2) return null;
  const random = seededRandom(seed);
  const means: number[] = [];
  for (let resampleIndex = 0; resampleIndex < resampleCount; resampleIndex++) {
    let sum = 0;
    for (let drawIndex = 0; drawIndex < values.length; drawIndex++) sum += values[Math.floor(random() * values.length)];
    means.push(sum / values.length);
  }
  means.sort((first, second) => first - second);
  const percentile = (fraction: number) => means[Math.min(means.length - 1, Math.max(0, Math.round(fraction * (means.length - 1))))];
  return { lower: roundTo(percentile(0.025), 3), upper: roundTo(percentile(0.975), 3), resamples: resampleCount, method: "percentile bootstrap of mean R" };
}

function tradeGroupStatistics(trades: BacktestTrade[]) {
  const statistics = tradeStatistics(trades);
  return {
    ...statistics,
    expectancyR: statistics.averageR,
    averageRConfidenceInterval95: bootstrapMeanConfidenceInterval(trades.map((trade) => trade.rMultiple)),
  };
}

/** Everything the protocol reports for one segment run. */
export function segmentReport(run: BacktestRun, tradeListLimit: number) {
  const summary = summarizeBacktest(run);
  return {
    period: summary.period,
    trades: summary.trades,
    winRatePercent: summary.winRatePercent,
    averageR: summary.averageR,
    expectancyR: summary.averageR,
    expectancyPerTrade: summary.expectancyPerTrade,
    profitFactor: summary.profitFactor,
    maximumDrawdownPercent: summary.maximumDrawdownPercent,
    longestLosingStreak: summary.longestLosingStreak,
    averageRConfidenceInterval95: bootstrapMeanConfidenceInterval(run.trades.map((trade) => trade.rMultiple)),
    totalReturnPercent: summary.totalReturnPercent,
    netProfit: summary.netProfit,
    totalCharges: summary.totalCharges,
    bySetupType: {
      breakout: tradeGroupStatistics(run.trades.filter((trade) => trade.setupType === "breakout")),
      pullback: tradeGroupStatistics(run.trades.filter((trade) => trade.setupType === "pullback")),
    },
    exitReasons: summary.exitReasons,
    signalCounters: summary.signalCounters,
    recentTrades: tradeListLimit > 0 ? run.trades.slice(-tradeListLimit) : [],
  };
}
export type SegmentReport = ReturnType<typeof segmentReport>;

export interface FinalTestLogEntry {
  timestamp: string;
  label: string;
  segment: EvaluationSegment;
  results: Record<string, { trades: number; averageR: number | null; averageRConfidenceInterval95: ReturnType<typeof bootstrapMeanConfidenceInterval>; profitFactor: number | null; maximumDrawdownPercent: number }>;
}

export function readFinalTestLog(logPath: string): FinalTestLogEntry[] {
  if (!fs.existsSync(logPath)) return [];
  const parsed: unknown = JSON.parse(fs.readFileSync(logPath, "utf8"));
  return Array.isArray(parsed) ? (parsed as FinalTestLogEntry[]) : [];
}

export function appendFinalTestLog(logPath: string, entry: FinalTestLogEntry): number {
  const entries = readFinalTestLog(logPath);
  entries.push(entry);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, JSON.stringify(entries, null, 2));
  return entries.length;
}

export interface EvaluationOptions {
  initialEquity: number;
  tradeListLimit: number;
  /** Must be true to compute the final-test segment. */
  confirmFinalTest: boolean;
  /** The final test is refused below this much data (years between first and last candle). */
  minimumYearsForFinalTest: number;
  finalTestLogPath: string;
  /** Free text stored with a final-test log entry (e.g. the index). */
  label: string;
  now: () => Date;
  signalGenerator?: SignalGenerator;
  integrityReport?: CandleIntegrityReport;
}

export function evaluationLimitations(coverage: ReturnType<typeof describeDataCoverage>, strategy: StrategyConfig): string[] {
  return [
    "Survivorship bias: the universe is TODAY's index constituents applied to all of history; removed or delisted stocks are missing, which usually flatters results.",
    `Data: stored candles span ${coverage.earliestCandleDate ?? "n/a"} to ${coverage.latestCandleDate ?? "n/a"} (about ${coverage.yearsOfData} years). The first ${strategy.universe.minimumHistoryCandles} candles of each symbol are warm-up only, so the evaluated dates are much shorter than the stored history.`,
    "One market regime can dominate a short history; development and validation cover adjacent months, so they are not independent tests of different regimes.",
    "Fills are modelled on daily bars: stop fills at the stop price (or the open on a gap), flat slippage, and a bar touching both stop and target counts as a stop.",
    "Charges use UNVERIFIED rates; the DP charge on sells is UNKNOWN (0). The cost-sensitivity run doubles charges and slippage to show how fragile the result is.",
    "Bootstrap CIs assume trades are independent; overlapping trades in one market move are correlated, so the true uncertainty is wider.",
    "Both variants were fixed before any result was seen; nothing here may be used to tune them. The final test is for a single, logged confirmation.",
  ];
}

export function runEvaluationProtocol(
  rawSeriesList: SymbolSeries[],
  variants: Record<string, StrategyConfig>,
  rates: ChargeRates,
  options: EvaluationOptions,
) {
  const variantEntries = Object.entries(variants);
  const referenceStrategy = variantEntries[0][1];
  const coverage = describeDataCoverage(rawSeriesList);
  const integrityReport = options.integrityReport ?? checkCandleIntegrity(rawSeriesList);
  const { seriesList, exclusion } = applyIntegrityExclusion(rawSeriesList, referenceStrategy, integrityReport);
  const segments = splitEvaluationSegments(seriesList, referenceStrategy);
  const limitations = evaluationLimitations(coverage, referenceStrategy);
  const base = {
    generatedAt: options.now().toISOString(),
    protocol: {
      segmentFractions: { development: 0.5, validation: 0.25, finalTest: 0.25 },
      minimumTotalTradesForConclusion: MINIMUM_TOTAL_TRADES_FOR_CONCLUSION,
      costSensitivityMultiplier: COST_SENSITIVITY_MULTIPLIER,
      variants: Object.fromEntries(variantEntries.map(([variantName, strategy]) => [variantName, { name: strategy.name, plan: strategy.plan }])),
    },
    dataCoverage: coverage,
    integrity: {
      exclusion,
      adjustment: integrityReport.adjustment,
      flaggedSymbolCount: integrityReport.flaggedSymbolCount,
      issueCounts: integrityReport.issueCounts,
    } satisfies { exclusion: IntegrityExclusionSummary } & Record<string, unknown>,
    limitations,
  };
  if (segments === null) {
    return { ...base, segments: null, variants: null, costSensitivity: null, finalTest: { status: "NOT RUN" as const, reason: "Not enough history for a 50/25/25 split." }, verdicts: [INSUFFICIENT_SAMPLE_MESSAGE] };
  }

  const signalGenerator = createMemoizedSignalGenerator(options.signalGenerator ?? swingSignalGenerator);
  const runSegment = (strategy: StrategyConfig, segment: EvaluationSegment, segmentRates: ChargeRates) =>
    runBacktest(seriesList, strategy, segmentRates, { initialEquity: options.initialEquity, startDate: segment.startDate, endDate: segment.endDate }, signalGenerator);

  const variantResults = Object.fromEntries(
    variantEntries.map(([variantName, strategy]) => {
      const development = segmentReport(runSegment(strategy, segments.development, rates), options.tradeListLimit);
      const validation = segmentReport(runSegment(strategy, segments.validation, rates), options.tradeListLimit);
      const totalTrades = development.trades + validation.trades;
      return [variantName, { strategyName: strategy.name, development, validation, totalTradesDevelopmentAndValidation: totalTrades, sampleVerdict: totalTrades < MINIMUM_TOTAL_TRADES_FOR_CONCLUSION ? INSUFFICIENT_SAMPLE_MESSAGE : "sample size sufficient for a tentative comparison" }];
    }),
  );

  const doubledRates = scaleChargeRates(rates, COST_SENSITIVITY_MULTIPLIER);
  const costSensitivity = Object.fromEntries(
    variantEntries.map(([variantName, strategy]) => {
      const stressed: StrategyConfig = { ...strategy, backtest: { ...strategy.backtest, slippageBps: strategy.backtest.slippageBps * COST_SENSITIVITY_MULTIPLIER } };
      const pick = (report: SegmentReport) => ({ trades: report.trades, winRatePercent: report.winRatePercent, averageR: report.averageR, averageRConfidenceInterval95: report.averageRConfidenceInterval95, profitFactor: report.profitFactor, maximumDrawdownPercent: report.maximumDrawdownPercent, totalReturnPercent: report.totalReturnPercent });
      return [variantName, {
        slippageBps: stressed.backtest.slippageBps,
        chargeMultiplier: COST_SENSITIVITY_MULTIPLIER,
        development: pick(segmentReport(runSegment(stressed, segments.development, doubledRates), 0)),
        validation: pick(segmentReport(runSegment(stressed, segments.validation, doubledRates), 0)),
      }];
    }),
  );

  const previousFinalTestRuns = readFinalTestLog(options.finalTestLogPath).length;
  let finalTest:
    | { status: "NOT RUN"; reason: string; segmentDates: EvaluationSegment; previousFinalTestRuns: number }
    | { status: "REFUSED"; reason: string; segmentDates: EvaluationSegment; previousFinalTestRuns: number }
    | { status: "RUN"; segmentDates: EvaluationSegment; previousFinalTestRuns: number; logEntryNumber: number; warning: string | null; results: Record<string, SegmentReport> };
  if (!options.confirmFinalTest) {
    finalTest = { status: "NOT RUN", reason: "The final test is computed only with an explicit confirmFinalTest flag.", segmentDates: segments.finalTest, previousFinalTestRuns };
  } else if (coverage.yearsOfData < options.minimumYearsForFinalTest) {
    finalTest = { status: "REFUSED", reason: `Only ${coverage.yearsOfData} years of data (< ${options.minimumYearsForFinalTest}); the final test would be spent on too small a sample.`, segmentDates: segments.finalTest, previousFinalTestRuns };
  } else {
    const results = Object.fromEntries(variantEntries.map(([variantName, strategy]) => [variantName, segmentReport(runSegment(strategy, segments.finalTest, rates), options.tradeListLimit)]));
    const logEntryNumber = appendFinalTestLog(options.finalTestLogPath, {
      timestamp: options.now().toISOString(),
      label: options.label,
      segment: segments.finalTest,
      results: Object.fromEntries(Object.entries(results).map(([variantName, report]) => [variantName, { trades: report.trades, averageR: report.averageR, averageRConfidenceInterval95: report.averageRConfidenceInterval95, profitFactor: report.profitFactor, maximumDrawdownPercent: report.maximumDrawdownPercent }])),
    });
    finalTest = {
      status: "RUN",
      segmentDates: segments.finalTest,
      previousFinalTestRuns,
      logEntryNumber,
      warning: previousFinalTestRuns > 0 ? `The final test has been run ${previousFinalTestRuns} time(s) before; it is no longer an unseen test.` : null,
      results,
    };
  }

  const verdicts = Object.entries(variantResults).map(([variantName, result]) => `${variantName}: ${result.totalTradesDevelopmentAndValidation} trades in development + validation -> ${result.sampleVerdict}`);
  return { ...base, segments, variants: variantResults, costSensitivity, finalTest, verdicts };
}
export type EvaluationResult = ReturnType<typeof runEvaluationProtocol>;
