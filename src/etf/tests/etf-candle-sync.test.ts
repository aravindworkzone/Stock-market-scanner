import { describe, expect, it } from "vitest";
import { AppError } from "../../core/errors.js";
import type { DailyCandleUpdateSettings } from "../../candles/daily-candle-updater.js";
import type { AngelOneCandle } from "../../types/angelone.js";
import { addCalendarDays } from "../../util/ist.js";
import { syncEtfCandles, toUpdaterStock, type EtfSyncDependencies } from "../etf-candle-sync.js";
import { makeEtf } from "./etf-fixtures.js";

// Friday 2026-11-20, 18:00 IST: that day's candle is complete.
const NOW = new Date("2026-11-20T12:30:00Z");
const CUTOFF = "2026-11-20";

const SETTINGS: DailyCandleUpdateSettings = {
  exchange: "NSE",
  dryRun: false,
  bootstrapCalendarDays: 730,
  maxCalendarDaysPerRequest: 365,
  marketCloseBufferMinutes: 30,
  maxConsecutiveRateLimitFailures: 2,
};

/** In-memory daily_candles plus a fake broker that returns one candle per weekday in the range. */
function createFakeStore(options: { failingTokens?: Map<string, AppError>; brokerHistoryStarts?: Map<string, string> } = {}) {
  const storedDates = new Map<string, Set<string>>();
  const fetchCalls: { symboltoken: string; fromdate: string; todate: string }[] = [];
  const dependencies: EtfSyncDependencies = {
    getLatestCandleDates: async (_exchange, symbolTokens) => {
      const latestDates = new Map<string, string>();
      for (const symbolToken of symbolTokens) {
        const dates = [...(storedDates.get(symbolToken) ?? [])].sort();
        if (dates.length > 0) {
          latestDates.set(symbolToken, dates[dates.length - 1]);
        }
      }
      return latestDates;
    },
    fetchDailyCandles: async (_exchange, symboltoken, fromdate, todate) => {
      fetchCalls.push({ symboltoken, fromdate, todate });
      const failure = options.failingTokens?.get(symboltoken);
      if (failure !== undefined) {
        throw failure;
      }
      const candles: AngelOneCandle[] = [];
      const brokerHistoryStart = options.brokerHistoryStarts?.get(symboltoken) ?? "1990-01-01";
      for (let date = fromdate.slice(0, 10); date <= todate.slice(0, 10); date = addCalendarDays(date, 1)) {
        if (date < brokerHistoryStart) {
          continue;
        }
        const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
        if (weekday !== 0 && weekday !== 6) {
          candles.push([`${date}T00:00:00+05:30`, 100, 101, 99, 100, 5000]);
        }
      }
      return candles;
    },
    saveDailyCandles: async (_exchange, symbolToken, _symbol, candles) => {
      const dates = storedDates.get(symbolToken) ?? new Set<string>();
      for (const candle of candles) {
        dates.add(candle[0].slice(0, 10));
      }
      storedDates.set(symbolToken, dates);
      return candles.length;
    },
    getEarliestCandleDates: async (_exchange, symbolTokens) => {
      const earliestDates = new Map<string, string>();
      for (const symbolToken of symbolTokens) {
        const dates = [...(storedDates.get(symbolToken) ?? [])].sort();
        if (dates.length > 0) {
          earliestDates.set(symbolToken, dates[0]);
        }
      }
      return earliestDates;
    },
    now: () => NOW,
    writeInfo: () => {},
    writeWarning: () => {},
  };
  return { dependencies, storedDates, fetchCalls };
}

const OLD_ETF = makeEtf({ symbol: "NIFTYBEES", symboltoken: "1", listingDate: "2002-01-08" });
const NEW_ETF = makeEtf({ symbol: "NEWETF", symboltoken: "2", listingDate: "2026-06-01" });
const OTHER_ETF = makeEtf({ symbol: "GOLDBEES", symboltoken: "3", listingDate: "2007-03-19" });

