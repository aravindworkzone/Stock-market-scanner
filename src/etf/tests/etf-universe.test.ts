import { describe, expect, it } from "vitest";
import {
  buildEtfUniverse,
  classifyEtf,
  normalizeEtfSymbol,
  parseNseEtfListCsv,
  parseNseListingDate,
  resolveEtfSymbols,
} from "../etf-universe.js";
import { NSE_ETF_CSV_SAMPLE, makeEtf } from "./etf-fixtures.js";

describe("parseNseListingDate", () => {
  const now = new Date("2026-11-22T00:00:00Z");

  it("parses NSE's dd-MMM-yy and dd-MMM-yyyy dates", () => {
    expect(parseNseListingDate("08-Jan-02", now)).toBe("2002-01-08");
    expect(parseNseListingDate("6-Mar-2003", now)).toBe("2003-03-06");
    expect(parseNseListingDate("15-Dec-25", now)).toBe("2025-12-15");
  });

  it("reads two-digit years after the current year as 19xx", () => {
    expect(parseNseListingDate("01-Feb-99", now)).toBe("1999-02-01");
  });

  it("returns null for unparseable or impossible dates instead of guessing", () => {
    expect(parseNseListingDate("", now)).toBeNull();
    expect(parseNseListingDate("2002-01-08", now)).toBeNull();
    expect(parseNseListingDate("31-Feb-24", now)).toBeNull();
    expect(parseNseListingDate("08-Foo-02", now)).toBeNull();
  });
});

describe("parseNseEtfListCsv", () => {
  it("maps NSE columns, including the BOM and the Underlying Key fallback", () => {
    const listings = parseNseEtfListCsv(`﻿${NSE_ETF_CSV_SAMPLE}`);
    expect(listings).toHaveLength(5);
    expect(listings[0]).toEqual({
      symbol: "NIFTYBEES",
      securityName: "NIPINDETFNIFTYBEES",
      underlyingAsset: "Nifty 50",
      underlyingIndex: "Nifty 50",
      assetClass: "EQUITY",
      listingDate: "2002-01-08",
      isin: "INF204KB14I2",
    });
    // Blank "Underlying Key" falls back to "Underlying Asset".
    expect(listings.find((listing) => listing.symbol === "NOKEYETF")?.underlyingIndex).toBe("Nifty Midcap 150");
  });

  it("throws when a required column is missing", () => {
    expect(() => parseNseEtfListCsv("Symbol,SecurityName\nNIFTYBEES,X\n")).toThrow(/missing columns/);
  });
});

describe("classifyEtf", () => {
  const cases: [assetClass: string, underlyingIndex: string, expected: string][] = [
    ["EQUITY", "Nifty 50", "large_cap"],
    ["EQUITY", "BSE SENSEX", "large_cap"],
    ["EQUITY", "Nifty Next 50", "large_cap"],
    ["EQUITY", "Nifty Midcap 150", "mid_cap"],
    ["EQUITY", "BSE Midcap Select", "mid_cap"],
    ["EQUITY", "Nifty Smallcap 250", "small_cap"],
    ["EQUITY", "Nifty Smallcap100", "small_cap"],
    ["EQUITY", "Nifty 500", "broad_market"],
    ["EQUITY", "Nifty LargeMidcap 250", "broad_market"],
    ["EQUITY", "MSCI India", "broad_market"],
    ["EQUITY", "Nifty Midcap 150 Momentum 50", "smart_beta"],
    ["EQUITY", "Nifty 100 Low Volatility 30", "smart_beta"],
    ["EQUITY", "Nifty 50 Equal Weight", "smart_beta"],
    ["EQUITY", "Nifty Bank", "sector_thematic"],
    ["EQUITY", "NIFTY IT", "sector_thematic"],
    ["EQUITY", "Nifty 500 Healthcare", "sector_thematic"],
    ["EQUITY", "BSE MidSmall Private Banks", "sector_thematic"],
    ["COMMODITY", "GOLD", "gold"],
    ["COMMODITY", "SILVER", "silver"],
    ["DEBT", "Overnight ETFs and Liquid ETF", "liquid"],
    ["DEBT", "GSECS/GILT", "debt"],
    ["DEBT", "Bond", "debt"],
    ["GLOBAL INDICES", "GLOBAL INDICES", "international"],
    ["Hybrid", "Equity/Debt", "hybrid"],
    ["EQUITY", "Some Brand New Index", "other"],
    ["CRYPTO", "Bitcoin", "other"],
  ];

  it.each(cases)("%s / %s -> %s", (assetClass, underlyingIndex, expected) => {
    expect(classifyEtf({ assetClass, underlyingIndex })).toBe(expected);
  });
});

describe("buildEtfUniverse", () => {
  const listings = parseNseEtfListCsv(NSE_ETF_CSV_SAMPLE);
  const instruments = [
    { token: "10576", symbol: "NIFTYBEES-EQ", name: "NIFTYBEES", exch_seg: "NSE" },
    { token: "14428", symbol: "GOLDBEES-EQ", name: "GOLDBEES", exch_seg: "NSE" },
    { token: "8506", symbol: "MID150BEES-EQ", name: "MID150BEES", exch_seg: "NSE" },
    { token: "590000", symbol: "LIQUIDBEES", name: "LIQUIDBEES", exch_seg: "BSE" },
    { token: "99999", symbol: "NOKEYETF-BE", name: "NOKEYETF", exch_seg: "NSE" },
  ];

  it("matches NSE -EQ instruments, classifies, sorts by symbol and reports unmatched listings", () => {
    const { etfs, unmatchedListings } = buildEtfUniverse(listings, instruments);
    expect(etfs.map((etf) => [etf.symbol, etf.tradingSymbol, etf.symboltoken, etf.category])).toEqual([
      ["GOLDBEES", "GOLDBEES-EQ", "14428", "gold"],
      ["MID150BEES", "MID150BEES-EQ", "8506", "mid_cap"],
      ["NIFTYBEES", "NIFTYBEES-EQ", "10576", "large_cap"],
    ]);
    // LIQUIDBEES only exists on BSE; NOKEYETF only in the BE series.
    expect(unmatchedListings.map((listing) => listing.symbol).sort()).toEqual(["LIQUIDBEES", "NOKEYETF"]);
  });
});

describe("resolveEtfSymbols", () => {
  const etfs = [makeEtf({ symbol: "NIFTYBEES" }), makeEtf({ symbol: "GOLDBEES", symboltoken: "14428" })];

  it("normalises case, whitespace and the -EQ suffix", () => {
    expect(normalizeEtfSymbol(" niftybees-eq ")).toBe("NIFTYBEES");
  });

  it("reports unknown symbols and removes duplicates", () => {
    const { found, notFound } = resolveEtfSymbols(etfs, ["niftybees", "NIFTYBEES-EQ", "RELIANCE", "GOLDBEES"]);
    expect(found.map((etf) => etf.symbol)).toEqual(["NIFTYBEES", "GOLDBEES"]);
    expect(notFound).toEqual(["RELIANCE"]);
  });
});
