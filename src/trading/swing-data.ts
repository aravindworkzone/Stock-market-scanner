/**
 * Production wiring for the swing tools: current index constituents (get_index_stocks source)
 * and stored daily candles read with SELECT only. No broker calls, no database writes.
 */
import { loadIndexStocks, type IndexName } from "../indices/index-stock.service.js";
import { getDailyCandlesForSymbols } from "../candles/candles.repository.js";
import { config } from "../config/config.js";
import type { StrategyConfig } from "./trading-config.js";
import { scanSwing, type SwingScanDependencies, type UniverseStock } from "./swing-scanner.js";
import type { SymbolSeries } from "./backtest-engine.js";
import { istDateString } from "../util/ist.js";

/** About three years of calendar days: all stored history, so EMA200 warms up as far as the data allows. */
export const SCAN_LOOKBACK_CALENDAR_DAYS = 1100;

export async function listIndexUniverse(indexName: IndexName): Promise<UniverseStock[]> {
  const indexStocks = await loadIndexStocks(indexName);
  return indexStocks.matched.map((stock) => ({
    symbol: stock.symbol,
    symboltoken: stock.symboltoken,
    companyName: stock.companyName,
  }));
}

export function swingScanDependencies(indexName: IndexName): SwingScanDependencies {
  return {
    listStocks: () => listIndexUniverse(indexName),
    loadCandles: (exchange, symbolTokens, fromDate, toDate) => getDailyCandlesForSymbols(exchange, symbolTokens, fromDate, toDate),
    now: () => new Date(),
  };
}

export function runSwingScan(indexName: IndexName, strategy: StrategyConfig, limit: number) {
  return scanSwing(swingScanDependencies(indexName), strategy, {
    exchange: "NSE",
    marketCloseBufferMinutes: config.CANDLE_UPDATE_MARKET_CLOSE_BUFFER_MINUTES,
    lookbackCalendarDays: SCAN_LOOKBACK_CALENDAR_DAYS,
    limit,
  });
}

/** Earliest date read for backtests: effectively all stored history. */
export const BACKTEST_HISTORY_START_DATE = "2000-01-01";

/** Every stored daily candle for the index constituents (SELECT only). */
export async function loadBacktestSeries(indexName: IndexName): Promise<SymbolSeries[]> {
  const stocks = await listIndexUniverse(indexName);
  const candlesByToken = await getDailyCandlesForSymbols(
    "NSE",
    stocks.map((stock) => stock.symboltoken),
    BACKTEST_HISTORY_START_DATE,
    istDateString(new Date()),
  );
  return stocks.map((stock) => ({
    symbol: stock.symbol,
    symboltoken: stock.symboltoken,
    candles: candlesByToken.get(stock.symboltoken) ?? [],
  }));
}