import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpServer, registerOptionalToolModules } from "../../server.js";
import { AppError } from "../../core/errors.js";
import { registerEtfTools, type EtfToolDependencies } from "../index.js";
import type { DailyBar } from "../etf.types.js";
import type { EtfUniverse } from "../etf-universe.js";
import { calendarDaysBetween } from "../etf-metrics.js";
import { emptyFundamentals, type EtfFundamentalsProvider } from "../etf-fundamentals.js";
import { makeEtf, makeWeekdayBars } from "./etf-fixtures.js";

/** TER, tracking error and AUM per symbol; MID150BEES has none. */
const FAKE_FUNDAMENTALS: Record<string, [number, number, number] | undefined> = {
  NIFTYBEES: [0.04, 0.02, 66345.76],
  GOLDBEES: [0.81, 0.41, 56305.71],
};

const fakeProvider: EtfFundamentalsProvider = {
  name: "Fake AMFI",
  getFundamentals: async (etfs) => ({
    provider: "Fake AMFI",
    sources: [{ dataset: "fake", fetchedAt: "2026-11-22T00:00:00.000Z", stale: false }],
    bySymbol: new Map(
      etfs.map((etf) => {
        const values = FAKE_FUNDAMENTALS[etf.symbol];
        return [
          etf.symbol,
          values === undefined
            ? emptyFundamentals(etf, "No AMFI data in the fake.")
            : {
                ...emptyFundamentals(etf, ""),
                benchmark: `${etf.underlyingIndex} TRI`,
                fundHouse: "Nippon India Mutual Fund",
                expenseRatioPercent: { value: values[0], asOf: "2026-11-19", reason: null },
                trackingErrorPercent: { value: values[1], asOf: "2026-10-30", reason: null },
                aumCrore: { value: values[2], asOf: "Q", reason: null },
              },
        ];
      }),
    ),
  }),
};

const ETF_TOOL_NAMES = [
  "etf_list", "etf_sync_candles", "etf_returns", "etf_risk", "etf_liquidity", "etf_fundamentals", "etf_compare", "etf_rank_longterm",
];

const UNIVERSE: EtfUniverse = {
  etfs: [
    makeEtf({ symbol: "GOLDBEES", symboltoken: "14428", category: "gold", assetClass: "COMMODITY", underlyingIndex: "GOLD" }),
    makeEtf({ symbol: "MID150BEES", symboltoken: "8506", category: "mid_cap", underlyingIndex: "Nifty Midcap 150" }),
    makeEtf({ symbol: "NIFTYBEES", symboltoken: "10576" }),
  ],
  unmatchedListings: [],
  listSource: { source: "network", fetchedAt: "2026-11-22T00:00:00.000Z", stale: false },
};

/** NIFTYBEES: 6 years at 10% a year; GOLDBEES: 2 years flat; MID150BEES: database error. */
const BARS_BY_TOKEN: Record<string, DailyBar[]> = {
  "10576": makeWeekdayBars("2020-11-16", "2026-11-20", (_dayIndex, date) => 100 * 1.1 ** (calendarDaysBetween("2020-11-16", date) / 365.25), () => 200_000),
  "14428": makeWeekdayBars("2024-11-18", "2026-11-20", () => 60, () => 1_000),
};

