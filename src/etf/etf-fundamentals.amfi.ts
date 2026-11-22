/**
 * AMFI implementation of EtfFundamentalsProvider (free, public data from amfiindia.com).
 *
 * Join chain per ETF:
 *   NSE ISIN --NAVAll.txt--> AMFI scheme code, scheme name, fund house
 *   scheme name --TER Excel download (ETF categories)--> expense ratio
 *   scheme code --scheme-wise average AUM--> AUM (latest quarterly average)
 *   fund house --fund-house list--> AMFI fund-house id
 *   fund-house id + scheme name --tracking error API (latest month-end)--> tracking error, benchmark
 *
 * Each dataset is cached through the shared ConstituentCache (memory + disk, stale fallback).
 * Names are matched exactly after normalising case and punctuation; there is no fuzzy matching.
 * Requests are sequential per dataset (AMFI rate-limits bursts with HTTP 429).
 */
import path from "node:path";
import { z } from "zod";
import { AppError, toAppError } from "../core/errors.js";
import { logger } from "../core/logger.js";
import { resolveDataDirectory } from "../config/paths.js";
import { ConstituentCache, type ConstituentLoadResult } from "../indices/constituent-cache.js";
import { readTextFileIfPresent, writeTextFileAtomically } from "../indices/index-stock.service.js";
import tradingDay from "../util/tradingDay.js";
import { istDateString } from "../util/ist.js";
import { TokenBucketRateLimiter, computeBackoffDelayMilliseconds } from "../angelone/rate-limiter.js";
import { ETF_CONFIG } from "./etf.config.js";
import type { EtfRecord } from "./etf.types.js";
import {
  emptyFundamentals,
  unavailableValue,
  type EtfFundamentals,
  type EtfFundamentalsProvider,
  type EtfFundamentalsResult,
  type FundamentalValue,
  type FundamentalsSourceInfo,
} from "./etf-fundamentals.js";
import { excelSerialToIsoDate, readFirstSheetRows } from "./xlsx-sheet-reader.js";

const MONTH_ABBREVIATIONS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// ---------- records ----------

export interface AmfiNavScheme {
  isin: string;
  schemeCode: string;
  schemeName: string;
  fundHouse: string;
}

export interface AmfiTerRecord {
  schemeName: string;
  regularTerPercent: number | null;
  directTerPercent: number | null;
  /** YYYY-MM-DD of the TER row. */
  terDate: string;
}

export interface AmfiAumRecord {
  schemeCode: string;
  schemeName: string;
  /** Total average AUM in rupees lakh (excluding plus including domestic fund-of-funds holdings). */
  averageAumLakh: number;
  period: string;
}

export interface AmfiFundHouse {
  fundHouseId: string;
  name: string;
}

export interface AmfiTrackingErrorRecord {
  schemeName: string;
  benchmark: string | null;
  regularPercent: number | null;
  directPercent: number | null;
  /** YYYY-MM-DD the tracking error was published for. */
  date: string;
}

// ---------- pure helpers ----------

