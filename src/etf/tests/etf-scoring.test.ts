import { describe, expect, it } from "vitest";
import { buildEtfSnapshot } from "../etf-analytics.js";
import { buildComparisonTable, comparisonWarnings } from "../etf-compare.js";
import { emptyFundamentals, type EtfFundamentals } from "../etf-fundamentals.js";
import { calendarDaysBetween } from "../etf-metrics.js";
import { percentileScores, rankComponentValues, scoreEtfs, RANK_COMPONENTS, type RankCandidate, type RankComponentName } from "../etf-scoring.js";
import { makeEtf, makeWeekdayBars } from "./etf-fixtures.js";

const WEIGHTS: Record<RankComponentName, number> = {
  expenseRatio: 0.2, trackingError: 0.15, cagr: 0.2, volatility: 0.1, maxDrawdown: 0.1, liquidity: 0.15, aum: 0.1,
};

function candidate(symbol: string, values: Partial<Record<RankComponentName, number | null>>): RankCandidate {
  return {
    symbol,
    values: Object.fromEntries(
      RANK_COMPONENTS.map((component) => [component, { value: values[component] ?? null, reason: (values[component] ?? null) === null ? `no ${component}` : null }]),
    ) as RankCandidate["values"],
  };
}

describe("percentileScores", () => {
  it("scores the share of other peers beaten, ties counting half", () => {
    expect(percentileScores([10, 20, 30], "higher")).toEqual([0, 50, 100]);
    expect(percentileScores([10, 20, 30], "lower")).toEqual([100, 50, 0]);
    expect(percentileScores([5, 5, 1], "higher")).toEqual([75, 75, 0]);
    expect(percentileScores([5, null, 1], "higher")).toEqual([100, null, 0]);
  });

  it("returns null for everyone when fewer than 2 values exist", () => {
    expect(percentileScores([5, null], "higher")).toEqual([null, null]);
  });
});

describe("scoreEtfs", () => {
  const full = { expenseRatio: 0.05, trackingError: 0.02, cagr: 12, volatility: 14, maxDrawdown: -20, liquidity: 5e8, aum: 60000 };
  const worse = { expenseRatio: 0.3, trackingError: 0.2, cagr: 10, volatility: 16, maxDrawdown: -25, liquidity: 1e6, aum: 500 };

  it("ranks by weighted percentile and shows every component's contribution", () => {
    const { ranked, unranked } = scoreEtfs([candidate("WORSE", worse), candidate("BEST", full)], WEIGHTS, 0.7);
    expect(unranked).toEqual([]);
    expect(ranked.map((entry) => [entry.rank, entry.symbol, entry.score])).toEqual([[1, "BEST", 100], [2, "WORSE", 0]]);
    const best = ranked[0];
    expect(best.weightCoverage).toBe(1);
    expect(best.components.find((component) => component.component === "expenseRatio")).toMatchObject({
      rawValue: 0.05, percentileScore: 100, weight: 0.2, effectiveWeight: 0.2, contribution: 20, betterWhen: "lower",
    });
    expect(best.components.reduce((sum, component) => sum + component.contribution, 0)).toBeCloseTo(best.score, 1);
  });

  it("rescales weights over available components and reports what is missing", () => {
    const { ranked } = scoreEtfs([candidate("A", { ...full, trackingError: null }), candidate("B", worse)], WEIGHTS, 0.7);
    const entryA = ranked.find((entry) => entry.symbol === "A")!;
    expect(entryA.weightCoverage).toBe(0.85);
    const trackingComponent = entryA.components.find((component) => component.component === "trackingError")!;
    expect(trackingComponent).toMatchObject({ percentileScore: null, effectiveWeight: 0, contribution: 0, reason: "no trackingError" });
    expect(entryA.components.find((component) => component.component === "expenseRatio")?.effectiveWeight).toBeCloseTo(0.2 / 0.85, 4);
    expect(entryA.score).toBe(100);
  });

  it("lists ETFs below the weight-coverage minimum as unranked", () => {
    const onlyFundamentals = { expenseRatio: 0.1, trackingError: 0.05, aum: 1000 };
    const { ranked, unranked } = scoreEtfs([candidate("FULL", full), candidate("WORSE", worse), candidate("NOCANDLES", onlyFundamentals)], WEIGHTS, 0.7);
    expect(ranked.map((entry) => entry.symbol)).toEqual(["FULL", "WORSE"]);
    expect(unranked).toEqual([
      expect.objectContaining({
        symbol: "NOCANDLES",
        weightCoverage: 0.45,
        reason: "Only 45% of the score weight has data (minimum 70%); missing: cagr, volatility, maxDrawdown, liquidity.",
      }),
    ]);
  });

  it("drops a component that only one peer has, for everyone", () => {
    const { ranked } = scoreEtfs([candidate("A", { ...full, aum: null }), candidate("B", worse)], WEIGHTS, 0.7);
    expect(ranked.find((entry) => entry.symbol === "B")?.components.find((component) => component.component === "aum")).toMatchObject({
      rawValue: 500, percentileScore: null, reason: "Fewer than 2 peers have this value, so it cannot be compared.",
    });
  });
});

