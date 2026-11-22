/**
 * Side-by-side table for etf_compare. Pure: snapshots and fundamentals in, table out.
 * Rows are metrics, columns are ETF symbols; every null value carries its reason.
 */
import type { EtfRecord } from "./etf.types.js";
import type { EtfSnapshot } from "./etf-analytics.js";
import type { EtfFundamentals } from "./etf-fundamentals.js";

type CellValue = number | string | boolean | null;

interface MetricDefinition {
  metric: string;
  label: string;
  unit: string | null;
  betterWhen: "higher" | "lower" | null;
  read: (etf: EtfRecord, snapshot: EtfSnapshot, fundamentals: EtfFundamentals) => { value: CellValue; reason: string | null };
}

export interface ComparisonRow {
  metric: string;
  label: string;
  unit: string | null;
  betterWhen: "higher" | "lower" | null;
  values: Record<string, CellValue>;
  /** Only for symbols whose value is null. */
  nullReasons: Record<string, string>;
}

function cagrMetric(years: number): MetricDefinition {
  return {
    metric: `cagr${years}YearPercent`,
    label: `${years}-year CAGR`,
    unit: "%",
    betterWhen: "higher",
    read: (_etf, snapshot) => {
      const window = snapshot.returns.returns.find((returnWindow) => returnWindow.years === years);
      return { value: window?.cagrPercent ?? null, reason: window?.reason ?? `No ${years}-year window computed.` };
    },
  };
}

const METRICS: MetricDefinition[] = [
  { metric: "category", label: "Category", unit: null, betterWhen: null, read: (etf) => ({ value: etf.category, reason: null }) },
  { metric: "indexTracked", label: "Index tracked (NSE)", unit: null, betterWhen: null, read: (etf) => ({ value: etf.underlyingIndex, reason: null }) },
  {
    metric: "benchmark",
    label: "Benchmark (AMFI)",
    unit: null,
    betterWhen: null,
    read: (_etf, _snapshot, fundamentals) => ({ value: fundamentals.benchmark, reason: fundamentals.trackingErrorPercent.reason }),
  },
  {
    metric: "fundHouse",
    label: "Fund house",
    unit: null,
    betterWhen: null,
    read: (_etf, _snapshot, fundamentals) => ({ value: fundamentals.fundHouse, reason: fundamentals.expenseRatioPercent.reason }),
  },
  {
    metric: "expenseRatioPercent",
    label: "Expense ratio (TER)",
    unit: "%",
    betterWhen: "lower",
    read: (_etf, _snapshot, fundamentals) => ({ value: fundamentals.expenseRatioPercent.value, reason: fundamentals.expenseRatioPercent.reason }),
  },
  {
    metric: "trackingErrorPercent",
    label: "Tracking error",
    unit: "%",
    betterWhen: "lower",
    read: (_etf, _snapshot, fundamentals) => ({ value: fundamentals.trackingErrorPercent.value, reason: fundamentals.trackingErrorPercent.reason }),
  },
  {
    metric: "aumCrore",
    label: "Average AUM",
    unit: "rupees crore",
    betterWhen: "higher",
    read: (_etf, _snapshot, fundamentals) => ({ value: fundamentals.aumCrore.value, reason: fundamentals.aumCrore.reason }),
  },
  cagrMetric(1),
  cagrMetric(3),
  cagrMetric(5),
  {
    metric: "annualizedVolatilityPercent",
    label: "Annualized volatility",
    unit: "%",
    betterWhen: "lower",
    read: (_etf, snapshot) => ({ value: snapshot.risk.annualizedVolatilityPercent, reason: snapshot.risk.volatilityReason }),
  },
  {
    metric: "maxDrawdownPercent",
    label: "Max drawdown",
    unit: "%",
    betterWhen: "higher",
    read: (_etf, snapshot) => ({ value: snapshot.risk.maxDrawdown.maxDrawdownPercent, reason: snapshot.risk.maxDrawdown.reason }),
  },
  {
    metric: "worstRolling1YearReturnPercent",
    label: "Worst rolling 1-year return",
    unit: "%",
    betterWhen: "higher",
    read: (_etf, snapshot) => ({ value: snapshot.risk.worstRolling1YearReturn.worstReturnPercent, reason: snapshot.risk.worstRolling1YearReturn.reason }),
  },
  {
    metric: "averageDailyTradedValue",
    label: "Average daily traded value",
    unit: "rupees",
    betterWhen: "higher",
    read: (_etf, snapshot) => ({ value: snapshot.liquidity.averageDailyTradedValue, reason: snapshot.liquidity.reason }),
  },
  {
    metric: "liquidityPasses",
    label: "Passes liquidity minimum",
    unit: null,
    betterWhen: null,
    read: (_etf, snapshot) => ({ value: snapshot.liquidity.passes, reason: snapshot.liquidity.reason }),
  },
  {
    metric: "lastCandleDate",
    label: "Last stored candle",
    unit: null,
    betterWhen: null,
    read: (_etf, snapshot) => ({ value: snapshot.liquidity.lastCandleDate, reason: "No stored candles; run etf_sync_candles." }),
  },
];

export function buildComparisonTable(
  etfs: EtfRecord[],
  snapshotsBySymbol: Map<string, EtfSnapshot>,
  fundamentalsBySymbol: Map<string, EtfFundamentals>,
): ComparisonRow[] {
  return METRICS.map((definition) => {
    const values: Record<string, CellValue> = {};
    const nullReasons: Record<string, string> = {};
    for (const etf of etfs) {
      const snapshot = snapshotsBySymbol.get(etf.symbol);
      const fundamentals = fundamentalsBySymbol.get(etf.symbol);
      if (snapshot === undefined || fundamentals === undefined) {
        values[etf.symbol] = null;
        nullReasons[etf.symbol] = "Data for this ETF could not be loaded (see failed).";
        continue;
      }
      const cell = definition.read(etf, snapshot, fundamentals);
      values[etf.symbol] = cell.value;
      if (cell.value === null) {
        nullReasons[etf.symbol] = cell.reason ?? "Not available.";
      }
    }
    return { metric: definition.metric, label: definition.label, unit: definition.unit, betterWhen: definition.betterWhen, values, nullReasons };
  });
}

/**
 * Warnings that make numbers less comparable: suspected unadjusted splits, and candles that end
 * earlier than the most recent peer (returns then cover different periods).
 */
export function comparisonWarnings(snapshotsBySymbol: Map<string, EtfSnapshot>): Record<string, string[]> {
  const lastDates = [...snapshotsBySymbol.values()]
    .map((snapshot) => snapshot.liquidity.lastCandleDate)
    .filter((date): date is string => date !== null);
  const newestDate = lastDates.sort().at(-1) ?? null;
  const warnings: Record<string, string[]> = {};
  for (const [symbol, snapshot] of snapshotsBySymbol) {
    const symbolWarnings: string[] = [];
    const suspects = [
      ...snapshot.returns.priceBasis.suspectedCorporateActions,
      ...snapshot.risk.priceBasis.suspectedCorporateActions,
    ].map((action) => action.date);
    if (suspects.length > 0) {
      symbolWarnings.push(`Suspected unadjusted split on ${[...new Set(suspects)].join(", ")}; returns and risk around it are unreliable.`);
    }
    const lastDate = snapshot.liquidity.lastCandleDate;
    if (lastDate !== null && newestDate !== null && lastDate < newestDate) {
      symbolWarnings.push(`Candles end ${lastDate} while a peer's end ${newestDate}; run etf_sync_candles so periods match.`);
    }
    warnings[symbol] = symbolWarnings;
  }
  return warnings;
}
