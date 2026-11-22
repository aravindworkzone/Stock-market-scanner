import { beforeEach, describe, expect, it, vi } from "vitest";

/** Every external effect is mocked: no broker, no database, no network. */
const effects = vi.hoisted(() => ({
  fetchCalls: 0,
  saveCalls: 0,
  latestDateReads: 0,
  earliestDateReads: 0,
}));

vi.mock("../src/angelone/historical-candles.js", () => ({
  default: async () => {
    effects.fetchCalls++;
    throw new Error("broker must not be called in this test");
  },
}));

vi.mock("../src/candles/candles.repository.js", async (importOriginal) => {
  const originalModule = await importOriginal<typeof import("../src/candles/candles.repository.js")>();
  return {
    ...originalModule,
    getLatestCandleDates: async () => {
      effects.latestDateReads++;
      return new Map([["3045", "2026-11-10"]]);
    },
    getEarliestCandleDates: async () => {
      effects.earliestDateReads++;
      return new Map([["3045", "2024-11-18"], ["2885", "2020-01-01"]]);
    },
    saveDailyCandles: async () => {
      effects.saveCalls++;
      throw new Error("database writes must not happen in this test");
    },
  };
});

vi.mock("../src/indices/index-stock.service.js", () => ({
  default: async () => [
    { symbol: "SBIN", symboltoken: "3045", companyName: "State Bank of India", industry: "Financial Services", series: "EQ", isin: "INE062A01020" },
    { symbol: "RELIANCE", symboltoken: "2885", companyName: "Reliance Industries Ltd.", industry: "Oil Gas", series: "EQ", isin: "INE002A01018" },
  ],
}));

import { parseDailyCandleUpdateArguments, runDailyCandleUpdateCommand } from "../src/candles/run-daily-candle-update.js";

beforeEach(() => {
  effects.fetchCalls = 0;
  effects.saveCalls = 0;
  effects.latestDateReads = 0;
  effects.earliestDateReads = 0;
});

describe("parseDailyCandleUpdateArguments", () => {
  it("parses --dry-run and both index spellings", () => {
    expect(parseDailyCandleUpdateArguments([])).toEqual({ dryRun: false, indexName: "NIFTY 500", backfill: false, bootstrapDays: null });
    expect(parseDailyCandleUpdateArguments(["--dry-run", "--index", "NIFTY 50"])).toEqual({ dryRun: true, indexName: "NIFTY 50", backfill: false, bootstrapDays: null });
    expect(parseDailyCandleUpdateArguments(["--index=nifty_500"])).toEqual({ dryRun: false, indexName: "NIFTY 500", backfill: false, bootstrapDays: null });
  });

  it("rejects unknown arguments and indexes", () => {
    expect(() => parseDailyCandleUpdateArguments(["--force"])).toThrow(/Unknown argument/);
    expect(() => parseDailyCandleUpdateArguments(["--index", "BANKNIFTY"])).toThrow(/Unsupported --index/);
  });
});

describe("run-daily-candle-update --dry-run", () => {
  it("prints a plan and never calls the broker or writes the database", async () => {
    const printedLines: string[] = [];
    const consoleSpy = vi.spyOn(console, "log").mockImplementation((printedText: unknown) => {
      printedLines.push(String(printedText));
    });
    try {
      const exitCode = await runDailyCandleUpdateCommand(["--dry-run", "--index", "NIFTY 50"]);
      expect(exitCode).toBe(0);
    } finally {
      consoleSpy.mockRestore();
    }

    expect(effects.latestDateReads).toBe(1);
    expect(effects.fetchCalls).toBe(0);
    expect(effects.saveCalls).toBe(0);
    const printedSummary = JSON.parse(printedLines[0]);
    expect(printedSummary).toMatchObject({ index: "NIFTY 50", dryRun: true, totalStocks: 2, plannedCount: 2, updatedCount: 0 });
  });

  it("returns exit code 2 for bad arguments", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await runDailyCandleUpdateCommand(["--bogus"])).toBe(2);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});

describe("run-daily-candle-update --backfill --dry-run", () => {
  it("parses --backfill and --bootstrap-days and rejects out-of-range days", () => {
    expect(parseDailyCandleUpdateArguments(["--backfill", "--bootstrap-days", "1826"])).toEqual({ dryRun: false, indexName: "NIFTY 500", backfill: true, bootstrapDays: 1826 });
    expect(parseDailyCandleUpdateArguments(["--bootstrap-days=730"]).bootstrapDays).toBe(730);
    expect(() => parseDailyCandleUpdateArguments(["--bootstrap-days", "0"])).toThrow(/Invalid --bootstrap-days/);
    expect(() => parseDailyCandleUpdateArguments(["--bootstrap-days", "4000"])).toThrow(/Invalid --bootstrap-days/);
    expect(() => parseDailyCandleUpdateArguments(["--bootstrap-days", "abc"])).toThrow(/Invalid --bootstrap-days/);
  });

  it("plans backward chunks with a request estimate and never calls the broker or writes the database", async () => {
    const printedLines: string[] = [];
    const consoleSpy = vi.spyOn(console, "log").mockImplementation((printedText: unknown) => {
      printedLines.push(String(printedText));
    });
    try {
      expect(await runDailyCandleUpdateCommand(["--dry-run", "--backfill", "--bootstrap-days", "1826", "--index", "NIFTY 50"])).toBe(0);
    } finally {
      consoleSpy.mockRestore();
    }
    expect(effects.earliestDateReads).toBe(1);
    expect(effects.fetchCalls).toBe(0);
    expect(effects.saveCalls).toBe(0);
    const printedSummary = JSON.parse(printedLines[0]);
    // SBIN has history from 2024-11-18 -> needs backfill; RELIANCE from 2020-01-01 -> already deep enough.
    expect(printedSummary).toMatchObject({ dryRun: true, backfill: true, backfillPlannedCount: 1 });
    const backfillPlan = printedSummary.plans.find((plan: { direction: string }) => plan.direction === "backfill");
    expect(backfillPlan).toMatchObject({ symboltoken: "3045", earliestStoredDate: "2024-11-18", toDate: "2024-11-17" });
    expect(backfillPlan.requestRanges[0].todate).toBe("2024-11-17 15:30");
    expect(printedSummary.estimate.maximumRequests).toBe(printedSummary.plannedRequestCount);
    expect(printedSummary.estimate.candleRequestsPerSecond).toBe(0.5);
  });
});
