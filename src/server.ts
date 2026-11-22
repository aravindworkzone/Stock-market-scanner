import { existsSync } from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import ServerInfo from "./config/server.config.js";
import searchInstruments from "./instruments/instrument-search.js";
import getHistoricalCandles from "./angelone/historical-candles.js";
import indexStock, { loadIndexStocks } from "./indices/index-stock.service.js";
import { SMA } from "./calculators/indicators/sma.js";
import { EMA } from "./calculators/indicators/ema.js";
import { getAllHolding, getPosition, getProfile, getRMS, getHolding } from "./angelone/getAngelone.js";
import RSI from "./calculators/indicators/rsi.js";
import MACD from "./calculators/indicators/macd.js";
import ATR from "./calculators/indicators/atr.js";
import SupportResistance from "./calculators/indicators/support-resistance.js";
import Week52HighLow from "./calculators/indicators/week-52-high-low.js";
import VolumeAverage from "./calculators/indicators/volume-average.js";
import AllIndicators from "./calculators/indicators/all-indicators.js";
import { cachedBulkIndicatorScanner, summarizeStock } from "./calculators/indicators/bulk-indicators-scanner.js";
import { checkCandleFreshness } from "./candles/candle-freshness.js";
import { getLatestCandleDates } from "./candles/candles.repository.js";
import { config } from "./config/config.js";
import { DELIVERY_CHARGE_RATES, SWING_STRATEGY } from "./trading/trading-config.js";
import { loadBacktestSeries, runSwingScan } from "./trading/swing-data.js";
import { findLatestEvaluation, runCliMessage, withoutTradeLists } from "./trading/evaluation-results.js";
import { checkCandleIntegrity, summarizeIntegrityReport } from "./candles/candle-integrity.js";
import { toTradePlanInput } from "./trading/swing-scanner.js";
import { buildTradePlan, STOP_NOT_GUARANTEED_NOTE } from "./trading/trade-plan.js";

/**
 * Optional, self-contained tool modules. Core code never imports them statically: each is
 * loaded only if its directory exists, so deleting a module directory leaves the core working.
 * Each module's index exports `registerFunctionName(server)`.
 */
const OPTIONAL_TOOL_MODULES = [
  { directoryName: "etf", specifier: "./etf/index.js", registerFunctionName: "registerEtfTools" },
] as const;

/** Registers every optional tool module that is present (e.g. src/etf). Returns the registered module names. */
export async function registerOptionalToolModules(server: McpServer): Promise<string[]> {
  const registeredModules: string[] = [];
  for (const toolModule of OPTIONAL_TOOL_MODULES) {
    if (!existsSync(path.join(__dirname, toolModule.directoryName))) {
      continue;
    }
    // A plain string variable keeps the TypeScript compiler from resolving the module statically.
    const moduleSpecifier: string = toolModule.specifier;
    const loadedModule = (await import(moduleSpecifier)) as Record<string, unknown>;
    const registerTools = loadedModule[toolModule.registerFunctionName];
    if (typeof registerTools !== "function") {
      throw new Error(`Optional module ${toolModule.directoryName} does not export ${toolModule.registerFunctionName}().`);
    }
    (registerTools as (mcpServer: McpServer) => void)(server);
    registeredModules.push(toolModule.directoryName);
  }
  return registeredModules;
}

