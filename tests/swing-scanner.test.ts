import { describe, expect, it } from "vitest";
import { SWING_STRATEGY } from "../src/trading/trading-config.js";
import {
  candleDate,
  computeSwingSnapshot,
  evaluateSwingSetup,
  universeFilterFailures,
  type SwingSnapshot,
} from "../src/trading/swing-rules.js";
import { rankSwingCandidates, scanSwing, toTradePlanInput } from "../src/trading/swing-scanner.js";
import { getDailyCandlesForSymbols, type SqlClient } from "../src/candles/candles.repository.js";
import { addCalendarDays } from "../src/util/ist.js";
import {
  breakoutCandles,
  pullbackCandles,
  rangeWithoutSetupCandles,
  scalePrices,
  uptrendCandles,
} from "./helpers/swing-fixtures.js";

/** A snapshot that passes every breakout check; tests change one field at a time. */
function breakoutSnapshot(overrides: Partial<SwingSnapshot> = {}): SwingSnapshot {
  return {
    signalDate: "2026-11-20",
    open: 100,
    high: 106,
    low: 99,
    close: 105,
    previousClose: 100,
    volume: 2_000_000,
    emaFast: 102,
    emaTrendFast: 98,
    emaTrendSlow: 90,
    rsi: 65,
    atr: 3,
    priorAverageVolume: 1_000_000,
    relativeVolume: 2,
    priorBreakoutHigh: 104,
    averageTurnover: 200_000_000,
    nearestSupport: 97,
    nearestResistance: 112,
    resistanceLevels: [112],
    lastSwingLow: 97,
    ...overrides,
  };
}

/** A snapshot that passes every pullback check (and fails the breakout). */
function pullbackSnapshot(overrides: Partial<SwingSnapshot> = {}): SwingSnapshot {
  return breakoutSnapshot({ close: 102.5, open: 101, previousClose: 101.5, high: 103, low: 100.5, rsi: 50, relativeVolume: 1, ...overrides });
}

describe("swing rules on hand-built snapshots", () => {
  it("classifies a snapshot that passes every breakout check as Setup A", () => {
    const evaluation = evaluateSwingSetup(breakoutSnapshot(), SWING_STRATEGY);
    expect(evaluation.setupType).toBe("breakout");
    expect(evaluation.reasons.filter((reason) => reason.startsWith("PASS"))).toHaveLength(4);
  });

  it.each([
    ["close not above the prior 20-day high", { close: 103.9, high: 104 }],
    ["volume below 1.5x average", { relativeVolume: 1.49 }],
    ["RSI below 55", { rsi: 54.9 }],
    ["RSI above 75", { rsi: 75.1 }],
    ["close more than 1.5 ATR above EMA20", { emaFast: 100.4 }],
  ])("rejects the breakout when %s", (_caseName, overrides) => {
    expect(evaluateSwingSetup(breakoutSnapshot(overrides), SWING_STRATEGY).setupType).not.toBe("breakout");
  });

  it("accepts the breakout at the exact boundaries (1.5x volume, RSI 55 and 75, 1.5 ATR)", () => {
    expect(evaluateSwingSetup(breakoutSnapshot({ relativeVolume: 1.5, rsi: 55 }), SWING_STRATEGY).setupType).toBe("breakout");
    expect(evaluateSwingSetup(breakoutSnapshot({ rsi: 75, emaFast: 100.5 }), SWING_STRATEGY).setupType).toBe("breakout");
  });

  it("classifies a pullback near EMA20 with a bullish close as Setup B", () => {
    expect(evaluateSwingSetup(pullbackSnapshot(), SWING_STRATEGY).setupType).toBe("pullback");
  });

  it("accepts a pullback near support even when far from EMA20", () => {
    const evaluation = evaluateSwingSetup(pullbackSnapshot({ emaFast: 110, close: 99, open: 98, previousClose: 98.5, low: 97.5, high: 99.5, nearestSupport: 97, emaTrendFast: 95 }), SWING_STRATEGY);
    expect(evaluation.setupType).toBe("pullback");
  });

  it.each([
    ["RSI above 55", { rsi: 55.5 }],
    ["RSI below 40", { rsi: 39.9 }],
    ["close more than 1 ATR from EMA20 and support", { emaFast: 99, nearestSupport: 90 }],
    ["a bearish close (close below open)", { open: 103 }],
    ["a close below the previous close", { previousClose: 103 }],
  ])("rejects the pullback with %s", (_caseName, overrides) => {
    expect(evaluateSwingSetup(pullbackSnapshot(overrides), SWING_STRATEGY).setupType).toBeNull();
  });

  it.each([
    ["close below EMA50", { close: 97, high: 98 }],
    ["EMA50 below EMA200", { emaTrendFast: 89 }],
  ])("returns no setup when the trend is broken: %s", (_caseName, overrides) => {
    const evaluation = evaluateSwingSetup(breakoutSnapshot(overrides), SWING_STRATEGY);
    expect(evaluation.trendIntact).toBe(false);
    expect(evaluation.setupType).toBeNull();
  });

  it("builds a transparent score from its listed components", () => {
    const evaluation = evaluateSwingSetup(breakoutSnapshot(), SWING_STRATEGY);
    // setup quality 40 x min(2 / 3, 1); trend spread 30 x min((98-90)/90/0.2, 1); candle strength 30 x (105-99)/(106-99)
    expect(evaluation.scoreComponents).toEqual({ setupQuality: 26.67, trendSpread: 13.33, candleStrength: 25.71 });
    expect(evaluation.score).toBe(65.71);
  });

  it("applies the minimum price and average turnover filters", () => {
    expect(universeFilterFailures(breakoutSnapshot(), SWING_STRATEGY)).toEqual([]);
    expect(universeFilterFailures(breakoutSnapshot({ close: 49 }), SWING_STRATEGY)[0]).toMatch(/minimum price/);
    expect(universeFilterFailures(breakoutSnapshot({ averageTurnover: 49_999_999 }), SWING_STRATEGY)[0]).toMatch(/turnover/);
  });
});