export function normalizeSchemeName(schemeName: string): string {
  return schemeName.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Error text with its code tag exactly once. */
export function describeError(error: unknown): string {
  const appError = toAppError(error);
  return appError.message.startsWith(`[${appError.code}]`) ? appError.message : `[${appError.code}] ${appError.message}`;
}

/**
 * Parses AMFI NAVAll.txt ("Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;...").
 * Fund-house names are the single-field lines ending in "Mutual Fund" that precede their schemes.
 */
export function parseNavAll(navAllText: string): AmfiNavScheme[] {
  const schemes: AmfiNavScheme[] = [];
  let fundHouse = "";
  for (const rawLine of navAllText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const fields = line.split(";");
    if (fields.length >= 6 && /^\d+$/.test(fields[0])) {
      for (const isin of [fields[1].trim(), fields[2].trim()]) {
        if (/^INF[A-Z0-9]{9}$/.test(isin)) {
          schemes.push({ isin, schemeCode: fields[0], schemeName: fields[3].trim(), fundHouse });
        }
      }
    } else if (fields.length === 1 && /mutual fund$/i.test(line)) {
      fundHouse = line;
    }
  }
  return schemes;
}

/** Parses AMFI's TER Excel download (header row + one row per scheme per day). Throws if required columns are missing. */
export function parseTerRows(rows: string[][]): AmfiTerRecord[] {
  const header = rows[0] ?? [];
  const findColumn = (title: string): number => header.findIndex((cellText) => cellText.trim().toLowerCase() === title.toLowerCase());
  const columns = {
    schemeName: findColumn("Scheme Name"),
    terDate: findColumn("TER Date"),
    regular: findColumn("Regular Plan - Total TER (%)"),
    direct: findColumn("Direct Plan - Total TER (%)"),
  };
  const missingColumns = Object.entries(columns).filter(([, columnIndex]) => columnIndex === -1).map(([columnName]) => columnName);
  if (missingColumns.length > 0) {
    throw new AppError("VALIDATION_ERROR", `[VALIDATION_ERROR] AMFI TER file is missing columns: ${missingColumns.join(", ")}.`);
  }
  return rows.slice(1)
    .filter((row) => row[columns.schemeName]?.trim() && /^\d+(\.\d+)?$/.test(row[columns.terDate] ?? ""))
    .map((row) => ({
      schemeName: row[columns.schemeName].trim(),
      regularTerPercent: toNumberOrNull(row[columns.regular]),
      directTerPercent: toNumberOrNull(row[columns.direct]),
      terDate: excelSerialToIsoDate(Number(row[columns.terDate])),
    }));
}

/** Fund-house ids embedded in the tracking-error page ("mfId":"21","mfName":"Nippon India Mutual Fund"). */
export function parseFundHouseList(pageHtml: string): AmfiFundHouse[] {
  const unescapedHtml = pageHtml.replace(/\\"/g, '"').replace(/\\u0026/g, "&");
  const fundHouses = new Map<string, AmfiFundHouse>();
  for (const fundHouseMatch of unescapedHtml.matchAll(/"mfId":"?(\d+)"?,"mfName":"([^"]+)"/g)) {
    fundHouses.set(fundHouseMatch[1], { fundHouseId: fundHouseMatch[1], name: fundHouseMatch[2] });
  }
  return [...fundHouses.values()];
}

function toNumberOrNull(rawValue: unknown): number | null {
  if (rawValue === null || rawValue === undefined || rawValue === "") {
    return null;
  }
  const numericValue = Number(rawValue);
  return Number.isFinite(numericValue) ? numericValue : null;
}

/**
 * An ETF has one plan, but AMCs file its TER and tracking error under either the regular or the
 * direct column, leaving the other at 0 or empty. Use the single non-zero value; two different
 * non-zero values are ambiguous, and all-zero means not reported: both return null with the reason.
 */
export function pickSinglePlanValue(
  label: string,
  regularPercent: number | null,
  directPercent: number | null,
): { value: number | null; reason: string | null } {
  const nonZeroValues = [regularPercent, directPercent].filter((percent): percent is number => percent !== null && percent > 0);
  if (nonZeroValues.length === 1 || (nonZeroValues.length === 2 && nonZeroValues[0] === nonZeroValues[1])) {
    return { value: nonZeroValues[0], reason: null };
  }
  if (nonZeroValues.length === 2) {
    return { value: null, reason: `AMFI reports two different ${label} values (regular ${regularPercent}%, direct ${directPercent}%); an ETF has one plan.` };
  }
  return { value: null, reason: `AMFI reports no non-zero ${label} for this ETF.` };
}

/** Keeps the latest-dated TER row per scheme (by normalised name). */
export function latestTerRecords(terRecords: AmfiTerRecord[]): Map<string, AmfiTerRecord> {
  const latestByName = new Map<string, AmfiTerRecord>();
  for (const terRecord of terRecords) {
    const nameKey = normalizeSchemeName(terRecord.schemeName);
    const previousRecord = latestByName.get(nameKey);
    if (previousRecord === undefined || terRecord.terDate > previousRecord.terDate) {
      latestByName.set(nameKey, terRecord);
    }
  }
  return latestByName;
}

/** "MM-YYYY" for the IST month of `moment`, shifted by `monthOffset`. */
export function terMonthParameter(moment: Date, monthOffset: number): string {
  const [year, month] = istDateString(moment).split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1 + monthOffset, 1));
  return `${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${shifted.getUTCFullYear()}`;
}