export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "s-market-scanner",
    version: "1.0.0",
  });

  // ==========================================
  // 1. SYSTEM
  // ==========================================

  server.registerTool(
    "ping",
    ServerInfo.health,
    async () => ({
      content: [{ type: "text" as const, text: "pong" }],
    }),
  );
  
  server.registerTool("search_instruments", ServerInfo.search_instruments, async ({ query, exchange, limit }) => {
    try {
      const matches = await searchInstruments(query, exchange);
      const result = { totalMatches: matches.length, returned: Math.min(limit, matches.length), instruments: matches.slice(0, limit) };
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return { content: [{ type: "text", text: "Error occurred while searching instruments :" + error }] };
    }
  });

  // ==========================================
  // 3. MARKET DATA
  // ==========================================

  server.registerTool(
    "get_historical_candles",
    ServerInfo.get_historical_candles,
    async ({ exchange, symboltoken, interval, fromdate, todate }) => {
      const result = await getHistoricalCandles(
        exchange, symboltoken, interval, fromdate, todate,
      );

      return {
        content: [{
          type: "text",
          text: JSON.stringify(result, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "get_index_stocks",
    ServerInfo.get_index_stocks,
    async ({ indexName }) => {
      const indexStocks = await loadIndexStocks(indexName);
      const result = indexStocks.matched;

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            index: indexName,
            totalStocks: result.length,
            stocks: result,
            // Added fields (B10/T8): unmatched constituents are reported, not dropped silently.
            unmatchedCount: indexStocks.unmatched.length,
            unmatchedStocks: indexStocks.unmatched,
            constituentsSource: indexStocks.constituentsSource,
          }, null, 2),
        }],
      };
    },
  );

  // ==========================================
  // 4. TECHNICAL INDICATORS
  // ==========================================

  // 4.1 SMA
  server.registerTool(
    "get_calculator_indicator_sma",
    ServerInfo.calculate_sma,
    async ({ exchange, symboltoken, interval, period, date, direction }) => {
      const result = await SMA(
        exchange, symboltoken, interval, period, date, direction,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  // 4.2 EMA
  server.registerTool(
    "get_calculator_indicator_ema",
    ServerInfo.calculate_ema,
    async ({ exchange, symboltoken, interval, period }) => {
      const result = await EMA(exchange, symboltoken, interval, period);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  // 4.3 RSI
  server.registerTool(
    "calculate_rsi",
    ServerInfo.calculate_rsi,
    async ({ exchange, symboltoken, interval, period }) => {
      const result = await RSI(exchange, symboltoken, interval, period);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  // 4.4 MACD
  server.registerTool(
    "calculate_macd",
    ServerInfo.calculate_macd,
    async ({ exchange, symboltoken, interval, fastPeriod, slowPeriod, signalPeriod }) => {
      const result = await MACD(
        exchange, symboltoken, interval, fastPeriod, slowPeriod, signalPeriod,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  // 4.5 ATR
  server.registerTool(
    "calculate_atr",
    ServerInfo.calculate_atr,
    async ({ exchange, symboltoken, interval, period }) => {
      const result = await ATR(exchange, symboltoken, interval, period);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  // 4.6 Volume Average
  server.registerTool(
    "calculate_volume_average",
    ServerInfo.calculate_volume_average,
    async ({ exchange, symboltoken, interval, period }) => {
      const result = await VolumeAverage(exchange, symboltoken, interval, period);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  // 4.7 Support & Resistance
  server.registerTool(
    "calculate_support_resistance",
    ServerInfo.calculate_support_resistance,
    async ({ exchange, symboltoken, interval, lookbackCandles, leftBars, rightBars, tolerancePercent }) => {
      const result = await SupportResistance(
        exchange, symboltoken, interval,
        lookbackCandles, leftBars, rightBars, tolerancePercent,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  // 4.8 52-Week High & Low
  server.registerTool(
    "get_52_week_high_low",
    ServerInfo.get_52_week_high_low,
    async ({ exchange, symboltoken }) => {
      const result = await Week52HighLow(exchange, symboltoken);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  // ==========================================
  // 5. COMBINED INDICATORS
  // ==========================================

  server.registerTool(
    "calculate_all_indicators",
    ServerInfo.calculate_all_indicators,
    async ({ exchange, symboltoken, interval, period }) => {
      const result = await AllIndicators(exchange, symboltoken, interval, period);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.registerTool(
    "bulk_indicators_scanner",
    ServerInfo.bulk_indicators_scanner,
    async ({ index, period, offset, limit }) => {
      const scan = await cachedBulkIndicatorScanner(index, { period });
      const page = scan.results.slice(offset, offset + limit).map(summarizeStock);
      const nextOffset = offset + page.length;

      const result = {
        index: scan.index,
        scannedAt: scan.scannedAt,
        totalStocks: scan.totalStocks,
        successCount: scan.successCount,
        failedCount: scan.failedCount,
        offset,
        returned: page.length,
        nextOffset: nextOffset < scan.results.length ? nextOffset : null,
        stocks: page,
        failedStocks: scan.failedStocks,
        // Added fields (B10/T8): constituents that could not be matched to an instrument,
        // and where the constituent list came from (stale when NSE could not be reached).
        unmatchedConstituents: scan.unmatchedConstituents,
        constituentsSource: scan.constituentsSource,
      };

      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    },
  );

  server.registerTool(
    "get_candle_freshness",
    ServerInfo.get_candle_freshness,
    async ({ index, staleListLimit }) => {
      const report = await checkCandleFreshness(
        {
          listStocks: () => indexStock(index),
          getLatestCandleDates: (exchange, symbolTokens) => getLatestCandleDates(exchange, symbolTokens),
          now: () => new Date(),
        },
        {
          exchange: "NSE",
          marketCloseBufferMinutes: config.CANDLE_UPDATE_MARKET_CLOSE_BUFFER_MINUTES,
          staleListLimit,
        },
      );
      return {
        content: [{ type: "text", text: JSON.stringify({ index, ...report }, null, 2) }],
      };
    },
  );

  // ==========================================
  // 6. ACCOUNT INFORMATION
  // ==========================================

  // 6.1 Profile
  server.registerTool("get_profile", ServerInfo.get_profile, async () => {
    const result = await getProfile();
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  });

  // 6.2 Funds & Margin
  server.registerTool("get_funds_and_margin", ServerInfo.get_funds_and_margin, async () => {
    const result = await getRMS();
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  });

  // 6.3 Holdings
  server.registerTool("get_holdings", ServerInfo.get_holdings, async () => {
    const result = await getHolding();
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  });

  // 6.4 All Holdings
  server.registerTool("get_all_holdings", ServerInfo.get_all_holdings, async () => {
    const result = await getAllHolding();
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  });

  // 6.5 Positions
  server.registerTool("get_positions", ServerInfo.get_positions, async () => {
    const result = await getPosition();
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  });

  // ==========================================
  // 7. SWING TRADING (read-only research; no broker calls, no orders)
  // ==========================================

  server.registerTool("scan_swing", ServerInfo.scan_swing, async ({ index, limit }) => {
    const result = await runSwingScan(index, SWING_STRATEGY, limit);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  });

  server.registerTool(
    "generate_trade_plan",
    ServerInfo.generate_trade_plan,
    async ({ equity, availableCash, index, limit, symboltokens }) => {
      const scan = await runSwingScan(index, SWING_STRATEGY, symboltokens === undefined ? limit : Number.MAX_SAFE_INTEGER);
      const candidates = symboltokens === undefined
        ? scan.candidates
        : scan.candidates.filter((candidate) => symboltokens.includes(candidate.symboltoken)).slice(0, limit);
      const plans = candidates.map((candidate) => ({
        setupType: candidate.setupType,
        score: candidate.score,
        ...buildTradePlan(toTradePlanInput(candidate), { equity, availableCash }, SWING_STRATEGY, DELIVERY_CHARGE_RATES),
      }));
      const result = {
        strategy: scan.strategy,
        scannedAt: scan.scannedAt,
        expectedLatestCandleDate: scan.expectedLatestCandleDate,
        account: { equity, availableCash },
        acceptedCount: plans.filter((plan) => plan.accepted).length,
        rejectedCount: plans.filter((plan) => !plan.accepted).length,
        accepted: plans.filter((plan) => plan.accepted),
        rejected: plans.filter((plan) => !plan.accepted),
        requestedSymbolTokensWithoutSetup: symboltokens === undefined
          ? []
          : symboltokens.filter((symbolToken) => !candidates.some((candidate) => candidate.symboltoken === symbolToken)),
        note: `Each plan is sized independently against the same equity and cash; taking several at once needs re-sizing. ${STOP_NOT_GUARANTEED_NOTE}`,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );
  server.registerTool(
    "backtest_swing",
    ServerInfo.backtest_swing,
    async ({ index, includeTrades }) => {
      const latest = findLatestEvaluation(index);
      const result = latest === null
        ? { index, status: "NO_SAVED_RESULT", message: runCliMessage(index) }
        : { index, status: "SAVED_RESULT", savedFile: latest.filePath, note: "Saved result; re-run the CLI after new candles or rule changes.", ...(includeTrades ? latest.content : withoutTradeLists(latest.content)) };
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );
  server.registerTool(
    "check_candle_integrity",
    ServerInfo.check_candle_integrity,
    async ({ index, flaggedSymbolLimit }) => {
      const seriesList = await loadBacktestSeries(index);
      const summary = summarizeIntegrityReport(checkCandleIntegrity(seriesList), flaggedSymbolLimit);
      return {
        content: [{ type: "text", text: JSON.stringify({ index, ...summary }, null, 2) }],
      };
    },
  );
  return server;
}