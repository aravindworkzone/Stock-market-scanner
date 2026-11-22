import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AngelOneCandle } from "../src/types/angelone.js";
import {
  bootstrapMeanConfidenceInterval,
  INSUFFICIENT_SAMPLE_MESSAGE,
  readFinalTestLog,
  runEvaluationProtocol,
  splitEvaluationSegments,
  type EvaluationOptions,
} from "../src/trading/evaluation-protocol.js";
import { createMemoizedSignalGenerator, type SignalGenerator, type SymbolSeries } from "../src/trading/backtest-engine.js";
import { estimateDeliveryCharges } from "../src/trading/delivery-charges.js";
import {
  DELIVERY_CHARGE_RATES,
  scaleChargeRates,
  SWING_STRATEGY,
  SWING_STRATEGY_VARIANTS,
  type StrategyConfig,
} from "../src/trading/trading-config.js";
import { evaluationFilePath, evaluationHeadlines, findLatestEvaluation, withoutTradeLists } from "../src/trading/evaluation-results.js";
import { candleDate } from "../src/trading/swing-rules.js";
import { syntheticCandle, syntheticDate } from "./helpers/synthetic-candles.js";
import { breakoutCandles } from "./helpers/swing-fixtures.js";

/** Short warm-up so a small synthetic history has many tradable dates. */
const QUICK: StrategyConfig = { ...SWING_STRATEGY, universe: { ...SWING_STRATEGY.universe, minimumHistoryCandles: 5 } };
const QUICK_VARIANTS = {
  baselineVariant: QUICK,
  variantB: { ...QUICK, name: "quick-variantB", plan: SWING_STRATEGY_VARIANTS.variantB.plan },
};

/** Saw-tooth series: 2 up days of +2, 1 day back, so a breakout signal every third day hits target or time. */
function sawtoothSeries(symbol: string, candleCount: number): SymbolSeries {
  const candles: AngelOneCandle[] = [];
  let close = 100;
  for (let dayIndex = 0; dayIndex < candleCount; dayIndex++) {
    const open = close;
    close = dayIndex % 3 === 2 ? close - 1 : close + 2;
    candles.push(syntheticCandle(dayIndex, open, Math.max(open, close) + 0.5, Math.min(open, close) - 0.5, close, 1_000_000));
  }
  return { symbol, symboltoken: symbol, candles };
}

/** Signals every day the symbol is not held; setup type alternates by date parity. */
const everyDaySignal: SignalGenerator = (series, candles) => {
  const last = candles[candles.length - 1];
  return {
    setupType: candles.length % 2 === 0 ? "breakout" : "pullback",
    score: 1,
    planInput: { symbol: series.symbol, symboltoken: series.symboltoken, signalDate: candleDate(last), signalHigh: Number(last[2]), atr: Number(last[4]) * 0.05, lastSwingLow: null, resistanceLevels: [] },
  };
};