/** Last NSE trading day of each of the `monthCount` months before `moment`'s IST month, newest first, as YYYY-MM-DD. */
export function previousMonthEndTradingDays(moment: Date, monthCount: number): string[] {
  const [year, month] = istDateString(moment).split("-").map(Number);
  const monthEnds: string[] = [];
  for (let monthsBack = 1; monthsBack <= monthCount; monthsBack++) {
    const lastCalendarDay = new Date(Date.UTC(year, month - monthsBack, 0)).toISOString().slice(0, 10);
    monthEnds.push(tradingDay(lastCalendarDay, "backward", 1)[0]);
  }
  return monthEnds;
}

/** 2026-10-30 -> "30-oct-2026" (the tracking error API's date format). */
export function toAmfiDateParameter(isoDate: string): string {
  const [year, month, day] = isoDate.split("-");
  return `${day}-${MONTH_ABBREVIATIONS[Number(month) - 1]}-${year}`;
}

// ---------- API response schemas ----------

const aumPeriodsResponseSchema = z.object({
  data: z.object({ financial_year: z.string(), periods: z.array(z.object({ id: z.number(), period: z.string() })) }),
});

const aumDataResponseSchema = z.object({
  data: z.array(
    z.object({
      schemes: z.array(
        z.object({
          SchemeNAVName: z.string(),
          AMFI_Code: z.union([z.number(), z.string()]),
          AverageAumForTheMonth: z.object({
            ExcludingFundOfFundsDomesticButIncludingFundOfFundsOverseas: z.number().nullable(),
            FundOfFundsDomestic: z.number().nullable(),
          }),
        }),
      ),
    }),
  ),
});

const trackingErrorResponseSchema = z.object({
  data: z.array(
    z.object({
      Scheme_Name: z.string(),
      Benchmark: z.string().nullable().optional(),
      RegularPercent: z.number().nullable().optional(),
      DirectPercent: z.number().nullable().optional(),
    }),
  ),
});

function parseResponse<TSchema extends z.ZodType>(schema: TSchema, body: unknown, dataset: string): z.infer<TSchema> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new AppError("VALIDATION_ERROR", `[VALIDATION_ERROR] AMFI ${dataset} response has an unexpected structure.`);
  }
  return parsed.data;
}

// ---------- provider ----------

export interface AmfiProviderDependencies {
  fetchText: (url: string) => Promise<string>;
  fetchJson: (url: string) => Promise<unknown>;
  fetchBinary: (url: string) => Promise<Buffer>;
  now: () => Date;
  readCacheFile: (filePath: string) => Promise<string | undefined>;
  writeCacheFile: (filePath: string, fileContent: string) => Promise<void>;
  cacheDirectory: string;
  freshForMilliseconds: number;
  writeWarning: (message: string) => void;
}

const AMFI_RATE_LIMIT_BUCKET = "amfi";

/** Shared pace for every AMFI request (the shared token bucket, separate from the broker's). */
const amfiRateLimiter = new TokenBucketRateLimiter({
  now: () => Date.now(),
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  defaultSettings: ETF_CONFIG.amfi.rateLimit,
});

/** Delay before retrying after HTTP 429: the Retry-After seconds when sent, else exponential backoff. */
export function retryDelayMilliseconds(retryAfterHeader: string | null, retryIndex: number): number {
  const retryAfterSeconds = Number(retryAfterHeader);
  return retryAfterHeader !== null && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? Math.min(retryAfterSeconds * 1000, ETF_CONFIG.amfi.backoff.maxDelayMilliseconds)
    : computeBackoffDelayMilliseconds(retryIndex, ETF_CONFIG.amfi.backoff);
}

async function fetchFromAmfi(url: string): Promise<Response> {
  for (let retryIndex = 0; ; retryIndex++) {
    await amfiRateLimiter.acquire(AMFI_RATE_LIMIT_BUCKET);
    const response = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(ETF_CONFIG.amfi.fetchTimeoutMilliseconds),
    });
    if (response.ok) {
      return response;
    }
    if (response.status === 429 && retryIndex < ETF_CONFIG.amfi.backoff.maxRetries) {
      amfiRateLimiter.penalize(AMFI_RATE_LIMIT_BUCKET, retryDelayMilliseconds(response.headers.get("retry-after"), retryIndex));
      continue;
    }
    const errorCode = response.status === 429 ? "RATE_LIMIT_ERROR" : "NETWORK_ERROR";
    throw new AppError(errorCode, `[${errorCode}] AMFI request failed: ${response.status} ${response.statusText} (${new URL(url).pathname})`);
  }
}

