import { describe, expect, it } from "vitest";
import {
  calculateAnnualizedVolatility,
  calculateAverageTradedValue,
  calculateMaxDrawdown,
  calculateTrailingCagr,
  calculateWorstRollingReturn,
  calendarDaysBetween,
  describeCoverage,
  detectSuspectedCorporateActions,
  findLastBarOnOrBefore,
  subtractCalendarYears,
  toDailyBars,
} from "../etf-metrics.js";
import type { DailyBar } from "../etf.types.js";
import { makeWeekdayBars } from "./etf-fixtures.js";

const CAGR_OPTIONS = { maxStartGapDays: 10, suspectedActions: [] };

/** Close compounds at exactly 10% a year from 100 on `startDate`. */
function tenPercentBars(startDate: string, endDate: string): DailyBar[] {
  return makeWeekdayBars(startDate, endDate, (_dayIndex, date) => 100 * 1.1 ** (calendarDaysBetween(startDate, date) / 365.25));
}

function barsFromCloses(closes: number[]): DailyBar[] {
  return makeWeekdayBars("2026-01-05", "2026-12-31", (dayIndex) => closes[dayIndex] ?? Number.NaN).slice(0, closes.length);
}

describe("date helpers", () => {
  it("subtracts calendar years, mapping 29 Feb to 28 Feb", () => {
    expect(subtractCalendarYears("2026-11-20", 5)).toBe("2021-11-20");
    expect(subtractCalendarYears("2024-02-29", 1)).toBe("2023-02-28");
    expect(subtractCalendarYears("2024-02-29", 4)).toBe("2020-02-29");
  });

  it("finds the last bar on or before a date", () => {
    const bars = barsFromCloses([1, 2, 3]); // 2026-01-05..07
    expect(findLastBarOnOrBefore(bars, "2026-01-04")).toBe(-1);
    expect(findLastBarOnOrBefore(bars, "2026-01-06")).toBe(1);
    expect(findLastBarOnOrBefore(bars, "2026-02-01")).toBe(2);
  });

  it("converts stored candles to sorted, de-duplicated bars", () => {
    expect(
      toDailyBars([
        ["2026-01-06T00:00:00+05:30", 1, 1, 1, 11, 7],
        ["2026-01-05T00:00:00+05:30", 1, 1, 1, 10, 5],
      ]),
    ).toEqual([
      { date: "2026-01-05", close: 10, volume: 5 },
      { date: "2026-01-06", close: 11, volume: 7 },
    ]);
  });
});

describe("calculateTrailingCagr (etf_returns)", () => {
  const bars = tenPercentBars("2021-11-15", "2026-11-20");

  it.each([1, 3, 5])("returns 10%% CAGR over %i year(s) on a 10%%-a-year series", (years) => {
    const trailingReturn = calculateTrailingCagr(bars, years, CAGR_OPTIONS);
    expect(trailingReturn.cagrPercent).toBeCloseTo(10, 1);
    expect(trailingReturn.endDate).toBe("2026-11-20");
    expect(trailingReturn.startDate! <= subtractCalendarYears("2026-11-20", years)).toBe(true);
    expect(trailingReturn.reason).toBeNull();
  });

  it("returns null with a reason when history is shorter than the window", () => {
    const shortBars = tenPercentBars("2024-06-03", "2026-11-20");
    const fiveYear = calculateTrailingCagr(shortBars, 5, CAGR_OPTIONS);
    expect(fiveYear.cagrPercent).toBeNull();
    expect(fiveYear.totalReturnPercent).toBeNull();
    expect(fiveYear.reason).toBe("Stored history starts 2024-06-03; a 5-year return needs a close on or before 2021-11-20.");
    expect(calculateTrailingCagr(shortBars, 1, CAGR_OPTIONS).cagrPercent).toBeCloseTo(10, 1);
  });

  it("returns null when the nearest earlier close is too far before the start date (gap)", () => {
    const gappyBars = bars.filter((bar) => bar.date < "2025-10-20" || bar.date > "2025-11-25");
    const oneYear = calculateTrailingCagr(gappyBars, 1, CAGR_OPTIONS);
    expect(oneYear.cagrPercent).toBeNull();
    expect(oneYear.reason).toMatch(/gap in stored history/);
  });

  it("returns null with a reason when there are no candles", () => {
    expect(calculateTrailingCagr([], 1, CAGR_OPTIONS)).toMatchObject({ cagrPercent: null, reason: "No stored candles." });
  });

  it("warns only on windows that contain a suspected unadjusted split", () => {
    const splitBars = bars.map((bar) => (bar.date >= "2025-01-06" ? { ...bar, close: bar.close / 10 } : bar));
    const suspectedActions = detectSuspectedCorporateActions(splitBars, 0.4);
    expect(suspectedActions).toEqual([expect.objectContaining({ date: "2025-01-06", previousDate: "2025-01-03" })]);
    expect(suspectedActions[0].changePercent).toBeCloseTo(-90, 1);

    const options = { maxStartGapDays: 10, suspectedActions };
    expect(calculateTrailingCagr(splitBars, 1, options).warnings).toEqual([]);
    expect(calculateTrailingCagr(splitBars, 3, options).warnings).toEqual([expect.stringMatching(/2025-01-06.*unadjusted/)]);
  });
});

