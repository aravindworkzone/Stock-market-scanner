import { describe, expect, it } from "vitest";
import type { AngelOneCandle } from "../src/types/angelone.js";
import { DELIVERY_CHARGE_RATES, SWING_STRATEGY, type StrategyConfig } from "../src/trading/trading-config.js";
import {
  runBacktest,
  splitInSampleOutOfSample,
  swingSignalGenerator,
  type BacktestRun,
  type BacktestTrade,
  type SignalGenerator,
  type SymbolSeries,
} from "../src/trading/backtest-engine.js";
import {
  compoundAnnualGrowthPercent,
  longestLosingStreak,
  maximumDrawdownPercent,
  summarizeBacktest,
} from "../src/trading/backtest-report.js";
import { runSwingBacktest } from "../src/trading/swing-backtest.js";
import { candleDate } from "../src/trading/swing-rules.js";
import { syntheticCandle, syntheticDate, extendCandles } from "./helpers/synthetic-candles.js";
import { breakoutCandles } from "./helpers/swing-fixtures.js";

const NO_SLIPPAGE: StrategyConfig = { ...SWING_STRATEGY, backtest: { ...SWING_STRATEGY.backtest, slippageBps: 0 } };

/** Day 0 is the signal day; later bars are given as [open, high, low, close]. */
function seriesFromBars(symbol: string, laterBars: Array<[number, number, number, number]>): SymbolSeries {
  const candles: AngelOneCandle[] = [syntheticCandle(0, 100, 100.95, 99, 100.5, 1_000_000)];
  laterBars.forEach(([open, high, low, close], barIndex) => candles.push(syntheticCandle(barIndex + 1, open, high, low, close, 1_000_000)));
  return { symbol, symboltoken: symbol, candles };
}

/**
 * Signals only on day 0: entry 100.95 + 0.05 = 101; swing-low stop 98 (exactly 1 ATR);
 * target 101 + 3 x 3 = 110. With 100,000 equity: 2% risk -> 666 shares, 40% cap -> 396.
 */
function dayZeroSignal(score = 50): SignalGenerator {
  return (series, candlesUpToSignal) =>
    candleDate(candlesUpToSignal[candlesUpToSignal.length - 1]) === syntheticDate(0)
      ? {
          setupType: "breakout",
          score,
          planInput: { symbol: series.symbol, symboltoken: series.symboltoken, signalDate: syntheticDate(0), signalHigh: 100.95, atr: 3, lastSwingLow: 98, resistanceLevels: [] },
        }
      : null;
}

function runSingle(laterBars: Array<[number, number, number, number]>, strategy: StrategyConfig = NO_SLIPPAGE): BacktestRun {
  const series = seriesFromBars("AAA", laterBars);
  return runBacktest([series], strategy, DELIVERY_CHARGE_RATES, { initialEquity: 100_000, startDate: syntheticDate(0), endDate: syntheticDate(laterBars.length) }, dayZeroSignal());
}

describe("runBacktest: hand-computed mini scenario", () => {
  it("enters on t+1 at the trigger and exits at the target with charges on both legs", () => {
    const run = runSingle([
      [100, 102, 99.5, 101.5], // day 1: trades through 101 -> fill at 101
      [102, 111, 101, 109], //   day 2: high 111 >= target 110 -> exit at 110
    ]);
    // Buy 396 x 101 = 39,996: brokerage 20, STT 39.996, exchange 1.2279, SEBI 0.04, stamp 5.9994, GST 3.8282 = 71.0915
    // Sell 396 x 110 = 43,560: brokerage 20, STT 43.56, exchange 1.3373, SEBI 0.0436, GST 3.8486 = 68.7895
    // Net = 396 x 9 - 71.0915 - 68.7895 = 3,424.119; initial risk = 396 x 3 = 1,188; R = 2.8823
    expect(run.trades).toEqual([
      {
        symbol: "AAA",
        setupType: "breakout",
        signalDate: syntheticDate(0),
        entryDate: syntheticDate(1),
        exitDate: syntheticDate(2),
        quantity: 396,
        entryPrice: 101,
        exitPrice: 110,
        stopLoss: 98,
        target: 110,
        barsHeld: 2,
        charges: 139.881,
        netProfit: 3424.119,
        initialRisk: 1188,
        rMultiple: 2.8823,
        exitReason: "target",
      },
    ]);
    expect(run.finalEquity).toBe(103_424.12);
    // Day 1 close: cash 100,000 - 39,996 - 71.0915 = 59,932.9085, plus 396 x 101.5 = 40,194 -> 100,126.91.
    expect(run.equityCurve.map((point) => point.equity)).toEqual([100_000, 100_126.91, 103_424.12]);
  });

  it("applies slippage in bps to both fills", () => {
    const run = runSingle([[100, 102, 99.5, 101.5], [102, 111, 101, 109]], SWING_STRATEGY);
    expect(run.trades[0].entryPrice).toBe(101.101); // 101 x (1 + 10 bps)
    expect(run.trades[0].exitPrice).toBe(109.89); //   110 x (1 - 10 bps)
  });

  it("does not fill when the next bar never reaches the trigger, and the order expires after one bar", () => {
    const run = runSingle([[100, 100.9, 99.5, 100.5], [100.5, 104, 100, 103]]);
    expect(run.trades).toEqual([]);
    expect(run.counters.unfilledOrders).toBe(1);
  });
});