export const defaultAmfiDependencies: AmfiProviderDependencies = {
  fetchText: async (url) => (await fetchFromAmfi(url)).text(),
  fetchJson: async (url) => (await fetchFromAmfi(url)).json(),
  fetchBinary: async (url) => Buffer.from(await (await fetchFromAmfi(url)).arrayBuffer()),
  now: () => new Date(),
  readCacheFile: readTextFileIfPresent,
  writeCacheFile: writeTextFileAtomically,
  cacheDirectory: path.join(resolveDataDirectory(), ETF_CONFIG.amfi.cacheDirectoryName),
  freshForMilliseconds: ETF_CONFIG.amfi.cacheHours * 60 * 60 * 1000,
  writeWarning: logger.warn,
};

interface DatasetLoad<TRecord> {
  records: TRecord[];
  failure: string | null;
}

export class AmfiFundamentalsProvider implements EtfFundamentalsProvider {
  readonly name = "AMFI (amfiindia.com)";
  private readonly navCache: ConstituentCache<AmfiNavScheme>;
  private readonly terCache: ConstituentCache<AmfiTerRecord>;
  private readonly aumCache: ConstituentCache<AmfiAumRecord>;
  private readonly fundHouseCache: ConstituentCache<AmfiFundHouse>;
  private readonly trackingErrorCache: ConstituentCache<AmfiTrackingErrorRecord>;

  constructor(private readonly dependencies: AmfiProviderDependencies = defaultAmfiDependencies) {
    const cacheSettings = {
      readCacheFile: dependencies.readCacheFile,
      writeCacheFile: dependencies.writeCacheFile,
      cacheDirectory: dependencies.cacheDirectory,
      freshForMilliseconds: dependencies.freshForMilliseconds,
      now: () => dependencies.now().getTime(),
      writeWarning: dependencies.writeWarning,
    };
    this.navCache = new ConstituentCache({ ...cacheSettings, fetchConstituents: async (url) => parseNavAll(await dependencies.fetchText(url)) });
    this.terCache = new ConstituentCache({ ...cacheSettings, fetchConstituents: () => this.fetchLatestTerRecords() });
    this.aumCache = new ConstituentCache({ ...cacheSettings, fetchConstituents: () => this.fetchLatestAumRecords() });
    this.fundHouseCache = new ConstituentCache({ ...cacheSettings, fetchConstituents: async (url) => parseFundHouseList(await dependencies.fetchText(url)) });
    this.trackingErrorCache = new ConstituentCache({ ...cacheSettings, fetchConstituents: (fundHouseId) => this.fetchTrackingErrors(fundHouseId) });
  }

  /** Latest TER per ETF scheme from the Excel download of each ETF category, this month (else last month). */
  private async fetchLatestTerRecords(): Promise<AmfiTerRecord[]> {
    for (const monthOffset of [0, -1]) {
      const month = terMonthParameter(this.dependencies.now(), monthOffset);
      const terRecords: AmfiTerRecord[] = [];
      for (const categoryId of ETF_CONFIG.amfi.terCategoryIds) {
        const xlsxFile = await this.dependencies.fetchBinary(
          `${ETF_CONFIG.amfi.baseUrl}/api/populate-te-rdata-revised?MF_ID=All&Month=${month}&strCat=${categoryId}&strType=1&excel=true`,
        );
        terRecords.push(...parseTerRows(readFirstSheetRows(xlsxFile)));
      }
      if (terRecords.length > 0) {
        return [...latestTerRecords(terRecords).values()];
      }
    }
    throw new AppError("NO_DATA", "[NO_DATA] AMFI published no ETF TER rows for this month or the previous one.");
  }

