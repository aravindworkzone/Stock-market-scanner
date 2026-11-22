/**
 * scan_swing: ranks index stocks by the swing rules on stored daily candles.
 * I/O is injected (universe, candle reader, clock); the ranking itself is pure.
 */
import type { AngelOneCandle } from "../types/angelone.js";
import { addCalendarDays } from "../util/ist.js";
import { latestCompleteCandleDate } from "../candles/candle-cutoff.js";
import { toAppError } from "../core/errors.js";
import type { StrategyConfig } from "./trading-config.js";
import {
  candleDate,
  computeSwingSnapshot,
  evaluateSwingSetup,
  universeFilterFailures,
  type SetupType,
  type SwingSnapshot,
} from "./swing-rules.js";
import type { TradePlanInput } from "./trade-plan.js";
import { scannerIntegrityFailure } from "./integrity-exclusion.js";

export interface UniverseStock {
  symbol: string;
  symboltoken: string;
  companyName?: string;
}

export interface SwingCandidate {
  symbol: string;
  symboltoken: string;
  companyName?: string;
  setupType: SetupType;
  score: number;
  scoreComponents: Record<string, number>;
  indicators: SwingSnapshot;
  reasons: string[];
}

export interface SkippedSymbol {
  symbol: string;
  reason: string;
}

export interface SwingRanking {
  evaluatedCount: number;
  setupCount: number;
  candidates: SwingCandidate[];
  skippedCounts: { stale: number; shortHistory: number; integrity: number; filtered: number; noSetup: number; errors: number };
  skippedSymbols: SkippedSymbol[];
}

const SKIPPED_SYMBOL_LIST_LIMIT = 50;

/**
 * Evaluates every stock on its stored candles (last candle = signal day) and returns the top
 * `limit` setups by score. A stock is skipped when its last candle is older than
 * `expectedLatestCandleDate` (stale), it has fewer than minimumHistoryCandles candles,
 * or it fails the price/turnover filters.
 */
export function rankSwingCandidates(
  stocks: UniverseStock[],
  candlesByToken: Map<string, AngelOneCandle[]>,
  expectedLatestCandleDate: string,
  strategy: StrategyConfig,
  limit: number,
): SwingRanking {
  const skippedCounts = { stale: 0, shortHistory: 0, integrity: 0, filtered: 0, noSetup: 0, errors: 0 };
  const skippedSymbols: SkippedSymbol[] = [];
  const candidates: SwingCandidate[] = [];
  let evaluatedCount = 0;
  const skip = (stock: UniverseStock, counter: keyof typeof skippedCounts, reason: string) => {
    skippedCounts[counter]++;
    if (counter !== "noSetup") skippedSymbols.push({ symbol: stock.symbol, reason });
  };

  for (const stock of stocks) {
    const candles = candlesByToken.get(stock.symboltoken) ?? [];
    const lastCandleDate = candles.length > 0 ? candleDate(candles[candles.length - 1]) : null;
    if (lastCandleDate === null || lastCandleDate < expectedLatestCandleDate) {
      skip(stock, "stale", `last candle ${lastCandleDate ?? "none"} is older than expected ${expectedLatestCandleDate}`);
      continue;
    }
    if (candles.length < strategy.universe.minimumHistoryCandles) {
      skip(stock, "shortHistory", `${candles.length} candles < ${strategy.universe.minimumHistoryCandles} required`);
      continue;
    }
    const integrityFailure = scannerIntegrityFailure({ symbol: stock.symbol, symboltoken: stock.symboltoken, candles }, strategy);
    if (integrityFailure !== null) {
      skip(stock, "integrity", integrityFailure);
      continue;
    }
    try {
      const snapshot = computeSwingSnapshot(candles, strategy);
      evaluatedCount++;
      const filterFailures = universeFilterFailures(snapshot, strategy);
      if (filterFailures.length > 0) {
        skip(stock, "filtered", filterFailures.join("; "));
        continue;
      }
      const evaluation = evaluateSwingSetup(snapshot, strategy);
      if (evaluation.setupType === null) {
        skip(stock, "noSetup", "no setup");
        continue;
      }
      candidates.push({
        symbol: stock.symbol,
        symboltoken: stock.symboltoken,
        ...(stock.companyName !== undefined ? { companyName: stock.companyName } : {}),
        setupType: evaluation.setupType,
        score: evaluation.score,
        scoreComponents: evaluation.scoreComponents,
        indicators: snapshot,
        reasons: evaluation.reasons,
      });
    } catch (error: unknown) {
      skip(stock, "errors", toAppError(error).message);
    }
  }

  candidates.sort((first, second) => second.score - first.score || first.symbol.localeCompare(second.symbol));
  return {
    evaluatedCount,
    setupCount: candidates.length,
    candidates: candidates.slice(0, limit),
    skippedCounts,
    skippedSymbols: skippedSymbols.slice(0, SKIPPED_SYMBOL_LIST_LIMIT),
  };
}

export function toTradePlanInput(candidate: SwingCandidate): TradePlanInput {
  return {
    symbol: candidate.symbol,
    symboltoken: candidate.symboltoken,
    signalDate: candidate.indicators.signalDate,
    signalHigh: candidate.indicators.high,
    atr: candidate.indicators.atr,
    lastSwingLow: candidate.indicators.lastSwingLow,
    resistanceLevels: candidate.indicators.resistanceLevels,
  };
}

export interface SwingScanDependencies {
  listStocks: () => Promise<UniverseStock[]>;
  loadCandles: (exchange: string, symbolTokens: string[], fromDate: string, toDate: string) => Promise<Map<string, AngelOneCandle[]>>;
  now: () => Date;
}

export interface SwingScanOptions {
  exchange: string;
  marketCloseBufferMinutes: number;
  /** Calendar days of history read per symbol (indicators warm up on all of it). */
  lookbackCalendarDays: number;
  limit: number;
}

export async function scanSwing(dependencies: SwingScanDependencies, strategy: StrategyConfig, options: SwingScanOptions) {
  const scannedAt = dependencies.now();
  const expectedLatestCandleDate = latestCompleteCandleDate(scannedAt, options.marketCloseBufferMinutes);
  const stocks = await dependencies.listStocks();
  const candlesByToken = await dependencies.loadCandles(
    options.exchange,
    stocks.map((stock) => stock.symboltoken),
    addCalendarDays(expectedLatestCandleDate, -options.lookbackCalendarDays),
    expectedLatestCandleDate,
  );
  const ranking = rankSwingCandidates(stocks, candlesByToken, expectedLatestCandleDate, strategy, options.limit);
  return {
    strategy: strategy.name,
    scannedAt: scannedAt.toISOString(),
    expectedLatestCandleDate,
    universeSize: stocks.length,
    ...ranking,
  };
}