describe("toUpdaterStock", () => {
  it("bootstraps from the history start, or the listing date when the ETF is younger", () => {
    expect(toUpdaterStock(OLD_ETF, "2020-11-20").bootstrapFromDate).toBe("2020-11-20");
    expect(toUpdaterStock(NEW_ETF, "2020-11-20").bootstrapFromDate).toBe("2026-06-01");
    expect(toUpdaterStock(makeEtf({ listingDate: null }), "2020-11-20").bootstrapFromDate).toBe("2020-11-20");
    expect(toUpdaterStock(OLD_ETF, "2020-11-20").symbol).toBe("NIFTYBEES-EQ");
  });
});

describe("syncEtfCandles", () => {
  it("fetches historyYears for an old ETF in ranges of at most maxCalendarDaysPerRequest, oldest first", async () => {
    const store = createFakeStore();
    const summary = await syncEtfCandles({ etfs: [OLD_ETF], historyYears: 6, maxEtfs: 20, dryRun: false }, store.dependencies, SETTINGS);

    expect(summary.cutoffDate).toBe(CUTOFF);
    expect(summary.historyStartDate).toBe(addCalendarDays(CUTOFF, -Math.ceil(6 * 365.25)));
    expect(summary.batch).toEqual([
      expect.objectContaining({ symbol: "NIFTYBEES-EQ", lastStoredDate: null, fromDate: summary.historyStartDate, toDate: CUTOFF, requestCount: 7 }),
    ]);
    expect(store.fetchCalls).toHaveLength(7);
    expect(store.fetchCalls[0].fromdate).toBe(`${summary.historyStartDate} 00:00`);
    expect(store.fetchCalls[6].todate).toBe(`${CUTOFF} 15:30`);
    expect(summary.updatedCount).toBe(1);
    expect(summary.remainingCount).toBe(0);
    expect(summary.nextStep).toBeNull();
    expect([...store.storedDates.get("1")!].sort().at(-1)).toBe(CUTOFF);
  });

  it("starts a young ETF at its listing date, so no requests are made before it existed", async () => {
    const store = createFakeStore();
    await syncEtfCandles({ etfs: [NEW_ETF], historyYears: 6, maxEtfs: 20, dryRun: false }, store.dependencies, SETTINGS);
    expect(store.fetchCalls).toEqual([{ symboltoken: "2", fromdate: "2026-06-01 00:00", todate: `${CUTOFF} 15:30` }]);
  });

  it("processes at most maxEtfs per call and resumes with the rest on the next call", async () => {
    const store = createFakeStore();
    const request = { etfs: [OLD_ETF, NEW_ETF, OTHER_ETF], historyYears: 1, maxEtfs: 2, dryRun: false };

    const firstCall = await syncEtfCandles(request, store.dependencies, SETTINGS);
    expect(firstCall.needingCandlesCount).toBe(3);
    expect(firstCall.batch.map((item) => item.symboltoken)).toEqual(["1", "2"]);
    expect(firstCall.remainingCount).toBe(1);
    expect(firstCall.nextStep).toMatch(/again/);

    const secondCall = await syncEtfCandles(request, store.dependencies, SETTINGS);
    expect(secondCall.upToDateCount).toBe(2);
    expect(secondCall.batch.map((item) => item.symboltoken)).toEqual(["3"]);
    expect(secondCall.remainingCount).toBe(0);

    const thirdCall = await syncEtfCandles(request, store.dependencies, SETTINGS);
    expect(thirdCall.needingCandlesCount).toBe(0);
    expect(thirdCall.batch).toEqual([]);
  });

  it("extends an ETF with stored candles forward from its last stored date only", async () => {
    const store = createFakeStore();
    store.storedDates.set("1", new Set(["2026-11-17"]));
    const summary = await syncEtfCandles({ etfs: [OLD_ETF], historyYears: 6, maxEtfs: 20, dryRun: false }, store.dependencies, SETTINGS);
    expect(summary.batch[0]).toMatchObject({ lastStoredDate: "2026-11-17", fromDate: "2026-11-18", requestCount: 1 });
    expect(store.fetchCalls).toEqual([{ symboltoken: "1", fromdate: "2026-11-18 00:00", todate: `${CUTOFF} 15:30` }]);
  });

  it("dry run plans without calling the broker or saving", async () => {
    const store = createFakeStore();
    const summary = await syncEtfCandles({ etfs: [OLD_ETF, NEW_ETF], historyYears: 6, maxEtfs: 20, dryRun: true }, store.dependencies, SETTINGS);
    expect(store.fetchCalls).toEqual([]);
    expect(store.storedDates.size).toBe(0);
    expect(summary.batch).toHaveLength(2);
    expect(summary.remainingCount).toBe(2);
    expect(summary.nextStep).toMatch(/Dry run/);
  });

  it("reports failures, keeps them in remainingCount and stops after consecutive rate limits", async () => {
    const rateLimited = new AppError("RATE_LIMIT_ERROR", "[RATE_LIMIT_ERROR] Access rate exceeded");
    const store = createFakeStore({ failingTokens: new Map([["1", rateLimited], ["2", rateLimited]]) });
    const summary = await syncEtfCandles(
      { etfs: [OLD_ETF, NEW_ETF, OTHER_ETF], historyYears: 1, maxEtfs: 20, dryRun: false },
      store.dependencies,
      SETTINGS,
    );
    expect(summary.failed.map((failedEtf) => failedEtf.symboltoken)).toEqual(["1", "2"]);
    expect(summary.stoppedEarly).toMatch(/rate-limited/);
    expect(summary.updatedCount).toBe(0);
    expect(summary.remainingCount).toBe(3);
    expect(store.fetchCalls.some((fetchCall) => fetchCall.symboltoken === "3")).toBe(false);
  });
});