function fakeDependencies(overrides: Partial<EtfToolDependencies> = {}) {
  const loadCalls: { symboltoken: string; fromDate: string; toDate: string }[] = [];
  const syncRequests: unknown[] = [];
  const dependencies: EtfToolDependencies = {
    loadUniverse: async () => UNIVERSE,
    loadBars: async (symboltoken, fromDate, toDate) => {
      loadCalls.push({ symboltoken, fromDate, toDate });
      if (symboltoken === "8506") {
        throw new AppError("DATABASE_ERROR", "[DATABASE_ERROR] connection reset");
      }
      return (BARS_BY_TOKEN[symboltoken] ?? []).filter((bar) => bar.date >= fromDate && bar.date <= toDate);
    },
    now: () => new Date("2026-11-22T06:00:00Z"),
    syncCandles: async (request) => {
      syncRequests.push(request);
      return {
        dryRun: request.dryRun, cutoffDate: "2026-11-20", historyYears: request.historyYears, historyStartDate: "2020-11-19",
        selectedEtfCount: request.etfs.length, upToDateCount: 0, needingCandlesCount: request.etfs.length, batch: [],
        backfill: { enabled: request.backfill === true, needingBackfillCount: 0, batch: [], savedCandleCount: 0, noOlderData: [] },
        updatedCount: 0, savedCandleCount: 0, failed: [], stoppedEarly: null, remainingCount: request.etfs.length, nextStep: null,
      };
    },
    fundamentalsProvider: fakeProvider,
    ...overrides,
  };
  return { dependencies, loadCalls, syncRequests };
}

async function connect(dependencies: EtfToolDependencies): Promise<Client> {
  const server = new McpServer({ name: "etf-test", version: "1.0.0" });
  registerEtfTools(server, dependencies);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "etf-tools-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

async function callJson(client: Client, name: string, toolArguments: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: toolArguments });
  const text = (result.content as { type: string; text: string }[])[0].text;
  return { isError: result.isError === true, text, json: result.isError ? undefined : JSON.parse(text) };
}

describe("ETF tool registry", () => {
  it("registers the five etf_ tools with descriptions on every input field and honest annotations", async () => {
    const client = await connect(fakeDependencies().dependencies);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...ETF_TOOL_NAMES].sort());
    for (const tool of tools) {
      expect(tool.title).toBeTruthy();
      expect(tool.description!.length).toBeGreaterThan(100);
      for (const property of Object.values((tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>)) {
        expect(property.description).toBeTruthy();
      }
      // Only etf_sync_candles writes (to daily_candles); nothing is destructive.
      expect(tool.annotations).toMatchObject({
        readOnlyHint: tool.name !== "etf_sync_candles",
        destructiveHint: false,
        idempotentHint: true,
      });
    }
    await client.close();
  });

  it("is registered on the core server through registerOptionalToolModules, next to the unchanged core tools", async () => {
    const server = createMcpServer();
    expect(await registerOptionalToolModules(server)).toEqual(["etf"]);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "core-etf-test", version: "1.0.0" });
    await client.connect(clientTransport);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([...ETF_TOOL_NAMES, "ping", "search_instruments", "calculate_all_indicators"]));
    await client.close();
  });
});

describe("etf_list", () => {
  it("filters by category, paginates and reports counts and the list source", async () => {
    const client = await connect(fakeDependencies().dependencies);
    const all = (await callJson(client, "etf_list", { limit: 2 })).json;
    expect(all).toMatchObject({ totalEtfs: 3, matchingCount: 3, returned: 2, nextOffset: 2, category: null });
    expect(all.categoryCounts).toMatchObject({ large_cap: 1, mid_cap: 1, gold: 1, other: 0 });
    expect(all.etfListSource.stale).toBe(false);

    const gold = (await callJson(client, "etf_list", { category: "gold" })).json;
    expect(gold.etfs.map((etf: { symbol: string }) => etf.symbol)).toEqual(["GOLDBEES"]);
    expect(gold.nextOffset).toBeNull();
    await client.close();
  });

  it("returns an error result (not a crash) when the ETF list is unavailable", async () => {
    const client = await connect(
      fakeDependencies({ loadUniverse: async () => { throw new AppError("NETWORK_ERROR", "[NETWORK_ERROR] NSE down; no cached copy"); } }).dependencies,
    );
    const result = await callJson(client, "etf_list", {});
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/etf_list failed \[NETWORK_ERROR\]/);
    await client.close();
  });
});