describe("rankComponentValues and comparison", () => {
  const today = "2026-11-22";
  const options = { today, riskLookbackYears: 3, lookbackTradingDays: 60, minimumAverageTradedValue: 1_000_000 };
  const etf = makeEtf({ symbol: "NIFTYBEES" });
  const steadyBars = makeWeekdayBars("2021-11-01", "2026-11-20", (_dayIndex, date) => 100 * 1.1 ** (calendarDaysBetween("2021-11-01", date) / 365.25), () => 100_000);
  const fundamentals: EtfFundamentals = {
    ...emptyFundamentals(etf, "unused"),
    benchmark: "Nifty 50 TRI",
    fundHouse: "Nippon India Mutual Fund",
    expenseRatioPercent: { value: 0.04, asOf: "2026-11-19", reason: null },
    aumCrore: { value: 66345.76, asOf: "Q", reason: null },
    trackingErrorPercent: { value: 0.02, asOf: "2026-10-30", reason: null },
  };

  it("reads component values from the snapshot and fundamentals", () => {
    const values = rankComponentValues(buildEtfSnapshot(etf, steadyBars, options), fundamentals, 3);
    expect(values.expenseRatio).toEqual({ value: 0.04, reason: null });
    expect(values.cagr.value).toBeCloseTo(10, 1);
    expect(values.maxDrawdown.value).toBe(0);
    expect(values.liquidity.value).toBeGreaterThan(0);
  });

  it("excludes return and risk values affected by a suspected unadjusted split", () => {
    const splitBars = steadyBars.map((bar) => (bar.date >= "2025-06-02" ? { ...bar, close: bar.close / 10 } : bar));
    const values = rankComponentValues(buildEtfSnapshot(etf, splitBars, options), fundamentals, 3);
    expect(values.cagr).toMatchObject({ value: null, reason: expect.stringMatching(/2025-06-02.*excluded/) });
    expect(values.volatility).toMatchObject({ value: null, reason: expect.stringMatching(/Suspected unadjusted split on 2025-06-02/) });
    expect(values.maxDrawdown.value).toBeNull();
  });

  it("builds a metric-by-ETF table with reasons for nulls and warns about mismatched candle end dates", () => {
    const youngEtf = makeEtf({ symbol: "YOUNG", symboltoken: "2" });
    const youngBars = makeWeekdayBars("2025-06-02", "2026-11-13", () => 50, () => 10);
    const snapshots = new Map([
      ["NIFTYBEES", buildEtfSnapshot(etf, steadyBars, options)],
      ["YOUNG", buildEtfSnapshot(youngEtf, youngBars, options)],
    ]);
    const fundamentalsBySymbol = new Map([["NIFTYBEES", fundamentals], ["YOUNG", emptyFundamentals(youngEtf, "AMFI down")]]);
    const table = buildComparisonTable([etf, youngEtf], snapshots, fundamentalsBySymbol);

    const row = (metric: string) => table.find((tableRow) => tableRow.metric === metric)!;
    expect(row("expenseRatioPercent")).toMatchObject({ betterWhen: "lower", values: { NIFTYBEES: 0.04, YOUNG: null }, nullReasons: { YOUNG: "AMFI down" } });
    expect(row("cagr3YearPercent").values.YOUNG).toBeNull();
    expect(row("cagr3YearPercent").nullReasons.YOUNG).toMatch(/Stored history starts 2025-06-02/);
    expect(row("liquidityPasses").values).toEqual({ NIFTYBEES: true, YOUNG: false });
    expect(row("lastCandleDate").values).toEqual({ NIFTYBEES: "2026-11-20", YOUNG: "2026-11-13" });

    expect(comparisonWarnings(snapshots)).toEqual({
      NIFTYBEES: [],
      YOUNG: ["Candles end 2026-11-13 while a peer's end 2026-11-20; run etf_sync_candles so periods match."],
    });
  });
});
