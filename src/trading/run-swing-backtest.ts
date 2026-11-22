/**
 * CLI: evaluation protocol for the pre-registered swing variants (baselineVariant vs variantB)
 * on stored candles. Reads the database with SELECT only; no broker calls; no database writes.
 * Saves the full result to <data>/backtests/swing-evaluation-<index>-<date>.json, which the
 * backtest_swing MCP tool returns.
 *
 *   npm run backtest_swing [-- --index "NIFTY 50"] [--confirm-final-test]
 *
 * --confirm-final-test computes the newest 25% (FINAL TEST) once and appends the result to
 * <data>/backtests/final-test-log.json. It is refused below 4 years of data. Use it only when the
 * rules are frozen: every run is logged, and a peeked final test is no longer unseen.
 */
import { DELIVERY_CHARGE_RATES, SWING_STRATEGY_VARIANTS } from "./trading-config.js";
import { loadBacktestSeries } from "./swing-data.js";
import { runEvaluationProtocol } from "./evaluation-protocol.js";
import { evaluationFilePath, evaluationHeadlines, finalTestLogPath, saveEvaluationResult } from "./evaluation-results.js";
import { parseIndexArgument } from "../candles/run-candle-integrity-check.js";
import { istDateString } from "../util/ist.js";

export const MINIMUM_YEARS_FOR_FINAL_TEST = 4;
const INITIAL_EQUITY = 1_000_000;
const TRADE_LIST_LIMIT = 20;

async function main(): Promise<void> {
  const commandLineArguments = process.argv.slice(2);
  const unknownArguments = commandLineArguments.filter((argument, argumentIndex) =>
    !(argument === "--confirm-final-test" || argument.startsWith("--index") || commandLineArguments[argumentIndex - 1] === "--index"));
  if (unknownArguments.length > 0) throw new Error(`Unknown argument(s): ${unknownArguments.join(" ")}. Usage: [--index "NIFTY 500"] [--confirm-final-test]`);
  const indexName = parseIndexArgument(commandLineArguments);
  const confirmFinalTest = commandLineArguments.includes("--confirm-final-test");

  const startedAt = Date.now();
  const seriesList = await loadBacktestSeries(indexName);
  const loadedAt = Date.now();
  const result = runEvaluationProtocol(seriesList, SWING_STRATEGY_VARIANTS, DELIVERY_CHARGE_RATES, {
    initialEquity: INITIAL_EQUITY,
    tradeListLimit: TRADE_LIST_LIMIT,
    confirmFinalTest,
    minimumYearsForFinalTest: MINIMUM_YEARS_FOR_FINAL_TEST,
    finalTestLogPath: finalTestLogPath(),
    label: indexName,
    now: () => new Date(),
  });
  const finishedAt = Date.now();
  const outputFile = evaluationFilePath(indexName, istDateString(new Date()));
  saveEvaluationResult(outputFile, { index: indexName, loadSeconds: (loadedAt - startedAt) / 1000, runSeconds: (finishedAt - loadedAt) / 1000, ...result });
  for (const line of evaluationHeadlines(result)) console.log(line);
  console.log(`integrity exclusion: ${JSON.stringify(result.integrity.exclusion)}`);
  console.log(`saved: ${outputFile} (load ${(loadedAt - startedAt) / 1000}s, run ${(finishedAt - loadedAt) / 1000}s)`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
