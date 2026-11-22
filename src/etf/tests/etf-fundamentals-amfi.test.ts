import { describe, expect, it } from "vitest";
import { AppError } from "../../core/errors.js";
import {
  AmfiFundamentalsProvider,
  latestTerRecords,
  parseFundHouseList,
  parseNavAll,
  parseTerRows,
  pickSinglePlanValue,
  previousMonthEndTradingDays,
  retryDelayMilliseconds,
  terMonthParameter,
  toAmfiDateParameter,
  type AmfiProviderDependencies,
} from "../etf-fundamentals.amfi.js";
import { loadFundamentalsSafely, type EtfFundamentalsProvider } from "../etf-fundamentals.js";
import { makeEtf } from "./etf-fixtures.js";
import { buildXlsx } from "./xlsx-fixtures.js";

const NOW = new Date("2026-11-22T06:00:00Z");

const NAV_ALL = [
  "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date",
  " ",
  "Open Ended Schemes(Other Scheme - Other  ETFs)",
  " ",
  "Nippon India Mutual Fund",
  " ",
  "140084;INF204KB14I2;-;Nippon India ETF Nifty 50 BeES;Direct Plan;;294.4732;20-Nov-2026",
  "140088;INF204KB17I5;-;Nippon India ETF Gold BeES;;;101.1;20-Nov-2026",
  "Zerodha CASE Mutual Fund",
  "150000;INF0R8F01000;INF0R8F01018;Zerodha Nifty 100 ETF;;;12.3;20-Nov-2026",
].join("\r\n");

const TER_HEADER = ["NSDL Scheme Code", "Scheme Name", "Scheme Type", "Scheme Category", "TER Date", "Regular Plan - Total TER (%)", "Direct Plan - Total TER (%)"];

function terSheet(rows: (string | number)[][]): Buffer {
  const toCell = (value: string | number, column: number, rowNumber: number) => {
    const reference = `${String.fromCharCode(65 + column)}${rowNumber}`;
    return typeof value === "number" ? `<c r="${reference}"><v>${value}</v></c>` : `<c r="${reference}" t="str"><v>${value}</v></c>`;
  };
  const rowsXml = [TER_HEADER, ...rows]
    .map((row, rowIndex) => `<row r="${rowIndex + 1}">${row.map((value, column) => toCell(value, column, rowIndex + 1)).join("")}</row>`)
    .join("");
  return buildXlsx(`<worksheet><sheetData>${rowsXml}</sheetData></worksheet>`);
}

const FUND_HOUSE_PAGE =
  'self.__next_f.push([1,"5:[\\"$\\",\\"$L19\\",null,{\\"initialMutualFunds\\":[{\\"tableId\\":\\"Table1\\",\\"mfId\\":\\"21\\",\\"mfName\\":\\"Nippon India Mutual Fund\\"},{\\"tableId\\":\\"Table2\\",\\"mfId\\":\\"77\\",\\"mfName\\":\\"Zerodha Mutual Fund\\"}]}]"])';

interface FakeAmfiOptions {
  failAum?: boolean;
  failNav?: boolean;
  emptyCurrentMonthTer?: boolean;
}