describe("etf_sync_candles", () => {
  it("selects by symbols and category, reports unknown symbols and passes the batch settings", async () => {
    const fake = fakeDependencies();
    const client = await connect(fake.dependencies);
    const result = (await callJson(client, "etf_sync_candles", { symbols: ["niftybees", "GOLDBEES", "RELIANCE"], category: "gold", dryRun: true })).json;
    expect(result.notFound).toEqual(["RELIANCE"]);
    expect(fake.syncRequests).toEqual([
      expect.objectContaining({ historyYears: 6, maxEtfs: 20, dryRun: true, backfill: false, etfs: [expect.objectContaining({ symbol: "GOLDBEES" })] }),
    ]);

    await callJson(client, "etf_sync_candles", {});
    expect((fake.syncRequests[1] as { etfs: unknown[] }).etfs).toHaveLength(3);
    await client.close();
  });
});

describe("etf_returns", () => {
  it("returns CAGR per window, nulls with reasons for short history, and isolates per-ETF failures", async () => {
    const fake = fakeDependencies();
    const client = await connect(fake.dependencies);
    const result = (await callJson(client, "etf_returns", { symbols: ["NIFTYBEES", "GOLDBEES", "MID150BEES", "XYZ"] })).json;

    expect(result.notFound).toEqual(["XYZ"]);
    expect(result.failed).toEqual([{ symbol: "MID150BEES", reason: "[DATABASE_ERROR] connection reset" }]);
    // Reads start 5 years + the 10-day gap tolerance before today (IST).
    expect(fake.loadCalls[0]).toEqual({ symboltoken: "10576", fromDate: "2021-11-12", toDate: "2026-11-22" });

    const [nifty, gold] = result.results;
    expect(nifty.returns.map((window: { cagrPercent: number }) => window.cagrPercent)).toEqual([
      expect.closeTo(10, 1), expect.closeTo(10, 1), expect.closeTo(10, 1),
    ]);
    expect(nifty.coverage.note).toBeNull();
    expect(nifty.priceBasis).toMatchObject({ adjusted: false, suspectedCorporateActions: [] });

    expect(gold.returns[0].cagrPercent).toBe(0);
    expect(gold.returns[1]).toMatchObject({ years: 3, cagrPercent: null, reason: expect.stringMatching(/starts 2024-11-18/) });
    expect(gold.coverage.note).toMatch(/after the requested 2021-11-22/);
    await client.close();
  });
});

describe("etf_risk", () => {
  it("returns volatility, drawdown and worst rolling 1-year return over the lookback", async () => {
    const client = await connect(fakeDependencies().dependencies);
    const result = (await callJson(client, "etf_risk", { symbols: ["NIFTYBEES", "GOLDBEES"], lookbackYears: 3 })).json;
    const [nifty, gold] = result.results;
    expect(nifty.lookbackYears).toBe(3);
    // Calendar-day compounding makes Monday returns larger, so volatility is small but not zero.
    expect(nifty.annualizedVolatilityPercent).toBeGreaterThan(0);
    expect(nifty.annualizedVolatilityPercent).toBeLessThan(1);
    expect(nifty.maxDrawdown.maxDrawdownPercent).toBe(0);
    expect(nifty.worstRolling1YearReturn.worstReturnPercent).toBeCloseTo(10, 0);
    expect(gold.annualizedVolatilityPercent).toBe(0);
    expect(gold.coverage.note).toMatch(/starts 2024-11-18/);
    await client.close();
  });
});

