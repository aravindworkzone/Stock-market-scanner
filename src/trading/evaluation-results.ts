/**
 * Saved evaluation results: file naming, the latest result per index, and a compact view for
 * the backtest_swing MCP tool (which never runs the multi-minute backtest itself).
 */
import fs from "node:fs";
import path from "node:path";
import { indexFileSlug, resolveBacktestDirectory } from "../config/paths.js";
import type { EvaluationResult } from "./evaluation-protocol.js";

export const EVALUATION_FILE_PREFIX = "swing-evaluation-";
export const FINAL_TEST_LOG_FILE = "final-test-log.json";

export function finalTestLogPath(directory: string = resolveBacktestDirectory()): string {
  return path.join(directory, FINAL_TEST_LOG_FILE);
}

export function evaluationFilePath(indexName: string, isoDate: string, directory: string = resolveBacktestDirectory()): string {
  return path.join(directory, `${EVALUATION_FILE_PREFIX}${indexFileSlug(indexName)}-${isoDate}.json`);
}

export function saveEvaluationResult(filePath: string, content: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(content, null, 2));
}

/** Newest saved evaluation for the index (file names end in YYYY-MM-DD), or null. */
export function findLatestEvaluation(indexName: string, directory: string = resolveBacktestDirectory()): { filePath: string; content: Record<string, unknown> } | null {
  if (!fs.existsSync(directory)) return null;
  const prefix = `${EVALUATION_FILE_PREFIX}${indexFileSlug(indexName)}-`;
  const latestName = fs
    .readdirSync(directory)
    .filter((fileName) => fileName.startsWith(prefix) && /\d{4}-\d{2}-\d{2}\.json$/.test(fileName))
    .sort()
    .at(-1);
  if (latestName === undefined) return null;
  const filePath = path.join(directory, latestName);
  return { filePath, content: JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown> };
}

/** Removes per-segment trade lists unless asked for (they dominate the size). */
export function withoutTradeLists(content: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(content, (key, value: unknown) => (key === "recentTrades" ? undefined : value))) as Record<string, unknown>;
}

export function runCliMessage(indexName: string): string {
  return `No saved swing evaluation for ${indexName}. Run it from the project root (reads the database only, takes a few minutes): npm run backtest_swing -- --index "${indexName}"`;
}

/** One line per variant and segment, for the console. */
export function evaluationHeadlines(result: EvaluationResult): string[] {
  if (result.variants === null) return [...result.verdicts];
  const lines: string[] = [];
  for (const [variantName, variantResult] of Object.entries(result.variants)) {
    for (const segmentName of ["development", "validation"] as const) {
      const report = variantResult[segmentName];
      const interval = report.averageRConfidenceInterval95;
      lines.push(
        `${variantName} ${segmentName}: trades ${report.trades}, win ${report.winRatePercent ?? "n/a"}%, avgR ${report.averageR ?? "n/a"} ` +
          `(95% CI ${interval ? `${interval.lower}..${interval.upper}` : "n/a"}), PF ${report.profitFactor ?? "n/a"}, maxDD ${report.maximumDrawdownPercent}%, ` +
          `breakout ${report.bySetupType.breakout.trades} / pullback ${report.bySetupType.pullback.trades}`,
      );
    }
  }
  lines.push(...result.verdicts);
  lines.push(`final test: ${result.finalTest.status}${"reason" in result.finalTest ? ` (${result.finalTest.reason})` : ""}`);
  return lines;
}