function createFakeAmfi(options: FakeAmfiOptions = {}) {
  const requestedUrls: string[] = [];
  const diskFiles = new Map<string, string>();
  const dependencies: AmfiProviderDependencies = {
    fetchText: async (url) => {
      requestedUrls.push(url);
      if (url.includes("NAVAll")) {
        if (options.failNav) throw new AppError("NETWORK_ERROR", "[NETWORK_ERROR] NAV down");
        return NAV_ALL;
      }
      if (url.includes("/otherdata/tracking-error")) return FUND_HOUSE_PAGE;
      throw new Error(`unexpected text url ${url}`);
    },
    fetchBinary: async (url) => {
      requestedUrls.push(url);
      const isCurrentMonth = url.includes("Month=11-2026");
      if (options.emptyCurrentMonthTer && isCurrentMonth) return terSheet([]);
      if (!url.includes("strCat=52")) return terSheet([]);
      // Serial 46340 = 2026-11-14, 46345 = 2026-11-19. Nippon files under Direct, Zerodha under Regular.
      return terSheet([
        ["N1", "Nippon India ETF Nifty 50 BeES", "Open Ended", "Other ETFs", 46340, 0, 0.05],
        ["N1", "Nippon India ETF Nifty 50 BeES", "Open Ended", "Other ETFs", 46345, 0, 0.04],
        ["N2", "Nippon India ETF Gold BeES", "Open Ended", "Other ETFs", 46345, 0.81, 0.79],
        ["Z1", "Zerodha Nifty 100 ETF", "Open Ended", "Other ETFs", 46345, 0.2, 0],
      ]);
    },
    fetchJson: async (url) => {
      requestedUrls.push(url);
      if (url.includes("average-aum-schemewise") && !url.includes("periodId")) {
        return { type: "periods", data: { financial_year: "April 2026 - March 2027", periods: [{ id: 1, period: "July - September 2026" }] } };
      }
      if (url.includes("average-aum-schemewise")) {
        if (options.failAum) throw new AppError("NETWORK_ERROR", "[NETWORK_ERROR] AUM timeout");
        return {
          data: [
            {
              schemes: [
                { SchemeNAVName: "Nippon India ETF Nifty 50 BeES", AMFI_Code: 140084, AverageAumForTheMonth: { ExcludingFundOfFundsDomesticButIncludingFundOfFundsOverseas: 6634575.68, FundOfFundsDomestic: 100 } },
                { SchemeNAVName: "Zerodha Nifty 100 ETF", AMFI_Code: 150000, AverageAumForTheMonth: { ExcludingFundOfFundsDomesticButIncludingFundOfFundsOverseas: 50000, FundOfFundsDomestic: null } },
              ],
            },
          ],
        };
      }
      if (url.includes("tracking-error-data?MF_ID=21")) {
        // Nippon has nothing for 30-Oct, so the provider must fall back to 30-Sep.
        return url.includes("strdt=30-sep-2026")
          ? { data: [{ Scheme_Name: "Nippon India ETF Nifty 50 BeES", Benchmark: "Nifty 50 TRI", RegularPercent: 0, DirectPercent: 0.02 }] }
          : { data: [] };
      }
      if (url.includes("tracking-error-data?MF_ID=77")) {
        return { data: [{ Scheme_Name: "Zerodha Nifty 100 ETF", Benchmark: "Nifty 100 TRI", RegularPercent: 0.11, DirectPercent: null }] };
      }
      throw new Error(`unexpected json url ${url}`);
    },
    now: () => NOW,
    readCacheFile: async (filePath) => diskFiles.get(filePath),
    writeCacheFile: async (filePath, fileContent) => {
      diskFiles.set(filePath, fileContent);
    },
    cacheDirectory: "/fake-cache",
    freshForMilliseconds: 24 * 60 * 60 * 1000,
    writeWarning: () => {},
  };
  return { provider: new AmfiFundamentalsProvider(dependencies), requestedUrls, diskFiles };
}

const NIFTYBEES = makeEtf({ symbol: "NIFTYBEES", isin: "INF204KB14I2", underlyingIndex: "Nifty 50" });
const GOLDBEES = makeEtf({ symbol: "GOLDBEES", isin: "INF204KB17I5", category: "gold", underlyingIndex: "GOLD" });
const ZERODHA = makeEtf({ symbol: "NIFTY100Z", isin: "INF0R8F01018", underlyingIndex: "Nifty 100" });
const UNKNOWN = makeEtf({ symbol: "NOTINAMFI", isin: "INF999999999" });

