/**
 * CLI: check_candle_integrity over the stored daily candles of an index's current constituents.
 * Reads the database with SELECT only; no broker calls; no database writes.
 * Prints a summary and saves the full report to <data>/integrity/candle-integrity-<index>-<date>.json.
 *
 *   npm run check_candle_integrity [-- --index "NIFTY 50"]
 */
import fs from "node:fs";
import path from "node:path";
import { indexFileSlug, resolveDataDirectory } from "../config/paths.js";
import type { IndexName } from "../indices/index-stock.service.js";
import { loadBacktestSeries } from "../trading/swing-data.js";
import { istDateString } from "../util/ist.js";
import { checkCandleIntegrity, summarizeIntegrityReport } from "./candle-integrity.js";

const SUPPORTED_INDEXES: readonly IndexName[] = ["NIFTY 50", "NIFTY 500"];

export function parseIndexArgument(commandLineArguments: string[]): IndexName {
  const indexPosition = commandLineArguments.findIndex((argument) => argument === "--index" || argument.startsWith("--index="));
  if (indexPosition < 0) return "NIFTY 500";
  const argument = commandLineArguments[indexPosition];
  const rawIndexName = argument === "--index" ? commandLineArguments[indexPosition + 1] : argument.slice("--index=".length);
  const normalized = (rawIndexName ?? "").replace(/_/g, " ").trim().toUpperCase();
  const matched = SUPPORTED_INDEXES.find((indexName) => indexName === normalized);
  if (matched === undefined) throw new Error(`Unsupported --index "${rawIndexName}". Use one of: ${SUPPORTED_INDEXES.join(", ")}.`);
  return matched;
}


async function main(): Promise<void> {
  const indexName = parseIndexArgument(process.argv.slice(2));
  const startedAt = Date.now();
  const seriesList = await loadBacktestSeries(indexName);
  const report = checkCandleIntegrity(seriesList);
  const outputDirectory = path.join(resolveDataDirectory(), "integrity");
  fs.mkdirSync(outputDirectory, { recursive: true });
  const outputFile = path.join(outputDirectory, `candle-integrity-${indexFileSlug(indexName)}-${istDateString(new Date())}.json`);
  fs.writeFileSync(outputFile, JSON.stringify({ index: indexName, checkedAt: new Date().toISOString(), ...report }, null, 2));
  console.log(JSON.stringify({ index: indexName, seconds: (Date.now() - startedAt) / 1000, savedTo: outputFile, ...summarizeIntegrityReport(report, 30, 5) }, null, 2));
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