describe("runBacktest: stop-first rule and gaps", () => {
  it("counts a bar that touches both stop and target as a STOP", () => {
    const run = runSingle([[100, 102, 99.5, 101.5], [101, 111, 97, 105]]);
    expect(run.trades[0]).toMatchObject({ exitReason: "stop", exitPrice: 98 });
    // 396 x (98 - 101) - 71.0915 - 63.8596 (sell 38,808)
    expect(run.trades[0].netProfit).toBe(-1322.9511);
  });

  it("only checks the stop on the entry bar (stop hit the same day -> stop)", () => {
    const run = runSingle([[100, 111, 97.5, 105]]);
    expect(run.trades[0]).toMatchObject({ entryDate: syntheticDate(1), exitDate: syntheticDate(1), exitReason: "stop", exitPrice: 98 });
  });

  it("exits at the open when the price gaps below the stop", () => {
    const run = runSingle([[100, 102, 99.5, 101.5], [95, 96, 94, 95.5]]);
    expect(run.trades[0]).toMatchObject({ exitReason: "stop-gap", exitPrice: 95 });
    expect(run.trades[0].rMultiple).toBeLessThan(-2);
  });

  it("exits at the open when the price gaps above the target", () => {
    const run = runSingle([[100, 102, 99.5, 101.5], [112, 113, 111, 112]]);
    expect(run.trades[0]).toMatchObject({ exitReason: "target-gap", exitPrice: 112 });
  });

  it("fills a gap-up entry at the open and re-sizes so the risk stays within 2%", () => {
    // Open 104.5 > trigger 101: 2,000 / (104.5 - 98) = 307 shares (< the 396 planned).
    const run = runSingle([[104.5, 105, 104, 104.8], [105, 111, 104, 110]]);
    expect(run.trades[0]).toMatchObject({ entryPrice: 104.5, quantity: 307, exitReason: "target" });
  });

  it("skips the entry when the open gaps above the target", () => {
    const run = runSingle([[111, 112, 110.5, 111]]);
    expect(run.trades).toEqual([]);
    expect(run.counters.gapAboveTargetSkips).toBe(1);
  });

  it("exits at the close on the 10th trading day (time stop, entry bar = day 1)", () => {
    const flatBars: Array<[number, number, number, number]> = Array.from({ length: 12 }, () => [101.5, 102, 100, 101.2]);
    const run = runSingle(flatBars);
    expect(run.trades[0]).toMatchObject({ entryDate: syntheticDate(1), exitDate: syntheticDate(10), exitReason: "time", exitPrice: 101.2, barsHeld: 10 });
  });

  it("closes positions still open at the end of the test at the last close", () => {
    const run = runSingle([[100, 102, 99.5, 101.5], [101.5, 103, 101, 102.5]]);
    expect(run.trades[0]).toMatchObject({ exitReason: "end-of-test", exitPrice: 102.5 });
  });
});

