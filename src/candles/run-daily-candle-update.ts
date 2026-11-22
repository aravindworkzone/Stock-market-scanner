/**
 * CLI for the incremental daily-candle updater (cron / Windows Task Scheduler).
 *
 *   npx tsx src/candles/run-daily-candle-update.ts [--dry-run] [--index "NIFTY 500"|"NIFTY 50"]
 *                                                  [--backfill] [--bootstrap-days 1826]
 *
 * --dry-run         Reads the constituent list and the stored date range, prints the plan
 *                   (request count and time estimate), and exits. It never logs in to
 *                   Angel One and never writes to the database.
 * --backfill        Also fetch older history (newest chunk first, resumable) for symbols whose
 *                   earliest stored candle is newer than cutoff - bootstrap days.
 * --bootstrap-days  History target in calendar days for this run (overrides
 *                   CANDLE_UPDATE_BOOTSTRAP_DAYS without editing .env). 1..3650.
 *
 * Exit codes: 0 = completed, 1 = some symbols failed or the run stopped early, 2 = bad arguments / fatal error.
 * Output is a JSON summary without credentials.
 */
import { toAppError } from "../core/errors.js";
import type { IndexName } from "../indices/index-stock.service.js";
import { config } from "../config/config.js";
import { DEFAULT_OPERATION_RATE_LIMITS, parseRateLimitOverrides } from "../angelone/rate-limiter.js";
import { updateIndexDailyCandles } from "./candles.service.js";
import { estimateRequestMinutes } from "./daily-candle-updater.js";

const SUPPORTED_INDEXES: readonly IndexName[] = ["NIFTY 50", "NIFTY 500"];
const DRY_RUN_PLAN_PREVIEW_LIMIT = 20;
const MAXIMUM_BOOTSTRAP_DAYS = 3650;

export interface DailyCandleUpdateArguments {
  dryRun: boolean;
  indexName: IndexName;
  backfill: boolean;
  bootstrapDays: number | null;
}

/** Accepts `--index "NIFTY 50"`, `--index=NIFTY_50`, `--dry-run`, `--backfill`, `--bootstrap-days N` / `--bootstrap-days=N`. */
export function parseDailyCandleUpdateArguments(commandLineArguments: string[]): DailyCandleUpdateArguments {
  let dryRun = false;
  let backfill = false;
  let bootstrapDays: number | null = null;
  let indexName: IndexName = "NIFTY 500";

  for (let argumentIndex = 0; argumentIndex < commandLineArguments.length; argumentIndex++) {
    const currentArgument = commandLineArguments[argumentIndex];
    if (currentArgument === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (currentArgument === "--backfill") {
      backfill = true;
      continue;
    }
    if (currentArgument === "--bootstrap-days" || currentArgument.startsWith("--bootstrap-days=")) {
      const rawDays =
        currentArgument === "--bootstrap-days" ? commandLineArguments[++argumentIndex] : currentArgument.slice("--bootstrap-days=".length);
      const parsedDays = Number(rawDays);
      if (!Number.isSafeInteger(parsedDays) || parsedDays < 1 || parsedDays > MAXIMUM_BOOTSTRAP_DAYS) {
        throw new Error(`Invalid --bootstrap-days "${rawDays}". Use an integer from 1 to ${MAXIMUM_BOOTSTRAP_DAYS}.`);
      }
      bootstrapDays = parsedDays;
      continue;
    }
    if (currentArgument === "--index" || currentArgument.startsWith("--index=")) {
      const rawIndexName =
        currentArgument === "--index" ? commandLineArguments[++argumentIndex] : currentArgument.slice("--index=".length);
      const normalizedIndexName = (rawIndexName ?? "").replace(/_/g, " ").trim().toUpperCase();
      const matchedIndex = SUPPORTED_INDEXES.find((supportedIndex) => supportedIndex === normalizedIndexName);
      if (matchedIndex === undefined) {
        throw new Error(`Unsupported --index "${rawIndexName}". Use one of: ${SUPPORTED_INDEXES.join(", ")}.`);
      }
      indexName = matchedIndex;
      continue;
    }
    throw new Error(`Unknown argument "${currentArgument}". Usage: [--dry-run] [--index "NIFTY 500"] [--backfill] [--bootstrap-days N]`);
  }
  return { dryRun, indexName, backfill, bootstrapDays };
}

/** getCandleData requests per second the shared limiter will allow (defaults + SMARTAPI_RATE_LIMITS). */
export function effectiveCandleRequestsPerSecond(rateLimitOverridesJson: string | undefined): number {
  const overrides = parseRateLimitOverrides(rateLimitOverridesJson);
  return (overrides.getCandleData ?? DEFAULT_OPERATION_RATE_LIMITS.getCandleData).requestsPerSecond;
}

export async function runDailyCandleUpdateCommand(commandLineArguments: string[]): Promise<number> {
  let parsedArguments: DailyCandleUpdateArguments;
  try {
    parsedArguments = parseDailyCandleUpdateArguments(commandLineArguments);
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }

  try {
    const summary = await updateIndexDailyCandles(parsedArguments.indexName, {
      dryRun: parsedArguments.dryRun,
      backfill: parsedArguments.backfill,
      ...(parsedArguments.bootstrapDays !== null ? { bootstrapCalendarDays: parsedArguments.bootstrapDays } : {}),
    });
    const requestsPerSecond = effectiveCandleRequestsPerSecond(config.SMARTAPI_RATE_LIMITS);
    const printableSummary = {
      ...summary,
      index: parsedArguments.indexName,
      estimate: {
        maximumRequests: summary.plannedRequestCount,
        candleRequestsPerSecond: requestsPerSecond,
        minimumMinutesAtRateLimit: estimateRequestMinutes(summary.plannedRequestCount, requestsPerSecond),
        note: "Lower bound: excludes network latency, database writes and any rate-limit backoff. Backfill stops early for symbols listed after the target date, so the real count is usually lower.",
      },
      plans: parsedArguments.dryRun ? summary.plans.slice(0, DRY_RUN_PLAN_PREVIEW_LIMIT) : undefined,
      plansShown: parsedArguments.dryRun ? Math.min(summary.plans.length, DRY_RUN_PLAN_PREVIEW_LIMIT) : undefined,
    };
    console.log(JSON.stringify(printableSummary, null, 2));
    return summary.failedStocks.length > 0 || summary.stoppedEarly !== null ? 1 : 0;
  } catch (error: unknown) {
    const appError = toAppError(error);
    console.error(`Daily candle update failed [${appError.code}]: ${appError.message}`);
    return 2;
  }
}

if (require.main === module) {
  void runDailyCandleUpdateCommand(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