describe("AMFI parsers", () => {
  it("parses NAVAll with fund houses and both ISIN columns", () => {
    expect(parseNavAll(NAV_ALL)).toEqual([
      { isin: "INF204KB14I2", schemeCode: "140084", schemeName: "Nippon India ETF Nifty 50 BeES", fundHouse: "Nippon India Mutual Fund" },
      { isin: "INF204KB17I5", schemeCode: "140088", schemeName: "Nippon India ETF Gold BeES", fundHouse: "Nippon India Mutual Fund" },
      { isin: "INF0R8F01000", schemeCode: "150000", schemeName: "Zerodha Nifty 100 ETF", fundHouse: "Zerodha CASE Mutual Fund" },
      { isin: "INF0R8F01018", schemeCode: "150000", schemeName: "Zerodha Nifty 100 ETF", fundHouse: "Zerodha CASE Mutual Fund" },
    ]);
  });

  it("parses TER rows by header name and keeps the latest per scheme", () => {
    const records = parseTerRows([TER_HEADER, ["N1", "X ETF", "Open", "Cat", "46340", "0", "0.05"], ["N1", "X ETF", "Open", "Cat", "46345", "0", "0.04"], ["", "", "", "", "", "", ""]]);
    expect(records).toHaveLength(2);
    expect([...latestTerRecords(records).values()]).toEqual([{ schemeName: "X ETF", regularTerPercent: 0, directTerPercent: 0.04, terDate: "2026-11-19" }]);
    expect(() => parseTerRows([["Scheme Name"]])).toThrow(/missing columns: terDate, regular, direct/);
  });

  it("parses the fund-house list embedded in the tracking-error page", () => {
    expect(parseFundHouseList(FUND_HOUSE_PAGE)).toEqual([
      { fundHouseId: "21", name: "Nippon India Mutual Fund" },
      { fundHouseId: "77", name: "Zerodha Mutual Fund" },
    ]);
  });

  it.each([
    [0, 0.25, 0.25, null],
    [0.05, 0, 0.05, null],
    [0.05, null, 0.05, null],
    [0.3, 0.3, 0.3, null],
    [0.81, 0.79, null, "two different TER values"],
    [0, 0, null, "no non-zero TER"],
    [null, null, null, "no non-zero TER"],
  ])("single-plan rule: regular %s, direct %s -> %s", (regular, direct, expectedValue, expectedReason) => {
    const picked = pickSinglePlanValue("TER", regular, direct);
    expect(picked.value).toBe(expectedValue);
    if (expectedReason === null) {
      expect(picked.reason).toBeNull();
    } else {
      expect(picked.reason).toContain(expectedReason);
    }
  });

  it("builds month and month-end dates (weekends and holidays skipped)", () => {
    expect(terMonthParameter(NOW, 0)).toBe("11-2026");
    expect(terMonthParameter(new Date("2026-01-05T06:00:00Z"), -1)).toBe("12-2025");
    // 31-Oct-2026 is a Saturday.
    expect(previousMonthEndTradingDays(NOW, 3)).toEqual(["2026-10-30", "2026-09-30", "2026-08-31"]);
    expect(toAmfiDateParameter("2026-10-30")).toBe("30-oct-2026");
  });

  it("uses Retry-After when sent, else exponential backoff", () => {
    expect(retryDelayMilliseconds("7", 0)).toBe(7_000);
    expect(retryDelayMilliseconds(null, 0)).toBe(5_000);
    expect(retryDelayMilliseconds(null, 2)).toBe(20_000);
    expect(retryDelayMilliseconds("bogus", 1)).toBe(10_000);
  });
});