describe("runBacktest: portfolio limits", () => {
  it("opens at most 3 positions, taking the highest scores first", () => {
    const bars: Array<[number, number, number, number]> = [[100, 102, 99.5, 101.5], [101.5, 103, 101, 102]];
    const seriesList = ["A", "B", "C", "D", "E"].map((symbol) => seriesFromBars(symbol, bars));
    const scores: Record<string, number> = { A: 10, B: 50, C: 30, D: 40, E: 20 };
    const generator: SignalGenerator = (series, candles, strategy) => dayZeroSignal(scores[series.symbol])(series, candles, strategy);
    const run = runBacktest(seriesList, NO_SLIPPAGE, DELIVERY_CHARGE_RATES, { initialEquity: 1_000_000, startDate: syntheticDate(0), endDate: syntheticDate(2) }, generator);
    expect(run.trades.map((trade) => trade.symbol).sort()).toEqual(["B", "C", "D"]);
    expect(run.counters.skippedForCapacity).toBe(2);
  });

  it("holds one position per symbol (no new signal while a position is open)", () => {
    const signalEveryDay: SignalGenerator = (series, candles) => ({
      setupType: "breakout",
      score: 1,
      planInput: { symbol: series.symbol, symboltoken: series.symboltoken, signalDate: candleDate(candles[candles.length - 1]), signalHigh: 100.95, atr: 3, lastSwingLow: 98, resistanceLevels: [] },
    });
    const series = seriesFromBars("AAA", Array.from({ length: 5 }, () => [101, 102, 100, 101.5] as [number, number, number, number]));
    const run = runBacktest([series], NO_SLIPPAGE, DELIVERY_CHARGE_RATES, { initialEquity: 100_000, startDate: syntheticDate(0), endDate: syntheticDate(5) }, signalEveryDay);
    expect(run.trades).toHaveLength(1);
    expect(run.signalLog.map((signal) => signal.date)).toEqual([syntheticDate(0)]);
  });
});

describe("runBacktest: no look-ahead", () => {
  it("never passes the signal generator a candle after the signal date", () => {
    const seen: Array<{ lastCandleDate: string; candleCount: number }> = [];
    const spyGenerator: SignalGenerator = (series, candles, strategy) => {
      seen.push({ lastCandleDate: candleDate(candles[candles.length - 1]), candleCount: candles.length });
      return swingSignalGenerator(series, candles, strategy);
    };
    const series: SymbolSeries = { symbol: "SYN", symboltoken: "1", candles: breakoutCandles() };
    runBacktest([series], SWING_STRATEGY, DELIVERY_CHARGE_RATES, { initialEquity: 1_000_000, startDate: syntheticDate(250), endDate: candleDate(series.candles[series.candles.length - 1]) }, spyGenerator);
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.lastCandleDate).toBe(syntheticDate(call.candleCount - 1));
    }
  });

  it("gives identical signals and trades up to day X when the candles after X are changed", () => {
    const original = extendCandles(breakoutCandles(), { candleCount: 40, dailyDrift: 0.003, wiggleAmplitude: 0.015, wigglePeriodDays: 9, volume: 1_500_000 });
    const cutoffDate = candleDate(original[285]);
    const changedFuture = original.map((candle) =>
      candleDate(candle) > cutoffDate ? ([candle[0], candle[1] / 2, candle[2] / 2, candle[3] / 2, candle[4] / 2, candle[5] * 3] as AngelOneCandle) : candle,
    );
    const settings = { initialEquity: 1_000_000, startDate: syntheticDate(250), endDate: candleDate(original[original.length - 1]) };
    // R:R floor 0 so the breakout is actually traded and a position is open across the cutoff.
    const tradingStrategy: StrategyConfig = { ...SWING_STRATEGY, plan: { ...SWING_STRATEGY.plan, minimumNetRewardRisk: 0 } };
    const originalRun = runBacktest([{ symbol: "SYN", symboltoken: "1", candles: original }], tradingStrategy, DELIVERY_CHARGE_RATES, settings);
    const changedRun = runBacktest([{ symbol: "SYN", symboltoken: "1", candles: changedFuture }], tradingStrategy, DELIVERY_CHARGE_RATES, settings);
    expect(originalRun.trades.length).toBeGreaterThan(0);

    const upToCutoff = (run: BacktestRun) => ({
      signals: run.signalLog.filter((signal) => signal.date <= cutoffDate),
      trades: run.trades.filter((trade) => trade.exitDate <= cutoffDate),
      equity: run.equityCurve.filter((point) => point.date <= cutoffDate),
    });
    expect(upToCutoff(originalRun).signals.length).toBeGreaterThan(0);
    expect(upToCutoff(changedRun)).toEqual(upToCutoff(originalRun));
    expect(changedRun.equityCurve.at(-1)).not.toEqual(originalRun.equityCurve.at(-1));
  });

  it("takes the synthetic breakout day as a real swing signal", () => {
    const candles = extendCandles(breakoutCandles(), { candleCount: 5, dailyDrift: 0.002, wiggleAmplitude: 0, wigglePeriodDays: 5, volume: 1_000_000 });
    const run = runBacktest([{ symbol: "SYN", symboltoken: "1", candles }], SWING_STRATEGY, DELIVERY_CHARGE_RATES, {
      initialEquity: 1_000_000,
      startDate: syntheticDate(250),
      endDate: candleDate(candles[candles.length - 1]),
    });
    expect(run.signalLog).toContainEqual(expect.objectContaining({ date: syntheticDate(280), setupType: "breakout" }));
  });
});