describe("describeCoverage", () => {
  it("notes when stored history starts after the requested date", () => {
    const coverage = describeCoverage(barsFromCloses([1, 2, 3]), "2025-01-01", "longer windows are null");
    expect(coverage).toMatchObject({ firstCandleDate: "2026-01-05", lastCandleDate: "2026-01-07", candleCount: 3 });
    expect(coverage.note).toBe("Stored history starts 2026-01-05, after the requested 2025-01-01; longer windows are null.");
    expect(describeCoverage(barsFromCloses([1, 2]), "2026-01-05").note).toBeNull();
    expect(describeCoverage([], "2026-01-01").note).toMatch(/etf_sync_candles/);
  });
});

describe("risk metrics (etf_risk)", () => {
  it("annualises the sample standard deviation of daily log returns", () => {
    const closes = Array.from({ length: 41 }, (_value, dayIndex) => (dayIndex % 2 === 0 ? 100 : 101));
    const logReturns = closes.slice(1).map((close, dayIndex) => Math.log(close / closes[dayIndex]));
    const mean = logReturns.reduce((sum, value) => sum + value, 0) / logReturns.length;
    const sampleDeviation = Math.sqrt(logReturns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (logReturns.length - 1));

    const volatility = calculateAnnualizedVolatility(barsFromCloses(closes), { tradingDaysPerYear: 252, minimumDailyReturns: 20 });
    expect(volatility.dailyReturnCount).toBe(40);
    expect(volatility.annualizedVolatilityPercent).toBeCloseTo(sampleDeviation * Math.sqrt(252) * 100, 2);
    expect(calculateAnnualizedVolatility(barsFromCloses(Array(30).fill(50)), { tradingDaysPerYear: 252, minimumDailyReturns: 20 }).annualizedVolatilityPercent).toBe(0);
  });

  it("returns null volatility with a reason when there are too few returns", () => {
    expect(calculateAnnualizedVolatility(barsFromCloses([1, 2, 3]), { tradingDaysPerYear: 252, minimumDailyReturns: 20 })).toEqual({
      annualizedVolatilityPercent: null,
      dailyReturnCount: 2,
      reason: "Needs at least 20 daily returns; 2 available.",
    });
  });

  it("finds the largest peak-to-trough fall and its recovery date", () => {
    const bars = barsFromCloses([100, 120, 90, 110, 125, 100]);
    expect(calculateMaxDrawdown(bars)).toEqual({
      maxDrawdownPercent: -25,
      peakDate: bars[1].date,
      peakClose: 120,
      troughDate: bars[2].date,
      troughClose: 90,
      recoveryDate: bars[4].date,
      reason: null,
    });
    expect(calculateMaxDrawdown(barsFromCloses([100, 120, 60])).recoveryDate).toBeNull();
    expect(calculateMaxDrawdown(barsFromCloses([1, 2, 3])).maxDrawdownPercent).toBe(0);
    expect(calculateMaxDrawdown(barsFromCloses([1])).maxDrawdownPercent).toBeNull();
  });

  it("finds the worst rolling 1-year return", () => {
    const bars = makeWeekdayBars("2023-01-02", "2025-06-30", (_dayIndex, date) => (date < "2024-03-01" ? 100 : 50));
    const worst = calculateWorstRollingReturn(bars, 1, { maxStartGapDays: 10 });
    expect(worst.worstReturnPercent).toBe(-50);
    expect(worst.endDate).toBe("2024-03-01");
    expect(worst.windowCount).toBeGreaterThan(300);
  });

  it("returns null worst rolling return with a reason when history is under a year", () => {
    const worst = calculateWorstRollingReturn(barsFromCloses([1, 2, 3]), 1, { maxStartGapDays: 10 });
    expect(worst.worstReturnPercent).toBeNull();
    expect(worst.reason).toMatch(/2026-01-05 to 2026-01-07/);
  });
});

describe("calculateAverageTradedValue (etf_liquidity)", () => {
  it("averages close x volume over the last N bars", () => {
    const bars = makeWeekdayBars("2026-01-05", "2026-01-09", (dayIndex) => 100 + dayIndex, (dayIndex) => 1000 * (dayIndex + 1));
    // Last 3 bars: 102x3000, 103x4000, 104x5000.
    expect(calculateAverageTradedValue(bars, 3)).toEqual({
      averageDailyTradedValue: Math.round((102 * 3000 + 103 * 4000 + 104 * 5000) / 3),
      tradingDaysUsed: 3,
      fromDate: "2026-01-07",
      toDate: "2026-01-09",
      reason: null,
    });
    expect(calculateAverageTradedValue(bars, 60).tradingDaysUsed).toBe(5);
    expect(calculateAverageTradedValue([], 60)).toMatchObject({ averageDailyTradedValue: null, reason: "No stored candles." });
  });
});