describe("swing rules on synthetic candles (real indicator helpers)", () => {
  it("detects Setup A on a range breakout and reports every indicator value", () => {
    const snapshot = computeSwingSnapshot(breakoutCandles(), SWING_STRATEGY);
    const evaluation = evaluateSwingSetup(snapshot, SWING_STRATEGY);
    expect(evaluation.setupType).toBe("breakout");
    expect(snapshot.close).toBeGreaterThan(snapshot.priorBreakoutHigh);
    expect(snapshot.relativeVolume).toBe(2);
    expect(snapshot.close).toBeGreaterThan(snapshot.emaTrendFast);
    expect(snapshot.emaTrendFast).toBeGreaterThan(snapshot.emaTrendSlow);
    for (const fieldName of ["emaFast", "emaTrendFast", "emaTrendSlow", "rsi", "atr", "priorAverageVolume", "averageTurnover"] as const) {
      expect(Number.isFinite(snapshot[fieldName])).toBe(true);
    }
  });

  it("detects Setup B on a shallow dip with a bullish close", () => {
    expect(evaluateSwingSetup(computeSwingSnapshot(pullbackCandles(), SWING_STRATEGY), SWING_STRATEGY).setupType).toBe("pullback");
  });

  it("finds no setup inside the range before the breakout", () => {
    expect(evaluateSwingSetup(computeSwingSnapshot(rangeWithoutSetupCandles(), SWING_STRATEGY), SWING_STRATEGY).setupType).toBeNull();
  });

  it("excludes the signal day from the volume average and the prior 20-day high", () => {
    const candles = breakoutCandles();
    const snapshot = computeSwingSnapshot(candles, SWING_STRATEGY);
    const previousTwenty = candles.slice(-21, -1);
    expect(snapshot.priorBreakoutHigh).toBe(Math.max(...previousTwenty.map((candle) => candle[2])));
    expect(snapshot.priorAverageVolume).toBe(1_000_000);
  });

  it("rejects too few candles", () => {
    expect(() => computeSwingSnapshot(uptrendCandles().slice(0, 150), SWING_STRATEGY)).toThrow(expect.objectContaining({ code: "NO_DATA" }));
  });
});