  /** Scheme-wise average AUM for the latest published quarter (current financial year, else the previous one). */
  private async fetchLatestAumRecords(): Promise<AmfiAumRecord[]> {
    for (const financialYearId of [1, 2]) {
      const periodsBody = parseResponse(
        aumPeriodsResponseSchema,
        await this.dependencies.fetchJson(`${ETF_CONFIG.amfi.baseUrl}/api/average-aum-schemewise?fyId=${financialYearId}&strType=Categorywise&MF_ID=0`),
        "AUM periods",
      );
      const latestPeriod = periodsBody.data.periods[0];
      if (latestPeriod === undefined) {
        continue;
      }
      const dataBody = parseResponse(
        aumDataResponseSchema,
        await this.dependencies.fetchJson(
          `${ETF_CONFIG.amfi.baseUrl}/api/average-aum-schemewise?fyId=${financialYearId}&periodId=${latestPeriod.id}&strType=Categorywise&MF_ID=0`,
        ),
        "AUM",
      );
      return dataBody.data.flatMap((group) =>
        group.schemes.map((scheme) => ({
          schemeCode: String(scheme.AMFI_Code),
          schemeName: scheme.SchemeNAVName,
          averageAumLakh:
            (scheme.AverageAumForTheMonth.ExcludingFundOfFundsDomesticButIncludingFundOfFundsOverseas ?? 0) +
            (scheme.AverageAumForTheMonth.FundOfFundsDomestic ?? 0),
          period: `${latestPeriod.period} (${periodsBody.data.financial_year})`,
        })),
      );
    }
    throw new AppError("NO_DATA", "[NO_DATA] AMFI has no published average AUM period.");
  }

  /** Tracking errors for one fund house at the latest month-end that has data. */
  private async fetchTrackingErrors(fundHouseId: string): Promise<AmfiTrackingErrorRecord[]> {
    const triedDates = previousMonthEndTradingDays(this.dependencies.now(), ETF_CONFIG.amfi.trackingErrorMonthsToTry);
    for (const monthEndDate of triedDates) {
      const body = parseResponse(
        trackingErrorResponseSchema,
        await this.dependencies.fetchJson(
          `${ETF_CONFIG.amfi.baseUrl}/api/tracking-error-data?MF_ID=${fundHouseId}&strdt=${toAmfiDateParameter(monthEndDate)}`,
        ),
        "tracking error",
      );
      if (body.data.length > 0) {
        return body.data.map((row) => ({
          schemeName: row.Scheme_Name,
          benchmark: row.Benchmark ?? null,
          regularPercent: row.RegularPercent ?? null,
          directPercent: row.DirectPercent ?? null,
          date: monthEndDate,
        }));
      }
    }
    throw new AppError("NO_DATA", `[NO_DATA] AMFI has no tracking error for fund house ${fundHouseId} on ${triedDates.join(", ")}.`);
  }