let temporaryDirectory = "";
beforeEach(() => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "evaluation-"));
});
afterEach(() => {
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

function options(overrides: Partial<EvaluationOptions> = {}): EvaluationOptions {
  return {
    initialEquity: 1_000_000,
    tradeListLimit: 3,
    confirmFinalTest: false,
    minimumYearsForFinalTest: 4,
    finalTestLogPath: path.join(temporaryDirectory, "backtests", "final-test-log.json"),
    label: "TEST",
    now: () => new Date("2026-11-22T10:00:00Z"),
    signalGenerator: everyDaySignal,
    ...overrides,
  };
}

describe("splitEvaluationSegments", () => {
  it("splits the tradable dates 50 / 25 / 25 chronologically after the warm-up", () => {
    // 281 candles, warm-up 250 -> 32 tradable dates (index 249..280) -> 16 / 8 / 8.
    expect(splitEvaluationSegments([{ symbol: "SYN", symboltoken: "1", candles: breakoutCandles() }], SWING_STRATEGY)).toEqual({
      development: { name: "development", startDate: syntheticDate(249), endDate: syntheticDate(264), dateCount: 16 },
      validation: { name: "validation", startDate: syntheticDate(265), endDate: syntheticDate(272), dateCount: 8 },
      finalTest: { name: "finalTest", startDate: syntheticDate(273), endDate: syntheticDate(280), dateCount: 8 },
    });
  });

  it("returns null when the history is too short to split", () => {
    expect(splitEvaluationSegments([sawtoothSeries("A", 6)], QUICK)).toBeNull();
  });
});

describe("bootstrapMeanConfidenceInterval", () => {
  it("is deterministic, brackets the sample mean and is null below two values", () => {
    const values = [-1, -1, 2, -1, 3, -0.5, 2.5, -1, 1, -1];
    const first = bootstrapMeanConfidenceInterval(values);
    expect(first).toEqual(bootstrapMeanConfidenceInterval(values));
    expect(first?.lower).toBeLessThan(0.2);
    expect(first?.upper).toBeGreaterThan(0.2);
    expect(bootstrapMeanConfidenceInterval([1])).toBeNull();
  });
});

describe("scaleChargeRates", () => {
  it("doubles every charge item exactly (GST follows its base)", () => {
    const normal = estimateDeliveryCharges("BUY", 100, 500, DELIVERY_CHARGE_RATES).totalCharges;
    const doubled = estimateDeliveryCharges("BUY", 100, 500, scaleChargeRates(DELIVERY_CHARGE_RATES, 2)).totalCharges;
    expect(doubled).toBeCloseTo(normal * 2, 3);
    const largeSell = estimateDeliveryCharges("SELL", 1_000, 900, scaleChargeRates(DELIVERY_CHARGE_RATES, 2));
    expect(largeSell.brokerage).toBe(40);
  });
});

describe("runEvaluationProtocol", () => {
  const seriesList = [sawtoothSeries("AAA", 80), sawtoothSeries("BBB", 80)];

  it("reports every metric per segment and variant, never touching the final test without the flag", () => {
    const result = runEvaluationProtocol(seriesList, QUICK_VARIANTS, DELIVERY_CHARGE_RATES, options());
    expect(result.finalTest).toMatchObject({ status: "NOT RUN", previousFinalTestRuns: 0 });
    expect("results" in result.finalTest).toBe(false);
    expect(fs.existsSync(options().finalTestLogPath)).toBe(false);
    const development = result.variants?.variantB.development;
    expect(development).toEqual(
      expect.objectContaining({
        trades: expect.any(Number),
        winRatePercent: expect.anything(),
        averageR: expect.anything(),
        expectancyR: expect.anything(),
        expectancyPerTrade: expect.anything(),
        maximumDrawdownPercent: expect.any(Number),
        longestLosingStreak: expect.any(Number),
        averageRConfidenceInterval95: expect.anything(),
      }),
    );
    expect(development).toHaveProperty("profitFactor"); // null when there is no losing trade
    expect(development?.trades).toBeGreaterThan(0);
    expect((development?.bySetupType.breakout.trades ?? 0) + (development?.bySetupType.pullback.trades ?? 0)).toBe(development?.trades);
    expect(development?.recentTrades.length).toBeLessThanOrEqual(3);
    expect((result.segments?.development.endDate ?? "") < (result.segments?.validation.startDate ?? "")).toBe(true);
  });

  it("prints INSUFFICIENT SAMPLE when a variant has fewer than 100 trades", () => {
    const result = runEvaluationProtocol(seriesList, QUICK_VARIANTS, DELIVERY_CHARGE_RATES, options());
    expect(result.variants?.variantB.sampleVerdict).toBe(INSUFFICIENT_SAMPLE_MESSAGE);
    expect(result.verdicts.join("\n")).toContain(INSUFFICIENT_SAMPLE_MESSAGE);
    expect(evaluationHeadlines(result).join("\n")).toMatch(/final test: NOT RUN/);
  });

  it("runs a cost-sensitivity pass with doubled charges and slippage (on this fixture average R drops; in general trade selection can change)", () => {
    const result = runEvaluationProtocol(seriesList, QUICK_VARIANTS, DELIVERY_CHARGE_RATES, options());
    const normal = result.variants?.variantB.development;
    const stressed = result.costSensitivity?.variantB.development;
    expect(result.costSensitivity?.variantB).toMatchObject({ slippageBps: 20, chargeMultiplier: 2 });
    expect(stressed?.trades).toBeGreaterThan(0);
    expect(stressed?.averageR ?? 0).toBeLessThanOrEqual(normal?.averageR ?? 0);
  });

  it("refuses the final test below the minimum years even with the flag, and logs nothing", () => {
    const result = runEvaluationProtocol(seriesList, QUICK_VARIANTS, DELIVERY_CHARGE_RATES, options({ confirmFinalTest: true }));
    expect(result.finalTest.status).toBe("REFUSED");
    expect(fs.existsSync(options().finalTestLogPath)).toBe(false);
  });

  it("with the flag, computes the final test and appends a timestamped log entry each time (peeking is visible)", () => {
    const confirmed = options({ confirmFinalTest: true, minimumYearsForFinalTest: 0 });
    const first = runEvaluationProtocol(seriesList, QUICK_VARIANTS, DELIVERY_CHARGE_RATES, confirmed);
    expect(first.finalTest).toMatchObject({ status: "RUN", previousFinalTestRuns: 0, logEntryNumber: 1, warning: null });
    const second = runEvaluationProtocol(seriesList, QUICK_VARIANTS, DELIVERY_CHARGE_RATES, confirmed);
    expect(second.finalTest).toMatchObject({ status: "RUN", previousFinalTestRuns: 1, logEntryNumber: 2 });
    expect(second.finalTest.status === "RUN" ? second.finalTest.warning : null).toMatch(/run 1 time/);
    const log = readFinalTestLog(confirmed.finalTestLogPath);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ timestamp: "2026-11-22T10:00:00.000Z", label: "TEST", segment: { name: "finalTest" } });
    expect(Object.keys(log[0].results)).toEqual(["baselineVariant", "variantB"]);
  });

  it("reports integrity exclusions and blocks flagged windows", () => {
    const split = sawtoothSeries("SPLIT", 80);
    split.candles = split.candles.map((candle, candleIndex) => (candleIndex >= 40 ? ([candle[0], candle[1] / 2, candle[2] / 2, candle[3] / 2, candle[4] / 2, candle[5]] as AngelOneCandle) : candle));
    const result = runEvaluationProtocol([split, sawtoothSeries("CLEAN", 80)], QUICK_VARIANTS, DELIVERY_CHARGE_RATES, options());
    expect(result.integrity.exclusion).toMatchObject({ mode: "window", symbolsWithBlockingFindings: 1, partiallyBlockedSymbolCount: 1 });
    expect(result.integrity.exclusion.blockedSignalDays).toBeGreaterThan(0);
  });
});