describe("rankSwingCandidates", () => {
  const pullback = pullbackCandles();
  const expectedLatestCandleDate = candleDate(pullback[pullback.length - 1]);
  const stocks = [
    { symbol: "BREAKOUT", symboltoken: "1" },
    { symbol: "PULLBACK", symboltoken: "2" },
    { symbol: "STALE", symboltoken: "3" },
    { symbol: "SHORT", symboltoken: "4" },
    { symbol: "PENNY", symboltoken: "5" },
    { symbol: "NOSETUP", symboltoken: "6" },
    { symbol: "MISSING", symboltoken: "7" },
  ];
  const candlesByToken = new Map([
    ["1", breakoutCandles()],
    ["2", pullback],
    ["3", pullback.slice(0, -1)],
    ["4", breakoutCandles().slice(-100)],
    ["5", scalePrices(breakoutCandles(), 10)],
    ["6", rangeWithoutSetupCandles()],
  ]);

  it("skips stale, short-history and filtered symbols and ranks setups by score", () => {
    const ranking = rankSwingCandidates(stocks, candlesByToken, expectedLatestCandleDate, SWING_STRATEGY, 15);
    expect(ranking.skippedCounts).toEqual({ stale: 2, shortHistory: 1, integrity: 0, filtered: 1, noSetup: 1, errors: 0 });
    expect(ranking.candidates.map((candidate) => candidate.symbol).sort()).toEqual(["BREAKOUT", "PULLBACK"]);
    expect(ranking.candidates[0].score).toBeGreaterThanOrEqual(ranking.candidates[1].score);
    expect(ranking.skippedSymbols.map((skipped) => skipped.symbol).sort()).toEqual(["MISSING", "PENNY", "SHORT", "STALE"]);
    const breakout = ranking.candidates.find((candidate) => candidate.symbol === "BREAKOUT");
    expect(breakout?.setupType).toBe("breakout");
    expect(breakout?.reasons.length).toBeGreaterThan(1);
  });

  it("returns only the top N", () => {
    const ranking = rankSwingCandidates(stocks, candlesByToken, expectedLatestCandleDate, SWING_STRATEGY, 1);
    expect(ranking.candidates).toHaveLength(1);
    expect(ranking.setupCount).toBe(2);
  });

  it("maps a candidate to trade plan input from the signal day", () => {
    const [candidate] = rankSwingCandidates([stocks[0]], candlesByToken, expectedLatestCandleDate, SWING_STRATEGY, 1).candidates;
    expect(toTradePlanInput(candidate)).toEqual({
      symbol: "BREAKOUT",
      symboltoken: "1",
      signalDate: candidate.indicators.signalDate,
      signalHigh: candidate.indicators.high,
      atr: candidate.indicators.atr,
      lastSwingLow: candidate.indicators.lastSwingLow,
      resistanceLevels: candidate.indicators.resistanceLevels,
    });
  });
});

describe("scanSwing", () => {
  it("reads candles up to the latest complete trading day and marks old data stale", async () => {
    const loadCalls: unknown[][] = [];
    const result = await scanSwing(
      {
        listStocks: async () => [{ symbol: "BREAKOUT", symboltoken: "1" }],
        loadCandles: async (...callArguments) => {
          loadCalls.push(callArguments);
          return new Map([["1", breakoutCandles()]]);
        },
        // Friday 2026-11-20 17:30 IST: after the close plus the 30-minute buffer.
        now: () => new Date("2026-11-20T12:00:00Z"),
      },
      SWING_STRATEGY,
      { exchange: "NSE", marketCloseBufferMinutes: 30, lookbackCalendarDays: 1100, limit: 15 },
    );
    expect(result.expectedLatestCandleDate).toBe("2026-11-20");
    expect(loadCalls).toEqual([["NSE", ["1"], addCalendarDays("2026-11-20", -1100), "2026-11-20"]]);
    expect(result.skippedCounts.stale).toBe(1);
    expect(result.candidates).toEqual([]);
  });
});

describe("getDailyCandlesForSymbols", () => {
  it("only SELECTs, in chunks of 50 tokens, and groups rows per token", async () => {
    const executedQueries: Array<{ queryText: string; parameters: unknown[] }> = [];
    const sqlClient: SqlClient = async (templateStrings, ...templateValues) => {
      executedQueries.push({ queryText: templateStrings.join("$?"), parameters: templateValues });
      const tokens = templateValues[1] as string[];
      return tokens.includes("1")
        ? [
            { symbol_token: "1", candle_date: "2026-11-19", open: 10, high: 11, low: 9, close: 10.5, volume: 100 },
            { symbol_token: "1", candle_date: "2026-11-20", open: 10.5, high: 12, low: 10, close: 11, volume: 200 },
          ]
        : [];
    };
    const tokens = Array.from({ length: 120 }, (_unused, tokenIndex) => String(tokenIndex + 1));
    const candlesByToken = await getDailyCandlesForSymbols("NSE", tokens, "2026-01-01", "2026-11-20", sqlClient);

    expect(executedQueries).toHaveLength(3);
    for (const query of executedQueries) {
      expect(query.queryText.trim()).toMatch(/^SELECT/);
      expect(query.queryText).not.toMatch(/INSERT|UPDATE|DELETE|UPSERT|DROP|ALTER/i);
    }
    expect((executedQueries[0].parameters[1] as string[]).length).toBe(50);
    expect(candlesByToken.get("1")).toEqual([
      ["2026-11-19T00:00:00+05:30", 10, 11, 9, 10.5, 100],
      ["2026-11-20T00:00:00+05:30", 10.5, 12, 10, 11, 200],
    ]);
  });
});
