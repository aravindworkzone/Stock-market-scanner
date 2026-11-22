import { describe, expect, it } from "vitest";
import type { AngelOneCandle } from "../src/types/angelone.js";
import {
  checkCandleIntegrity,
  checkSymbolIntegrity,
  DEFAULT_CANDLE_INTEGRITY_SETTINGS,
  deriveMarketDays,
  matchCorporateActionRatio,
  summarizeIntegrityReport,
} from "../src/candles/candle-integrity.js";
import { applyIntegrityExclusion, blockedSignalDatesForSeries, scannerIntegrityFailure } from "../src/trading/integrity-exclusion.js";
import { runBacktest, type SignalGenerator, type SymbolSeries } from "../src/trading/backtest-engine.js";
import { DELIVERY_CHARGE_RATES, SWING_STRATEGY, type StrategyConfig } from "../src/trading/trading-config.js";
import { rankSwingCandidates } from "../src/trading/swing-scanner.js";
import { candleDate } from "../src/trading/swing-rules.js";
import { syntheticCandle, syntheticDate } from "./helpers/synthetic-candles.js";
import { breakoutCandles } from "./helpers/swing-fixtures.js";

/** Flat series at `price` with volume 1,000; overrides replace whole candles by day index. */
function flatSeries(symbol: string, candleCount: number, overrides: Record<number, AngelOneCandle> = {}, price = 100): SymbolSeries {
  const candles = Array.from({ length: candleCount }, (_, dayIndex) => overrides[dayIndex] ?? syntheticCandle(dayIndex, price, price + 1, price - 1, price, 1_000));
  return { symbol, symboltoken: symbol, candles };
}

describe("checkSymbolIntegrity", () => {
  it("flags a 1:2 split-like drop and matches the ratio", () => {
    const series = flatSeries("SPLIT", 6, { 3: syntheticCandle(3, 50, 51, 49, 50, 2_000), 4: syntheticCandle(4, 50, 51, 49, 50, 2_000), 5: syntheticCandle(5, 50, 51, 49, 50, 2_000) });
    const report = checkSymbolIntegrity(series, null);
    expect(report.possibleCorporateActions).toEqual([
      { date: syntheticDate(3), previousDate: syntheticDate(2), previousClose: 100, close: 50, changePercent: -50, priceRatio: 2, matchedRatio: 2, ratioMatch: true },
    ]);
    expect(report.blockingDates).toEqual([syntheticDate(3)]);
    expect(report.issueTypes).toEqual(["possibleCorporateAction"]);
  });

  it("flags a large move that matches no ratio as a possible corporate action without ratio match", () => {
    const report = checkSymbolIntegrity(flatSeries("CRASH", 3, { 2: syntheticCandle(2, 70, 71, 69, 70, 1_000) }), null);
    expect(report.possibleCorporateActions[0]).toMatchObject({ changePercent: -30, ratioMatch: false, matchedRatio: null });
  });

  it("ignores moves below the threshold", () => {
    const report = checkSymbolIntegrity(flatSeries("CALM", 3, { 2: syntheticCandle(2, 80, 81, 79, 80, 1_000) }), null);
    expect(report.possibleCorporateActions).toEqual([]);
  });

  it("matches 1/3, 1/5 and 1/10 ratios within tolerance", () => {
    expect(matchCorporateActionRatio(3.04, DEFAULT_CANDLE_INTEGRITY_SETTINGS)).toBe(3);
    expect(matchCorporateActionRatio(4.9, DEFAULT_CANDLE_INTEGRITY_SETTINGS)).toBe(5);
    expect(matchCorporateActionRatio(1.43, DEFAULT_CANDLE_INTEGRITY_SETTINGS)).toBeNull();
    expect(matchCorporateActionRatio(10.2, DEFAULT_CANDLE_INTEGRITY_SETTINGS)).toBe(10);
    expect(matchCorporateActionRatio(1.33, DEFAULT_CANDLE_INTEGRITY_SETTINGS)).toBeNull();
  });

  it("flags duplicate dates, non-positive prices and zero-volume streaks with their dates", () => {
    const candles: AngelOneCandle[] = [
      syntheticCandle(0, 100, 101, 99, 100, 1_000),
      syntheticCandle(1, 100, 101, 99, 100, 1_000),
      syntheticCandle(1, 100, 101, 99, 100, 1_000),
      syntheticCandle(2, 100, 101, 0, 100, 1_000),
      syntheticCandle(3, 100, 101, 99, 100, 0),
      syntheticCandle(4, 100, 101, 99, 100, 0),
      syntheticCandle(5, 100, 101, 99, 100, 0),
      syntheticCandle(6, 100, 101, 99, 100, 0),
      syntheticCandle(7, 100, 101, 99, 100, 1_000),
      syntheticCandle(8, 100, 101, 99, 100, 0),
      syntheticCandle(9, 100, 101, 99, 100, 0),
    ];
    const report = checkSymbolIntegrity({ symbol: "MESSY", symboltoken: "9", candles }, null);
    expect(report.duplicateDates).toEqual([syntheticDate(1)]);
    expect(report.nonPositivePriceDates).toEqual([syntheticDate(2)]);
    expect(report.zeroVolumeStreaks).toEqual([{ startDate: syntheticDate(3), endDate: syntheticDate(6), candleCount: 4 }]);
    expect(report.blockingDates).toEqual([1, 2, 3, 4, 5, 6].map(syntheticDate));
    expect(report.issueTypes).toEqual(["duplicateDate", "nonPositivePrice", "zeroVolumeStreak"]);
  });
});

