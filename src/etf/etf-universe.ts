/**
 * The ETF universe: NSE's published ETF list matched to Angel One instrument tokens.
 * The local instrument master has no instrument-type field, so it cannot tell an ETF
 * from a stock; NSE's list is the authority and the master only supplies tokens.
 */
import path from "node:path";
import { parse } from "csv-parse/sync";
import { AppError } from "../core/errors.js";
import { logger } from "../core/logger.js";
import { resolveDataDirectory } from "../config/paths.js";
import { loadInstrumentMaster } from "../instruments/instrument-load.js";
import { ConstituentCache, type ConstituentLoadResult } from "../indices/constituent-cache.js";
import { readTextFileIfPresent, writeTextFileAtomically } from "../indices/index-stock.service.js";
import type { InstrumentRecord } from "../types/instruments.js";
import { ETF_CATEGORY_RULES, ETF_CONFIG, type EtfCategoryRule } from "./etf.config.js";
import type { EtfCategory, EtfListSourceInfo, EtfRecord, NseEtfListing } from "./etf.types.js";

const MONTH_NUMBERS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

/**
 * Parses NSE's listing date ("08-Jan-02" or "08-Jan-2002") to YYYY-MM-DD.
 * Two-digit years above the current two-digit year are read as 19xx. Returns null when unparseable.
 */
export function parseNseListingDate(rawDate: string, now: Date = new Date()): string | null {
  const dateMatch = /^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/.exec(rawDate.trim());
  if (dateMatch === null) {
    return null;
  }
  const monthNumber = MONTH_NUMBERS[dateMatch[2].toLowerCase()];
  if (monthNumber === undefined) {
    return null;
  }
  let fullYear = Number(dateMatch[3]);
  if (dateMatch[3].length === 2) {
    const currentTwoDigitYear = now.getUTCFullYear() % 100;
    fullYear += fullYear > currentTwoDigitYear ? 1900 : 2000;
  }
  const isoDate = `${fullYear}-${monthNumber}-${dateMatch[1].padStart(2, "0")}`;
  const parsedDate = new Date(`${isoDate}T00:00:00.000Z`);
  return !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === isoDate ? isoDate : null;
}

/** Parses eq_etfseclist.csv. Throws if the columns this module relies on are missing. */
export function parseNseEtfListCsv(csvText: string): NseEtfListing[] {
  const csvRows = parse(csvText, { columns: true, skip_empty_lines: true, trim: true, bom: true }) as Record<string, string>[];
  const requiredColumns = ["Symbol", "Underlying Asset", "SecurityName", "DateofListing", "ISINNumber", "ETF Underlying"];
  const missingColumns = csvRows.length === 0 ? [] : requiredColumns.filter((columnName) => !(columnName in csvRows[0]));
  if (missingColumns.length > 0) {
    throw new AppError("VALIDATION_ERROR", `[VALIDATION_ERROR] NSE ETF list is missing columns: ${missingColumns.join(", ")}`);
  }
  return csvRows
    .filter((csvRow) => csvRow.Symbol)
    .map((csvRow) => ({
      symbol: csvRow.Symbol.toUpperCase(),
      securityName: csvRow.SecurityName,
      underlyingAsset: csvRow["Underlying Asset"],
      underlyingIndex: csvRow["Underlying Key"] || csvRow["Underlying Asset"],
      assetClass: csvRow["ETF Underlying"],
      listingDate: parseNseListingDate(csvRow.DateofListing),
      isin: csvRow.ISINNumber,
    }));
}

/** First matching rule wins; "other" when none match. */
export function classifyEtf(
  listing: Pick<NseEtfListing, "assetClass" | "underlyingIndex">,
  categoryRules: EtfCategoryRule[] = ETF_CATEGORY_RULES,
): EtfCategory {
  const assetClass = listing.assetClass.trim();
  const underlyingIndex = listing.underlyingIndex.trim();
  const matchingRule = categoryRules.find(
    (categoryRule) =>
      categoryRule.assetClass.test(assetClass) &&
      (categoryRule.underlyingIndex === undefined || categoryRule.underlyingIndex.test(underlyingIndex)),
  );
  return matchingRule?.category ?? "other";
}

