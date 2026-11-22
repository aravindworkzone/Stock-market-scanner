/**
 * ETF Finder module. Single entry point: registerEtfTools(server).
 * Depends one-way on shared infra (candles, Angel One, instruments, dates); core code never
 * imports this directory (src/server.ts loads it only if present).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AppError, toAppError } from "../core/errors.js";
import EtfServerInfo from "./etf-tools.config.js";
import type { EtfCategory, EtfRecord } from "./etf.types.js";
import { ETF_CATEGORIES } from "./etf.types.js";
import { loadEtfUniverse, resolveEtfSymbols, type EtfUniverse } from "./etf-universe.js";
import {
  analyzeEtfs,
  analyzeResolvedEtfs,
  buildLiquidityReport,
  buildReturnsReport,
  buildRiskReport,
  liquidityFromDate,
  loadStoredDailyBars,
  returnsFromDate,
  riskFromDate,
  toEtfIdentity,
  type LoadDailyBars,
} from "./etf-analytics.js";
import {
  createEtfSyncDependencies,
  createEtfSyncSettings,
  syncEtfCandles,
  type EtfCandleSyncRequest,
  type EtfCandleSyncSummary,
} from "./etf-candle-sync.js";
import { buildEtfSnapshot, type EtfSnapshot } from "./etf-analytics.js";
import { PRICE_BASIS_NOTE } from "./etf-metrics.js";
import { loadFundamentalsSafely, type EtfFundamentalsProvider } from "./etf-fundamentals.js";
import { AmfiFundamentalsProvider } from "./etf-fundamentals.amfi.js";
import { buildComparisonTable, comparisonWarnings } from "./etf-compare.js";
import { rankComponentValues, scoreEtfs } from "./etf-scoring.js";
import { ETF_CONFIG } from "./etf.config.js";
import { istDateString } from "../util/ist.js";

export interface EtfToolDependencies {
  loadUniverse: () => Promise<EtfUniverse>;
  loadBars: LoadDailyBars;
  now: () => Date;
  syncCandles: (request: EtfCandleSyncRequest) => Promise<EtfCandleSyncSummary>;
  fundamentalsProvider: EtfFundamentalsProvider;
}

export const defaultEtfToolDependencies: EtfToolDependencies = {
  loadUniverse: () => loadEtfUniverse(),
  loadBars: loadStoredDailyBars,
  now: () => new Date(),
  syncCandles: (request) => syncEtfCandles(request, createEtfSyncDependencies(), createEtfSyncSettings()),
  // Swap this for another EtfFundamentalsProvider to change the fundamentals source.
  fundamentalsProvider: new AmfiFundamentalsProvider(),
};

/**
 * Snapshots (returns, risk, liquidity from stored candles) and fundamentals for a set of ETFs.
 * A failing ETF goes to `failed`; a failing provider gives null fundamentals with the reason.
 */
async function loadSnapshotsAndFundamentals(
  etfs: EtfRecord[],
  dependencies: EtfToolDependencies,
  liquidity: { lookbackTradingDays: number; minimumAverageTradedValue: number },
) {
  const today = istDateString(dependencies.now());
  const analysis = await analyzeResolvedEtfs(
    etfs,
    dependencies,
    returnsFromDate,
    (etf, bars): [string, EtfSnapshot] => [
      etf.symbol,
      buildEtfSnapshot(etf, bars, { today, riskLookbackYears: ETF_CONFIG.comparison.riskLookbackYears, ...liquidity }),
    ],
  );
  const snapshotsBySymbol = new Map(analysis.results);
  const loadedEtfs = etfs.filter((etf) => snapshotsBySymbol.has(etf.symbol));
  const fundamentals = await loadFundamentalsSafely(dependencies.fundamentalsProvider, loadedEtfs);
  return { snapshotsBySymbol, loadedEtfs, failed: analysis.failed, fundamentals };
}

function jsonResult(result: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
}

function errorResult(toolName: string, error: unknown) {
  const appError = toAppError(error);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `${toolName} failed [${appError.code}]: ${appError.message}` }],
  };
}

export function countByCategory(etfs: EtfRecord[]): Record<EtfCategory, number> {
  const categoryCounts = Object.fromEntries(ETF_CATEGORIES.map((category) => [category, 0])) as Record<EtfCategory, number>;
  for (const etf of etfs) {
    categoryCounts[etf.category]++;
  }
  return categoryCounts;
}