describe("createMemoizedSignalGenerator", () => {
  it("calls the underlying generator once per symbol, date and signal config", () => {
    let calls = 0;
    const counting: SignalGenerator = (series, candles, strategy) => {
      calls++;
      return everyDaySignal(series, candles, strategy);
    };
    const memoized = createMemoizedSignalGenerator(counting);
    const series = sawtoothSeries("AAA", 10);
    memoized(series, series.candles.slice(0, 6), QUICK);
    memoized(series, series.candles.slice(0, 6), QUICK_VARIANTS.variantB);
    expect(calls).toBe(1);
    memoized(series, series.candles.slice(0, 6), { ...QUICK, breakout: { ...QUICK.breakout, volumeMultiple: 3 } });
    expect(calls).toBe(2);
  });
});

describe("saved evaluation files", () => {
  it("finds the newest file per index and strips trade lists", () => {
    const directory = path.join(temporaryDirectory, "backtests");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(evaluationFilePath("NIFTY 500", "2026-11-01", directory), JSON.stringify({ marker: "old" }));
    fs.writeFileSync(evaluationFilePath("NIFTY 500", "2026-11-22", directory), JSON.stringify({ marker: "new", variants: { a: { recentTrades: [1] } } }));
    fs.writeFileSync(evaluationFilePath("NIFTY 50", "2026-12-01", directory), JSON.stringify({ marker: "other index" }));
    const latest = findLatestEvaluation("NIFTY 500", directory);
    expect(latest?.content.marker).toBe("new");
    expect(withoutTradeLists(latest?.content ?? {})).toEqual({ marker: "new", variants: { a: {} } });
    expect(findLatestEvaluation("NIFTY 500", path.join(temporaryDirectory, "missing"))).toBeNull();
  });
});