describe("etf_liquidity", () => {
  it("passes or fails each ETF against the minimum average traded value", async () => {
    const client = await connect(fakeDependencies().dependencies);
    const result = (await callJson(client, "etf_liquidity", { symbols: ["NIFTYBEES", "GOLDBEES"], minimumAverageTradedValue: 1_000_000 })).json;
    const [nifty, gold] = result.results;
    expect(nifty).toMatchObject({ passes: true, tradingDaysUsed: 60, lookbackTradingDays: 60, lastCandleDate: "2026-11-20", note: null });
    expect(nifty.averageDailyTradedValue).toBeGreaterThan(1_000_000);
    expect(gold).toMatchObject({ passes: false, averageDailyTradedValue: 60_000, minimumAverageTradedValue: 1_000_000 });
    await client.close();
  });

  it("returns passes null with a note when no candles are stored", async () => {
    const client = await connect(fakeDependencies({ loadBars: async () => [] }).dependencies);
    const [nifty] = (await callJson(client, "etf_liquidity", { symbols: ["NIFTYBEES"] })).json.results;
    expect(nifty).toMatchObject({ passes: null, averageDailyTradedValue: null, reason: "No stored candles.", note: expect.stringMatching(/etf_sync_candles/) });
    await client.close();
  });
});

const throwingProvider: EtfFundamentalsProvider = {
  name: "Broken AMFI",
  getFundamentals: async () => {
    throw new AppError("NETWORK_ERROR", "[NETWORK_ERROR] AMFI unreachable");
  },
};

describe("etf_fundamentals", () => {
  it("returns provider values with as-of dates, nulls with reasons, and unknown symbols", async () => {
    const client = await connect(fakeDependencies().dependencies);
    const result = (await callJson(client, "etf_fundamentals", { symbols: ["NIFTYBEES", "MID150BEES", "XYZ"] })).json;
    expect(result.provider).toBe("Fake AMFI");
    expect(result.notFound).toEqual(["XYZ"]);
    expect(result.results[0]).toMatchObject({
      symbol: "NIFTYBEES",
      name: "NIFTYBEES ETF",
      indexTracked: "Nifty 50",
      expenseRatioPercent: { value: 0.04, asOf: "2026-11-19" },
      aumCrore: { value: 66345.76 },
    });
    expect(result.results[1]).toMatchObject({ symbol: "MID150BEES", trackingErrorPercent: { value: null, reason: "No AMFI data in the fake." } });
    await client.close();
  });

  it("does not fail when the provider throws: values are null with the reason", async () => {
    const client = await connect(fakeDependencies({ fundamentalsProvider: throwingProvider }).dependencies);
    const result = await callJson(client, "etf_fundamentals", { symbols: ["NIFTYBEES"] });
    expect(result.isError).toBe(false);
    expect(result.json.results[0].expenseRatioPercent.reason).toBe("Fundamentals provider Broken AMFI failed: [NETWORK_ERROR] AMFI unreachable");
    await client.close();
  });
});