export function registerEtfTools(server: McpServer, dependencies: EtfToolDependencies = defaultEtfToolDependencies): void {
  const analysisDependencies = { loadUniverse: dependencies.loadUniverse, loadBars: dependencies.loadBars, now: dependencies.now };

  server.registerTool("etf_list", EtfServerInfo.etf_list, async ({ category, offset, limit }) => {
    try {
      const universe = await dependencies.loadUniverse();
      const matchingEtfs = category === undefined ? universe.etfs : universe.etfs.filter((etf) => etf.category === category);
      const page = matchingEtfs.slice(offset, offset + limit);
      const nextOffset = offset + page.length;
      return jsonResult({
        totalEtfs: universe.etfs.length,
        categoryCounts: countByCategory(universe.etfs),
        category: category ?? null,
        matchingCount: matchingEtfs.length,
        offset,
        returned: page.length,
        nextOffset: nextOffset < matchingEtfs.length ? nextOffset : null,
        etfs: page,
        unmatchedListings: universe.unmatchedListings,
        etfListSource: universe.listSource,
      });
    } catch (error: unknown) {
      return errorResult("etf_list", error);
    }
  });

  server.registerTool(
    "etf_sync_candles",
    EtfServerInfo.etf_sync_candles,
    async ({ symbols, category, historyYears, maxEtfs, dryRun, backfill }) => {
      try {
        const universe = await dependencies.loadUniverse();
        const { found, notFound } = symbols === undefined ? { found: universe.etfs, notFound: [] } : resolveEtfSymbols(universe.etfs, symbols);
        const selectedEtfs = category === undefined ? found : found.filter((etf) => etf.category === category);
        const summary = await dependencies.syncCandles({ etfs: selectedEtfs, historyYears, maxEtfs, dryRun, backfill });
        return jsonResult({ ...summary, notFound, etfListSource: universe.listSource });
      } catch (error: unknown) {
        return errorResult("etf_sync_candles", error);
      }
    },
  );

  server.registerTool("etf_returns", EtfServerInfo.etf_returns, async ({ symbols }) => {
    try {
      return jsonResult(await analyzeEtfs(symbols, analysisDependencies, returnsFromDate, buildReturnsReport));
    } catch (error: unknown) {
      return errorResult("etf_returns", error);
    }
  });

  server.registerTool("etf_risk", EtfServerInfo.etf_risk, async ({ symbols, lookbackYears }) => {
    try {
      const result = await analyzeEtfs(
        symbols,
        analysisDependencies,
        (today) => riskFromDate(today, lookbackYears),
        (etf, bars, requestedFromDate) => buildRiskReport(etf, bars, requestedFromDate, lookbackYears),
      );
      return jsonResult(result);
    } catch (error: unknown) {
      return errorResult("etf_risk", error);
    }
  });

  server.registerTool(
    "etf_liquidity",
    EtfServerInfo.etf_liquidity,
    async ({ symbols, lookbackTradingDays, minimumAverageTradedValue }) => {
      try {
        const result = await analyzeEtfs(
          symbols,
          analysisDependencies,
          (today) => liquidityFromDate(today, lookbackTradingDays),
          (etf, bars) => buildLiquidityReport(etf, bars, lookbackTradingDays, minimumAverageTradedValue),
        );
        return jsonResult(result);
      } catch (error: unknown) {
        return errorResult("etf_liquidity", error);
      }
    },
  );

  server.registerTool("etf_fundamentals", EtfServerInfo.etf_fundamentals, async ({ symbols }) => {
    try {
      const universe = await dependencies.loadUniverse();
      const { found, notFound } = resolveEtfSymbols(universe.etfs, symbols);
      const fundamentals = await loadFundamentalsSafely(dependencies.fundamentalsProvider, found);
      return jsonResult({
        provider: fundamentals.provider,
        units: { expenseRatioPercent: "% a year", aumCrore: "rupees crore (quarterly average)", trackingErrorPercent: "% (annualised)" },
        results: found.map((etf) => ({ name: etf.securityName, category: etf.category, ...fundamentals.bySymbol.get(etf.symbol) })),
        notFound,
        sources: fundamentals.sources,
        etfListSource: universe.listSource,
      });
    } catch (error: unknown) {
      return errorResult("etf_fundamentals", error);
    }
  });

  server.registerTool(
    "etf_compare",
    EtfServerInfo.etf_compare,
    async ({ symbols, lookbackTradingDays, minimumAverageTradedValue }) => {
      try {
        const universe = await dependencies.loadUniverse();
        const { found, notFound } = resolveEtfSymbols(universe.etfs, symbols);
        if (found.length < 2) {
          return errorResult("etf_compare", new AppError("VALIDATION_ERROR", `[VALIDATION_ERROR] Need at least 2 known ETFs; not found: ${notFound.join(", ")}.`));
        }
        const loaded = await loadSnapshotsAndFundamentals(found, dependencies, { lookbackTradingDays, minimumAverageTradedValue });
        return jsonResult({
          etfs: found.map(toEtfIdentity),
          riskLookbackYears: ETF_CONFIG.comparison.riskLookbackYears,
          table: buildComparisonTable(found, loaded.snapshotsBySymbol, loaded.fundamentals.bySymbol),
          warnings: comparisonWarnings(loaded.snapshotsBySymbol),
          priceBasisNote: PRICE_BASIS_NOTE,
          notFound,
          failed: loaded.failed,
          fundamentalsProvider: loaded.fundamentals.provider,
          fundamentalsSources: loaded.fundamentals.sources,
          etfListSource: universe.listSource,
        });
      } catch (error: unknown) {
        return errorResult("etf_compare", error);
      }
    },
  );

  server.registerTool(
    "etf_rank_longterm",
    EtfServerInfo.etf_rank_longterm,
    async ({ category, symbols, limit, minimumAverageTradedValue }) => {
      try {
        if (category === undefined && symbols === undefined) {
          return errorResult(
            "etf_rank_longterm",
            new AppError("VALIDATION_ERROR", "[VALIDATION_ERROR] Pass a category or symbols: ranking every ETF together would compare unlike assets."),
          );
        }
        const universe = await dependencies.loadUniverse();
        const { found, notFound } = symbols === undefined ? { found: universe.etfs, notFound: [] } : resolveEtfSymbols(universe.etfs, symbols);
        const peers = category === undefined ? found : found.filter((etf) => etf.category === category);
        const loaded = await loadSnapshotsAndFundamentals(
          peers,
          dependencies,
          { lookbackTradingDays: ETF_CONFIG.liquidity.defaultLookbackTradingDays, minimumAverageTradedValue },
        );
        const candidates = loaded.loadedEtfs.map((etf) => ({
          symbol: etf.symbol,
          values: rankComponentValues(loaded.snapshotsBySymbol.get(etf.symbol)!, loaded.fundamentals.bySymbol.get(etf.symbol)!, ETF_CONFIG.rank.cagrYears),
        }));
        const { ranked, unranked } = scoreEtfs(candidates, ETF_CONFIG.rank.weights, ETF_CONFIG.rank.minimumWeightCoverage);
        const etfsBySymbol = new Map(peers.map((etf) => [etf.symbol, etf]));
        const warnings = comparisonWarnings(loaded.snapshotsBySymbol);
        return jsonResult({
          peerSet: { category: category ?? null, requestedSymbols: symbols?.length ?? null, peerCount: peers.length },
          method: {
            weights: ETF_CONFIG.rank.weights,
            cagrYears: ETF_CONFIG.rank.cagrYears,
            riskLookbackYears: ETF_CONFIG.comparison.riskLookbackYears,
            liquidityLookbackTradingDays: ETF_CONFIG.liquidity.defaultLookbackTradingDays,
            minimumWeightCoverage: ETF_CONFIG.rank.minimumWeightCoverage,
            scoring:
              "Percentile score 0-100 per component within the peers (share of other peers beaten, ties half; lower-is-better inverted). Score = weighted average over available components; missing ones are left out and weights rescaled (effectiveWeight). Past data and costs, not a forecast.",
          },
          rankedCount: ranked.length,
          ranked: ranked.slice(0, limit).map((entry) => {
            const snapshot = loaded.snapshotsBySymbol.get(entry.symbol)!;
            return {
              ...entry,
              name: etfsBySymbol.get(entry.symbol)?.securityName ?? null,
              underlyingIndex: etfsBySymbol.get(entry.symbol)?.underlyingIndex ?? null,
              liquidityPasses: snapshot.liquidity.passes,
              lastCandleDate: snapshot.liquidity.lastCandleDate,
              warnings: warnings[entry.symbol] ?? [],
            };
          }),
          unranked,
          notFound,
          failed: loaded.failed,
          priceBasisNote: PRICE_BASIS_NOTE,
          fundamentalsProvider: loaded.fundamentals.provider,
          fundamentalsSources: loaded.fundamentals.sources,
          etfListSource: universe.listSource,
        });
      } catch (error: unknown) {
        return errorResult("etf_rank_longterm", error);
      }
    },
  );
}