  async getFundamentals(etfs: EtfRecord[]): Promise<EtfFundamentalsResult> {
    const sources: FundamentalsSourceInfo[] = [];
    const loadDataset = async <TRecord>(dataset: string, cache: ConstituentCache<TRecord>, cacheKey: string, url: string): Promise<DatasetLoad<TRecord>> => {
      try {
        const loadResult: ConstituentLoadResult<TRecord> = await cache.load(cacheKey, url);
        sources.push({
          dataset,
          fetchedAt: loadResult.fetchedAt,
          stale: loadResult.stale,
          ...(loadResult.staleReason !== undefined && { staleReason: loadResult.staleReason }),
        });
        return { records: loadResult.constituents, failure: null };
      } catch (error: unknown) {
        const failure = `AMFI ${dataset} unavailable: ${describeError(error)}`;
        sources.push({ dataset, fetchedAt: null, stale: false, staleReason: failure });
        return { records: [], failure };
      }
    };

    // Different endpoints, one request in flight each.
    const [nav, ter, aum, fundHouses] = await Promise.all([
      loadDataset("NAV list", this.navCache, "AMFI NAVALL", ETF_CONFIG.amfi.navAllUrl),
      loadDataset("TER", this.terCache, "AMFI ETF TER", `${ETF_CONFIG.amfi.baseUrl}/api/populate-te-rdata-revised`),
      loadDataset("average AUM", this.aumCache, "AMFI ETF AUM", `${ETF_CONFIG.amfi.baseUrl}/api/average-aum-schemewise`),
      loadDataset("fund-house list", this.fundHouseCache, "AMFI FUND HOUSES", `${ETF_CONFIG.amfi.baseUrl}/otherdata/tracking-error`),
    ]);
    if (nav.failure !== null) {
      return { provider: this.name, bySymbol: new Map(etfs.map((etf) => [etf.symbol, emptyFundamentals(etf, nav.failure!)])), sources };
    }

    const navByIsin = new Map(nav.records.map((scheme) => [scheme.isin, scheme]));
    const terByName = new Map(ter.records.map((terRecord) => [normalizeSchemeName(terRecord.schemeName), terRecord]));
    const aumByCode = new Map(aum.records.map((aumRecord) => [aumRecord.schemeCode, aumRecord]));
    const fundHouseIdByName = new Map(fundHouses.records.map((fundHouse) => [normalizeSchemeName(fundHouse.name), fundHouse.fundHouseId]));

    // Tracking error is per fund house: load each needed house once, sequentially.
    const trackingErrorsByFundHouse = new Map<string, { byName: Map<string, AmfiTrackingErrorRecord>; failure: string | null }>();
    const bySymbol = new Map<string, EtfFundamentals>();
    for (const etf of etfs) {
      const scheme = navByIsin.get(etf.isin);
      if (scheme === undefined) {
        bySymbol.set(etf.symbol, emptyFundamentals(etf, `ISIN ${etf.isin} is not in AMFI's NAV list, so the scheme cannot be identified.`));
        continue;
      }
      const nameKey = normalizeSchemeName(scheme.schemeName);

      const terRecord = terByName.get(nameKey);
      let expenseRatio: FundamentalValue;
      if (ter.failure !== null) {
        expenseRatio = unavailableValue(ter.failure);
      } else if (terRecord === undefined) {
        expenseRatio = unavailableValue(`No AMFI TER row named "${scheme.schemeName}" in the ETF categories.`);
      } else {
        const picked = pickSinglePlanValue("TER", terRecord.regularTerPercent, terRecord.directTerPercent);
        expenseRatio = { value: picked.value, asOf: terRecord.terDate, reason: picked.reason };
      }

      const aumRecord = aumByCode.get(scheme.schemeCode);
      const aumCrore: FundamentalValue =
        aum.failure !== null
          ? unavailableValue(aum.failure)
          : aumRecord === undefined
            ? unavailableValue(`No AMFI average AUM for scheme code ${scheme.schemeCode} in the latest quarter.`)
            : { value: Math.round(aumRecord.averageAumLakh) / 100, asOf: aumRecord.period, reason: null };

      let trackingError: FundamentalValue;
      let benchmark: string | null = null;
      const fundHouseId = fundHouseIdByName.get(normalizeSchemeName(ETF_CONFIG.amfi.fundHouseAliases[scheme.fundHouse] ?? scheme.fundHouse));
      if (fundHouses.failure !== null) {
        trackingError = unavailableValue(fundHouses.failure);
      } else if (fundHouseId === undefined) {
        trackingError = unavailableValue(`Fund house "${scheme.fundHouse}" is not in AMFI's fund-house list, so tracking error cannot be looked up.`);
      } else {
        let fundHouseErrors = trackingErrorsByFundHouse.get(fundHouseId);
        if (fundHouseErrors === undefined) {
          const loaded = await loadDataset(`tracking error (${scheme.fundHouse})`, this.trackingErrorCache, `AMFI TRACKING ERROR ${fundHouseId}`, fundHouseId);
          fundHouseErrors = { byName: new Map(loaded.records.map((row) => [normalizeSchemeName(row.schemeName), row])), failure: loaded.failure };
          trackingErrorsByFundHouse.set(fundHouseId, fundHouseErrors);
        }
        const trackingErrorRecord = fundHouseErrors.byName.get(nameKey);
        if (fundHouseErrors.failure !== null) {
          trackingError = unavailableValue(fundHouseErrors.failure);
        } else if (trackingErrorRecord === undefined) {
          trackingError = unavailableValue(`AMFI publishes no tracking error for "${scheme.schemeName}" (common for ETFs under a year old).`);
        } else {
          const picked = pickSinglePlanValue("tracking error", trackingErrorRecord.regularPercent, trackingErrorRecord.directPercent);
          trackingError = { value: picked.value, asOf: trackingErrorRecord.date, reason: picked.reason };
          benchmark = trackingErrorRecord.benchmark;
        }
      }

      bySymbol.set(etf.symbol, {
        symbol: etf.symbol,
        indexTracked: etf.underlyingIndex,
        benchmark,
        fundHouse: scheme.fundHouse || null,
        providerSchemeName: scheme.schemeName,
        providerSchemeCode: scheme.schemeCode,
        expenseRatioPercent: expenseRatio,
        aumCrore,
        trackingErrorPercent: trackingError,
      });
    }
    return { provider: this.name, bySymbol, sources };
  }
}