describe("etf_compare", () => {
  it("returns a metric-by-ETF table, isolates load failures, and flags mismatched candle end dates", async () => {
    const client = await connect(fakeDependencies().dependencies);
    const result = (await callJson(client, "etf_compare", { symbols: ["NIFTYBEES", "GOLDBEES", "MID150BEES"] })).json;
    const row = (metric: string) => result.table.find((tableRow: { metric: string }) => tableRow.metric === metric);
    expect(result.etfs.map((etf: { symbol: string }) => etf.symbol)).toEqual(["NIFTYBEES", "GOLDBEES", "MID150BEES"]);
    expect(result.failed).toEqual([{ symbol: "MID150BEES", reason: "[DATABASE_ERROR] connection reset" }]);
    expect(row("expenseRatioPercent").values).toEqual({ NIFTYBEES: 0.04, GOLDBEES: 0.81, MID150BEES: null });
    expect(row("expenseRatioPercent").nullReasons.MID150BEES).toMatch(/could not be loaded/);
    expect(row("cagr3YearPercent").values.NIFTYBEES).toBeCloseTo(10, 1);
    expect(row("cagr3YearPercent").nullReasons.GOLDBEES).toMatch(/starts 2024-11-18/);
    expect(row("benchmark").values.NIFTYBEES).toBe("Nifty 50 TRI");
    expect(result.warnings).toEqual({ NIFTYBEES: [], GOLDBEES: [] });
    await client.close();
  });

  it("keeps the price rows when the fundamentals provider throws", async () => {
    const client = await connect(fakeDependencies({ fundamentalsProvider: throwingProvider }).dependencies);
    const result = (await callJson(client, "etf_compare", { symbols: ["NIFTYBEES", "GOLDBEES"] })).json;
    const row = (metric: string) => result.table.find((tableRow: { metric: string }) => tableRow.metric === metric);
    expect(row("expenseRatioPercent").values).toEqual({ NIFTYBEES: null, GOLDBEES: null });
    expect(row("expenseRatioPercent").nullReasons.NIFTYBEES).toMatch(/Broken AMFI failed/);
    expect(row("cagr1YearPercent").values.NIFTYBEES).toBeCloseTo(10, 1);
    await client.close();
  });

  it("is an error when fewer than 2 known ETFs are given", async () => {
    const client = await connect(fakeDependencies().dependencies);
    const result = await callJson(client, "etf_compare", { symbols: ["NIFTYBEES", "XYZ"] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Need at least 2 known ETFs; not found: XYZ/);
    await client.close();
  });
});

describe("etf_rank_longterm", () => {
  it("requires a category or symbols", async () => {
    const client = await connect(fakeDependencies().dependencies);
    const result = await callJson(client, "etf_rank_longterm", {});
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Pass a category or symbols/);
    await client.close();
  });

  it("ranks peers with every component shown and drops components only one peer has", async () => {
    const client = await connect(fakeDependencies().dependencies);
    const result = (await callJson(client, "etf_rank_longterm", { symbols: ["NIFTYBEES", "GOLDBEES", "MID150BEES"] })).json;
    expect(result.method.weights).toEqual({ expenseRatio: 0.2, trackingError: 0.15, cagr: 0.2, volatility: 0.1, maxDrawdown: 0.1, liquidity: 0.15, aum: 0.1 });
    expect(result.failed.map((failedEtf: { symbol: string }) => failedEtf.symbol)).toEqual(["MID150BEES"]);
    // Only NIFTYBEES has a 3-year CAGR, so the component is dropped and the rest rescaled over 0.8.
    // NIFTYBEES: (0.2*100 + 0.15*100 + 0.1*0 + 0.1*50 + 0.15*100 + 0.1*100) / 0.8 = 81.25; GOLDBEES: (0.1*100 + 0.1*50) / 0.8 = 18.75.
    expect(result.ranked.map((entry: { rank: number; symbol: string; score: number; weightCoverage: number }) => [entry.rank, entry.symbol, entry.score, entry.weightCoverage])).toEqual([
      [1, "NIFTYBEES", 81.25, 0.8],
      [2, "GOLDBEES", 18.75, 0.8],
    ]);
    const niftyCagr = result.ranked[0].components.find((component: { component: string }) => component.component === "cagr");
    expect(niftyCagr).toMatchObject({ rawValue: expect.closeTo(10, 1), percentileScore: null, reason: "Fewer than 2 peers have this value, so it cannot be compared." });
    expect(result.ranked[0]).toMatchObject({ name: "NIFTYBEES ETF", liquidityPasses: true, lastCandleDate: "2026-11-20", warnings: [] });
    expect(result.unranked).toEqual([]);
    await client.close();
  });

  it("lists a lone peer as unranked because nothing can be compared", async () => {
    const client = await connect(fakeDependencies().dependencies);
    const result = (await callJson(client, "etf_rank_longterm", { category: "large_cap" })).json;
    expect(result.peerSet).toEqual({ category: "large_cap", requestedSymbols: null, peerCount: 1 });
    expect(result.ranked).toEqual([]);
    expect(result.unranked[0]).toMatchObject({ symbol: "NIFTYBEES", weightCoverage: 0, reason: expect.stringMatching(/^Only 0% of the score weight has data/) });
    await client.close();
  });
});
