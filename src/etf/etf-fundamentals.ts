/**
 * Fundamentals provider interface. Tools depend only on this; the first implementation is
 * AMFI (etf-fundamentals.amfi.ts) and can be swapped without touching the tools.
 * A provider failure must never break price-based results: loadFundamentalsSafely turns it
 * into null values with the reason.
 */
import { toAppError } from "../core/errors.js";
import type { EtfRecord } from "./etf.types.js";

/** One fundamental value: never estimated; null with a reason when unavailable. */
export interface FundamentalValue {
  value: number | null;
  /** Date or period the value refers to, e.g. "2026-11-20" or "July - September 2026". */
  asOf: string | null;
  reason: string | null;
}

export interface EtfFundamentals {
  symbol: string;
  /** Index tracked, from NSE's ETF list. */
  indexTracked: string;
  /** Benchmark named by the provider (e.g. "Nifty 50 TRI"), or null. */
  benchmark: string | null;
  fundHouse: string | null;
  providerSchemeName: string | null;
  providerSchemeCode: string | null;
  expenseRatioPercent: FundamentalValue;
  /** Average assets under management, in rupees crore. */
  aumCrore: FundamentalValue;
  /** Annualised tracking error versus the benchmark, in percent. */
  trackingErrorPercent: FundamentalValue;
}

export interface FundamentalsSourceInfo {
  dataset: string;
  fetchedAt: string | null;
  stale: boolean;
  staleReason?: string;
}

export interface EtfFundamentalsResult {
  provider: string;
  bySymbol: Map<string, EtfFundamentals>;
  sources: FundamentalsSourceInfo[];
}

export interface EtfFundamentalsProvider {
  readonly name: string;
  getFundamentals(etfs: EtfRecord[]): Promise<EtfFundamentalsResult>;
}

export function unavailableValue(reason: string): FundamentalValue {
  return { value: null, asOf: null, reason };
}

/** Every field null with `reason`; used when a provider fails or has no data for an ETF. */
export function emptyFundamentals(etf: EtfRecord, reason: string): EtfFundamentals {
  return {
    symbol: etf.symbol,
    indexTracked: etf.underlyingIndex,
    benchmark: null,
    fundHouse: null,
    providerSchemeName: null,
    providerSchemeCode: null,
    expenseRatioPercent: unavailableValue(reason),
    aumCrore: unavailableValue(reason),
    trackingErrorPercent: unavailableValue(reason),
  };
}

/** Calls the provider; on any failure returns nulls with the reason instead of throwing. */
export async function loadFundamentalsSafely(provider: EtfFundamentalsProvider, etfs: EtfRecord[]): Promise<EtfFundamentalsResult> {
  try {
    return await provider.getFundamentals(etfs);
  } catch (error: unknown) {
    const appError = toAppError(error);
    const codeTag = `[${appError.code}]`;
    const reason = `Fundamentals provider ${provider.name} failed: ${appError.message.startsWith(codeTag) ? appError.message : `${codeTag} ${appError.message}`}`;
    return {
      provider: provider.name,
      bySymbol: new Map(etfs.map((etf) => [etf.symbol, emptyFundamentals(etf, reason)])),
      sources: [],
    };
  }
}