describe("missing trading days (cross-sectional calendar)", () => {
  it("flags a date most symbols traded but one did not, inside its own range only", () => {
    const complete = ["A", "B", "C", "D", "E"].map((symbol) => flatSeries(symbol, 10));
    const gappy = flatSeries("GAP", 10);
    gappy.candles = gappy.candles.filter((candle) => candleDate(candle) !== syntheticDate(4));
    const lateListing = flatSeries("LATE", 10);
    lateListing.candles = lateListing.candles.slice(6);
    const report = checkCandleIntegrity([...complete, gappy, lateListing]);
    const bySymbol = new Map(report.symbols.map((symbolReport) => [symbolReport.symbol, symbolReport]));
    expect(bySymbol.get("GAP")?.missingTradingDays).toEqual([syntheticDate(4)]);
    expect(bySymbol.get("LATE")?.missingTradingDays).toEqual([]);
    expect(bySymbol.get("GAP")?.blockingDates).toEqual([]); // reported, not blocking by default
    expect(report.marketCalendar).toEqual({ marketDayCount: 10, judged: true });
  });

  it("does not judge missing days with too few symbols", () => {
    expect(deriveMarketDays([flatSeries("A", 5)], DEFAULT_CANDLE_INTEGRITY_SETTINGS)).toBeNull();
  });
});

describe("checkCandleIntegrity report", () => {
  it("counts flagged symbols and gives an UNADJUSTED verdict when a ratio-matched move exists", () => {
    const report = checkCandleIntegrity([
      flatSeries("CLEAN", 5),
      flatSeries("SPLIT", 5, { 3: syntheticCandle(3, 20, 21, 19, 20, 1_000), 4: syntheticCandle(4, 20, 21, 19, 20, 1_000) }),
    ]);
    expect(report).toMatchObject({ checkedSymbols: 2, symbolsWithCandles: 2, flaggedSymbolCount: 1, blockedSymbolCount: 1 });
    expect(report.adjustment).toMatchObject({ verdict: "UNADJUSTED_EVENTS_FOUND", ratioMatchedMoves: 1, otherLargeMoves: 0 });
    expect(report.issueCounts.possibleCorporateAction).toEqual({ symbols: 1, findings: 1 });
    const summary = summarizeIntegrityReport(report, 10);
    expect(summary.flaggedSymbols.map((symbolReport) => symbolReport.symbol)).toEqual(["SPLIT"]);
  });

  it("says it cannot tell when no ratio-matched move exists", () => {
    expect(checkCandleIntegrity([flatSeries("CLEAN", 5)]).adjustment.verdict).toBe("NO_EVIDENCE_OF_UNADJUSTED_EVENTS");
    expect(checkCandleIntegrity([]).adjustment.verdict).toBe("NO_DATA");
  });
});