describe("backtest report", () => {
  function trade(netProfit: number, rMultiple: number, exitDate: string): BacktestTrade {
    return { symbol: "X", setupType: "breakout", signalDate: exitDate, entryDate: exitDate, exitDate, quantity: 1, entryPrice: 1, exitPrice: 1, stopLoss: 1, target: 1, barsHeld: 1, charges: 1, netProfit, initialRisk: 100, rMultiple, exitReason: "target" };
  }

  it("computes win rate, average R, expectancy, profit factor and the losing streak", () => {
    const run: BacktestRun = {
      startDate: "2025-01-01",
      endDate: "2026-01-01",
      initialEquity: 1000,
      finalEquity: 1150,
      trades: [trade(100, 1, "2025-03-01"), trade(-50, -0.5, "2025-04-01"), trade(200, 2, "2025-12-01"), trade(-50, -0.5, "2026-01-01"), trade(-50, -0.5, "2026-01-01")],
      equityCurve: [
        { date: "2025-01-01", equity: 1000 },
        { date: "2025-06-01", equity: 1200 },
        { date: "2025-12-31", equity: 900 },
        { date: "2026-01-01", equity: 1150 },
      ],
      signalLog: [],
      counters: { signals: 5, rejectedPlans: 0, skippedForCapacity: 0, unfilledOrders: 0, gapAboveTargetSkips: 0 },
    };
    const summary = summarizeBacktest(run);
    expect(summary).toMatchObject({
      trades: 5,
      winRatePercent: 40,
      averageR: 0.3,
      expectancyPerTrade: 30,
      profitFactor: 2,
      netProfit: 150,
      totalReturnPercent: 15,
      maximumDrawdownPercent: 25,
      longestLosingStreak: 2,
      cagrPercent: 15.01, // 365 calendar days annualised over 365.25
    });
    expect(summary.perYear).toEqual([
      expect.objectContaining({ year: "2025", trades: 3, netProfit: 250, returnPercent: -10 }),
      expect.objectContaining({ year: "2026", trades: 2, netProfit: -100, returnPercent: 27.78 }),
    ]);
  });

  it("handles edge cases", () => {
    expect(maximumDrawdownPercent([{ date: "a", equity: 100 }, { date: "b", equity: 110 }])).toBe(0);
    expect(longestLosingStreak([])).toBe(0);
    expect(compoundAnnualGrowthPercent(100, 100, "2026-01-01", "2026-01-01")).toBeNull();
  });
});

describe("in-sample / out-of-sample split", () => {
  it("splits the tradable dates 70/30 chronologically after the warm-up", () => {
    const series: SymbolSeries = { symbol: "SYN", symboltoken: "1", candles: breakoutCandles() };
    // 281 candles; the first tradable date is candle 250 (index 249) -> 32 dates -> 22 in-sample, 10 out-of-sample.
    expect(splitInSampleOutOfSample([series], SWING_STRATEGY)).toEqual({
      inSample: { startDate: syntheticDate(249), endDate: syntheticDate(270), dateCount: 22 },
      outOfSample: { startDate: syntheticDate(271), endDate: syntheticDate(280), dateCount: 10 },
    });
  });

  it("runs and reports the two segments separately, with limitations", () => {
    const result = runSwingBacktest([{ symbol: "SYN", symboltoken: "1", candles: breakoutCandles() }], SWING_STRATEGY, DELIVERY_CHARGE_RATES, 1_000_000, 5);
    expect(result.inSample?.summary.period.endDate).toBe(syntheticDate(270));
    expect(result.outOfSample?.summary.period.startDate).toBe(syntheticDate(271));
    expect(result.dataCoverage).toMatchObject({ symbolsWithCandles: 1, earliestCandleDate: syntheticDate(0), latestCandleDate: syntheticDate(280) });
    expect(result.limitations.join(" ")).toMatch(/Survivorship bias/);
    expect(result.limitations.join(" ")).toMatch(/do not predict/);
  });
});