describe("AmfiFundamentalsProvider", () => {
  it("joins NAV, TER, AUM and tracking error per ETF with as-of dates", async () => {
    const amfi = createFakeAmfi();
    const result = await amfi.provider.getFundamentals([NIFTYBEES, GOLDBEES, ZERODHA, UNKNOWN]);

    expect(result.bySymbol.get("NIFTYBEES")).toEqual({
      symbol: "NIFTYBEES",
      indexTracked: "Nifty 50",
      benchmark: "Nifty 50 TRI",
      fundHouse: "Nippon India Mutual Fund",
      providerSchemeName: "Nippon India ETF Nifty 50 BeES",
      providerSchemeCode: "140084",
      expenseRatioPercent: { value: 0.04, asOf: "2026-11-19", reason: null },
      aumCrore: { value: 66346.76, asOf: "July - September 2026 (April 2026 - March 2027)", reason: null },
      trackingErrorPercent: { value: 0.02, asOf: "2026-09-30", reason: null },
    });
    // Two different non-zero TERs: ambiguous, so null with the reason. No tracking error published.
    expect(result.bySymbol.get("GOLDBEES")?.expenseRatioPercent).toMatchObject({ value: null, reason: expect.stringContaining("0.81") });
    expect(result.bySymbol.get("GOLDBEES")?.aumCrore.reason).toMatch(/scheme code 140088/);
    expect(result.bySymbol.get("GOLDBEES")?.trackingErrorPercent.reason).toMatch(/publishes no tracking error/);
    // Second ISIN column, and the "Zerodha CASE" -> "Zerodha" fund-house alias from config.
    expect(result.bySymbol.get("NIFTY100Z")).toMatchObject({
      expenseRatioPercent: { value: 0.2 },
      aumCrore: { value: 500 },
      trackingErrorPercent: { value: 0.11, asOf: "2026-10-30" },
    });
    expect(result.bySymbol.get("NOTINAMFI")?.expenseRatioPercent.reason).toMatch(/not in AMFI's NAV list/);
    expect(result.sources.every((source) => !source.stale)).toBe(true);
  });

  it("serves the second call from cache without new requests", async () => {
    const amfi = createFakeAmfi();
    await amfi.provider.getFundamentals([NIFTYBEES]);
    const requestCount = amfi.requestedUrls.length;
    expect(requestCount).toBe(1 + 9 + 2 + 1 + 2); // NAV, 9 TER files, AUM periods+data, fund houses, 2 tracking-error dates
    await amfi.provider.getFundamentals([NIFTYBEES]);
    expect(amfi.requestedUrls).toHaveLength(requestCount);
    expect([...amfi.diskFiles.keys()].some((filePath) => filePath.includes("amfi-etf-ter.json"))).toBe(true);
  });

  it("falls back to last month's TER when this month has none yet", async () => {
    const amfi = createFakeAmfi({ emptyCurrentMonthTer: true });
    const result = await amfi.provider.getFundamentals([NIFTYBEES]);
    expect(result.bySymbol.get("NIFTYBEES")?.expenseRatioPercent.value).toBe(0.04);
    expect(amfi.requestedUrls.some((url) => url.includes("Month=10-2026"))).toBe(true);
  });

  it("keeps other fields when one dataset fails", async () => {
    const result = await createFakeAmfi({ failAum: true }).provider.getFundamentals([NIFTYBEES]);
    const fundamentals = result.bySymbol.get("NIFTYBEES")!;
    expect(fundamentals.aumCrore).toEqual({ value: null, asOf: null, reason: expect.stringMatching(/AMFI average AUM unavailable.*AUM timeout/) });
    expect(fundamentals.expenseRatioPercent.value).toBe(0.04);
    expect(result.sources.find((source) => source.dataset === "average AUM")?.staleReason).toMatch(/AUM timeout/);
  });

  it("returns every field null with the reason when the NAV list is unavailable", async () => {
    const result = await createFakeAmfi({ failNav: true }).provider.getFundamentals([NIFTYBEES]);
    expect(result.bySymbol.get("NIFTYBEES")).toMatchObject({
      expenseRatioPercent: { value: null, reason: expect.stringMatching(/NAV list unavailable/) },
      trackingErrorPercent: { value: null },
    });
  });
});

describe("loadFundamentalsSafely", () => {
  it("turns a throwing provider into null values with the reason", async () => {
    const brokenProvider: EtfFundamentalsProvider = {
      name: "Broken",
      getFundamentals: async () => {
        throw new AppError("NETWORK_ERROR", "[NETWORK_ERROR] down");
      },
    };
    const result = await loadFundamentalsSafely(brokenProvider, [NIFTYBEES]);
    expect(result.bySymbol.get("NIFTYBEES")).toMatchObject({
      indexTracked: "Nifty 50",
      aumCrore: { value: null, reason: "Fundamentals provider Broken failed: [NETWORK_ERROR] down" },
    });
  });
});