function seedStoredWeekdays(storedDates: Map<string, Set<string>>, symbolToken: string, fromDate: string, toDate: string): void {
  const dates = storedDates.get(symbolToken) ?? new Set<string>();
  for (let date = fromDate; date <= toDate; date = addCalendarDays(date, 1)) {
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (weekday !== 0 && weekday !== 6) {
      dates.add(date);
    }
  }
  storedDates.set(symbolToken, dates);
}

describe("syncEtfCandles backfill", () => {
  const TWO_YEAR_START = addCalendarDays(CUTOFF, -Math.ceil(2 * 365.25));

  it("is off by default: partial history counts as up to date and earliest dates are not read", async () => {
    const store = createFakeStore();
    seedStoredWeekdays(store.storedDates, "1", "2026-01-05", CUTOFF);
    let earliestReads = 0;
    const dependencies = { ...store.dependencies, getEarliestCandleDates: async () => { earliestReads++; return new Map<string, string>(); } };
    const summary = await syncEtfCandles({ etfs: [OLD_ETF], historyYears: 2, maxEtfs: 20, dryRun: false }, dependencies, SETTINGS);
    expect(summary).toMatchObject({ needingCandlesCount: 0, upToDateCount: 1, backfill: { enabled: false, needingBackfillCount: 0 } });
    expect(earliestReads).toBe(0);
    expect(store.fetchCalls).toEqual([]);
  });

  it("fetches back to historyYears newest range first, then is complete on the next call", async () => {
    const store = createFakeStore();
    seedStoredWeekdays(store.storedDates, "1", "2026-01-05", CUTOFF);
    const request = { etfs: [OLD_ETF], historyYears: 2, maxEtfs: 20, dryRun: false, backfill: true };

    const firstCall = await syncEtfCandles(request, store.dependencies, SETTINGS);
    expect(firstCall.backfill.batch).toEqual([
      { symbol: "NIFTYBEES-EQ", symboltoken: "1", earliestStoredDate: "2026-01-05", fromDate: TWO_YEAR_START, toDate: "2026-01-04", requestCount: 2 },
    ]);
    expect(store.fetchCalls.map((fetchCall) => fetchCall.todate)).toEqual(["2026-01-04 15:30", `${addCalendarDays(TWO_YEAR_START, 364)} 15:30`]);
    expect(firstCall).toMatchObject({ updatedCount: 1, remainingCount: 0, failed: [] });
    expect(firstCall.backfill.savedCandleCount).toBeGreaterThan(250);
    expect([...store.storedDates.get("1")!].sort()[0] <= addCalendarDays(TWO_YEAR_START, 3)).toBe(true);

    const secondCall = await syncEtfCandles(request, store.dependencies, SETTINGS);
    expect(secondCall).toMatchObject({ needingCandlesCount: 0, backfill: { needingBackfillCount: 0 } });
  });

  it("starts at the listing date for young ETFs and skips history already within the tolerance", async () => {
    const store = createFakeStore();
    seedStoredWeekdays(store.storedDates, "2", "2026-09-01", CUTOFF); // NEW_ETF listed 2026-06-01
    seedStoredWeekdays(store.storedDates, "3", addCalendarDays(TWO_YEAR_START, 5), CUTOFF); // within 10 days
    const summary = await syncEtfCandles(
      { etfs: [NEW_ETF, OTHER_ETF], historyYears: 2, maxEtfs: 20, dryRun: true, backfill: true },
      store.dependencies,
      SETTINGS,
    );
    expect(summary.backfill.batch).toEqual([expect.objectContaining({ symboltoken: "2", fromDate: "2026-06-01", toDate: "2026-08-31" })]);
    expect(summary.upToDateCount).toBe(1);
    expect(store.fetchCalls).toEqual([]);
  });

  it("stops an ETF when Angel One has no older candles and reports it", async () => {
    const store = createFakeStore({ brokerHistoryStarts: new Map([["1", "2025-12-01"]]) });
    seedStoredWeekdays(store.storedDates, "1", "2026-01-05", CUTOFF);
    const summary = await syncEtfCandles({ etfs: [OLD_ETF], historyYears: 2, maxEtfs: 20, dryRun: false, backfill: true }, store.dependencies, SETTINGS);
    expect(summary.backfill.noOlderData).toEqual([{ symbol: "NIFTYBEES-EQ", symboltoken: "1", noCandlesBefore: "2025-12-01" }]);
    expect(store.fetchCalls).toHaveLength(2);
    expect(summary.updatedCount).toBe(1);
  });

  it("counts an ETF needing both forward candles and backfill once against maxEtfs", async () => {
    const store = createFakeStore();
    seedStoredWeekdays(store.storedDates, "1", "2026-01-05", "2026-11-13"); // stale and short
    seedStoredWeekdays(store.storedDates, "3", "2026-01-05", "2026-11-13");
    const summary = await syncEtfCandles(
      { etfs: [OLD_ETF, OTHER_ETF], historyYears: 2, maxEtfs: 1, dryRun: false, backfill: true },
      store.dependencies,
      SETTINGS,
    );
    expect(summary.needingCandlesCount).toBe(2);
    expect(summary.batch.map((item) => item.symboltoken)).toEqual(["1"]);
    expect(summary.backfill.batch.map((item) => item.symboltoken)).toEqual(["1"]);
    expect(summary).toMatchObject({ updatedCount: 1, remainingCount: 1 });
    expect([...store.storedDates.get("1")!].sort().at(-1)).toBe(CUTOFF);
    expect(store.fetchCalls.some((fetchCall) => fetchCall.symboltoken === "3")).toBe(false);
  });

  it("reports backfill failures with a [backfill] prefix and keeps them remaining", async () => {
    const store = createFakeStore({ failingTokens: new Map([["1", new AppError("BROKER_API_ERROR", "[BROKER_API_ERROR] bad gateway")]]) });
    seedStoredWeekdays(store.storedDates, "1", "2026-01-05", CUTOFF);
    const summary = await syncEtfCandles({ etfs: [OLD_ETF], historyYears: 2, maxEtfs: 20, dryRun: false, backfill: true }, store.dependencies, SETTINGS);
    expect(summary.failed).toEqual([{ symbol: "NIFTYBEES-EQ", symboltoken: "1", reason: "[backfill] [BROKER_API_ERROR] bad gateway" }]);
    expect(summary).toMatchObject({ updatedCount: 0, remainingCount: 1 });
  });
});