describe("integrity exclusion", () => {
  const smallWindows: StrategyConfig = {
    ...SWING_STRATEGY,
    universe: { ...SWING_STRATEGY.universe, minimumHistoryCandles: 3 },
    plan: { ...SWING_STRATEGY.plan, timeStopTradingDays: 2 },
  };

  it("window mode blocks look-back (3 candles) and holding period (2 + 1 candles) around a blocking date", () => {
    const series = flatSeries("X", 20);
    const blocked = blockedSignalDatesForSeries(series, [syntheticDate(10)], smallWindows);
    // signals 7..9 would hold through day 10; signals 10..12 would read day 10 in their look-back
    expect([...blocked].sort()).toEqual([7, 8, 9, 10, 11, 12].map(syntheticDate));
  });

  it("applies window, symbol and none modes and reports the exclusions", () => {
    const split = flatSeries("SPLIT", 20, Object.fromEntries(Array.from({ length: 10 }, (_, offset) => [10 + offset, syntheticCandle(10 + offset, 50, 51, 49, 50, 1_000)])));
    const clean = flatSeries("CLEAN", 20);
    const windowResult = applyIntegrityExclusion([split, clean], smallWindows);
    expect(windowResult.exclusion).toMatchObject({ mode: "window", symbolsWithBlockingFindings: 1, excludedSymbolCount: 0, partiallyBlockedSymbolCount: 1, blockedSignalDays: 6 });
    expect(windowResult.seriesList[0].blockedSignalDates?.size).toBe(6);
    expect(windowResult.seriesList[1].blockedSignalDates).toBeUndefined();

    const symbolResult = applyIntegrityExclusion([split, clean], { ...smallWindows, dataIntegrity: { exclusionMode: "symbol" } });
    expect(symbolResult.seriesList.map((series) => series.symbol)).toEqual(["CLEAN"]);
    expect(symbolResult.exclusion).toMatchObject({ excludedSymbolCount: 1, excludedSymbols: ["SPLIT"] });

    const noneResult = applyIntegrityExclusion([split, clean], { ...smallWindows, dataIntegrity: { exclusionMode: "none" } });
    expect(noneResult.seriesList).toEqual([split, clean]);
    expect(noneResult.exclusion.blockedSignalDays).toBe(0);
  });

  it("the engine opens no trade from a blocked signal date", () => {
    const series = flatSeries("AAA", 6);
    const alwaysSignal: SignalGenerator = (signalSeries, candles) => ({
      setupType: "breakout",
      score: 1,
      planInput: { symbol: signalSeries.symbol, symboltoken: signalSeries.symboltoken, signalDate: candleDate(candles[candles.length - 1]), signalHigh: 100.95, atr: 0.5, lastSwingLow: null, resistanceLevels: [] },
    });
    const settings = { initialEquity: 100_000, startDate: syntheticDate(0), endDate: syntheticDate(5) };
    const zeroFloor: StrategyConfig = { ...SWING_STRATEGY, plan: { ...SWING_STRATEGY.plan, minimumNetRewardRisk: 0 } };
    const unblocked = runBacktest([series], zeroFloor, DELIVERY_CHARGE_RATES, settings, alwaysSignal);
    const blocked = runBacktest([{ ...series, blockedSignalDates: new Set(series.candles.map(candleDate)) }], zeroFloor, DELIVERY_CHARGE_RATES, settings, alwaysSignal);
    expect(unblocked.counters.signals).toBeGreaterThan(0);
    expect(blocked.counters.signals).toBe(0);
    expect(blocked.trades).toEqual([]);
  });

  it("the scanner skips a symbol with a split inside its look-back window", () => {
    const candles = breakoutCandles().map((candle, candleIndex) =>
      candleIndex < 100 ? ([candle[0], candle[1] * 2, candle[2] * 2, candle[3] * 2, candle[4] * 2, candle[5]] as AngelOneCandle) : candle,
    );
    const lastDate = candleDate(candles[candles.length - 1]);
    const ranking = rankSwingCandidates([{ symbol: "SPLIT", symboltoken: "1" }], new Map([["1", candles]]), lastDate, SWING_STRATEGY, 5);
    expect(ranking.skippedCounts.integrity).toBe(1);
    expect(ranking.skippedSymbols[0].reason).toMatch(/integrity/);
    expect(scannerIntegrityFailure({ symbol: "SPLIT", symboltoken: "1", candles }, { ...SWING_STRATEGY, dataIntegrity: { exclusionMode: "none" } })).toBeNull();
    // a split older than the look-back window does not block today's scan
    expect(scannerIntegrityFailure({ symbol: "OLD", symboltoken: "2", candles: candles.slice(0) }, { ...SWING_STRATEGY, universe: { ...SWING_STRATEGY.universe, minimumHistoryCandles: 100 } })).toBeNull();
  });
});