/** Matches each NSE listing to the NSE `${symbol}-EQ` Angel One instrument. Sorted by symbol. */
export function buildEtfUniverse(
  listings: NseEtfListing[],
  instruments: InstrumentRecord[],
): { etfs: EtfRecord[]; unmatchedListings: NseEtfListing[] } {
  const nseInstrumentsBySymbol = new Map<string, InstrumentRecord>();
  for (const instrument of instruments) {
    if (instrument.exch_seg === ETF_CONFIG.exchange) {
      nseInstrumentsBySymbol.set(instrument.symbol, instrument);
    }
  }
  const etfs: EtfRecord[] = [];
  const unmatchedListings: NseEtfListing[] = [];
  for (const listing of listings) {
    const tradingSymbol = `${listing.symbol}-EQ`;
    const instrument = nseInstrumentsBySymbol.get(tradingSymbol);
    if (instrument === undefined) {
      unmatchedListings.push(listing);
      continue;
    }
    etfs.push({ ...listing, tradingSymbol, symboltoken: instrument.token, category: classifyEtf(listing) });
  }
  etfs.sort((left, right) => left.symbol.localeCompare(right.symbol));
  return { etfs, unmatchedListings };
}

/** Normalises user input like " niftybees-eq " to "NIFTYBEES". */
export function normalizeEtfSymbol(rawSymbol: string): string {
  return rawSymbol.trim().toUpperCase().replace(/-EQ$/, "");
}

/** Looks up requested symbols in the universe; unknown symbols are reported, not dropped. Duplicates are removed. */
export function resolveEtfSymbols(etfs: EtfRecord[], requestedSymbols: string[]): { found: EtfRecord[]; notFound: string[] } {
  const etfsBySymbol = new Map(etfs.map((etf) => [etf.symbol, etf]));
  const found: EtfRecord[] = [];
  const notFound: string[] = [];
  for (const requestedSymbol of new Set(requestedSymbols.map(normalizeEtfSymbol))) {
    const etf = etfsBySymbol.get(requestedSymbol);
    if (etf === undefined) {
      notFound.push(requestedSymbol);
    } else {
      found.push(etf);
    }
  }
  return { found, notFound };
}

export async function fetchNseEtfListings(csvUrl: string): Promise<NseEtfListing[]> {
  const response = await fetch(csvUrl, {
    headers: { "User-Agent": "Mozilla/5.0", Accept: "text/csv" },
    signal: AbortSignal.timeout(ETF_CONFIG.listFetchTimeoutMilliseconds),
  });
  if (!response.ok) {
    throw new AppError("NETWORK_ERROR", `[NETWORK_ERROR] NSE ETF list request failed: ${response.status} ${response.statusText}`);
  }
  return parseNseEtfListCsv(await response.text());
}

const etfListCache = new ConstituentCache<NseEtfListing>({
  fetchConstituents: fetchNseEtfListings,
  readCacheFile: readTextFileIfPresent,
  writeCacheFile: writeTextFileAtomically,
  cacheDirectory: path.join(resolveDataDirectory(), ETF_CONFIG.listCacheDirectoryName),
  freshForMilliseconds: ETF_CONFIG.listCacheHours * 60 * 60 * 1000,
  now: () => Date.now(),
  writeWarning: logger.warn,
});

export interface EtfUniverse {
  etfs: EtfRecord[];
  unmatchedListings: NseEtfListing[];
  listSource: EtfListSourceInfo;
}

export interface EtfUniverseDependencies {
  loadListings: () => Promise<ConstituentLoadResult<NseEtfListing>>;
  loadInstruments: () => Promise<InstrumentRecord[]>;
}

const defaultUniverseDependencies: EtfUniverseDependencies = {
  loadListings: () => etfListCache.load(ETF_CONFIG.listCacheName, ETF_CONFIG.listCsvUrl),
  loadInstruments: loadInstrumentMaster,
};

export async function loadEtfUniverse(dependencies: EtfUniverseDependencies = defaultUniverseDependencies): Promise<EtfUniverse> {
  const listingLoad = await dependencies.loadListings();
  const { etfs, unmatchedListings } = buildEtfUniverse(listingLoad.constituents, await dependencies.loadInstruments());
  return {
    etfs,
    unmatchedListings,
    listSource: {
      source: listingLoad.source,
      fetchedAt: listingLoad.fetchedAt,
      stale: listingLoad.stale,
      ...(listingLoad.staleReason !== undefined && { staleReason: listingLoad.staleReason }),
    },
  };
}
