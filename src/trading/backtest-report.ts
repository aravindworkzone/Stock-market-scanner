/** Performance summary of one BacktestRun. Pure. */
import type { BacktestRun, BacktestTrade, EquityPoint } from "./backtest-engine.js";
import { roundTo } from "./swing-rules.js";

const MILLISECONDS_PER_DAY = 86_400_000;

export function maximumDrawdownPercent(equityCurve: EquityPoint[]): number {
  let peak = Number.NEGATIVE_INFINITY;
  let worstDrawdown = 0;
  for (const point of equityCurve) {
    peak = Math.max(peak, point.equity);
    if (peak > 0) worstDrawdown = Math.max(worstDrawdown, (peak - point.equity) / peak);
  }
  return roundTo(worstDrawdown * 100, 2);
}

export function longestLosingStreak(trades: BacktestTrade[]): number {
  let longest = 0;
  let current = 0;
  for (const trade of trades) {
    current = trade.netProfit < 0 ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  return longest;
}

export function compoundAnnualGrowthPercent(initialEquity: number, finalEquity: number, startDate: string, endDate: string): number | null {
  const calendarDays = (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / MILLISECONDS_PER_DAY;
  if (!(calendarDays > 0) || !(initialEquity > 0) || !(finalEquity > 0)) return null;
  return roundTo((Math.pow(finalEquity / initialEquity, 365.25 / calendarDays) - 1) * 100, 2);
}

export function tradeStatistics(trades: BacktestTrade[]) {
  const winningTrades = trades.filter((trade) => trade.netProfit > 0);
  const grossProfit = winningTrades.reduce((sum, trade) => sum + trade.netProfit, 0);
  const grossLoss = trades.filter((trade) => trade.netProfit < 0).reduce((sum, trade) => sum - trade.netProfit, 0);
  const netProfit = trades.reduce((sum, trade) => sum + trade.netProfit, 0);
  return {
    trades: trades.length,
    winRatePercent: trades.length > 0 ? roundTo((winningTrades.length / trades.length) * 100, 2) : null,
    averageR: trades.length > 0 ? roundTo(trades.reduce((sum, trade) => sum + trade.rMultiple, 0) / trades.length, 3) : null,
    expectancyPerTrade: trades.length > 0 ? roundTo(netProfit / trades.length, 2) : null,
    profitFactor: grossLoss > 0 ? roundTo(grossProfit / grossLoss, 3) : null,
    netProfit: roundTo(netProfit, 2),
    totalCharges: roundTo(trades.reduce((sum, trade) => sum + trade.charges, 0), 2),
  };
}

export function summarizeBacktest(run: BacktestRun) {
  const exitReasons: Record<string, number> = {};
  for (const trade of run.trades) exitReasons[trade.exitReason] = (exitReasons[trade.exitReason] ?? 0) + 1;

  const years = [...new Set(run.equityCurve.map((point) => point.date.slice(0, 4)))].sort();
  const perYear = years.map((year) => {
    const yearCurve = run.equityCurve.filter((point) => point.date.startsWith(year));
    const previousPoint = run.equityCurve.filter((point) => point.date < `${year}-01-01`).at(-1);
    const startEquity = previousPoint?.equity ?? run.initialEquity;
    const endEquity = yearCurve[yearCurve.length - 1].equity;
    return {
      year,
      ...tradeStatistics(run.trades.filter((trade) => trade.exitDate.startsWith(year))),
      returnPercent: roundTo((endEquity / startEquity - 1) * 100, 2),
    };
  });

  return {
    period: { startDate: run.startDate, endDate: run.endDate, tradingDays: run.equityCurve.length },
    initialEquity: run.initialEquity,
    finalEquity: run.finalEquity,
    totalReturnPercent: roundTo((run.finalEquity / run.initialEquity - 1) * 100, 2),
    ...tradeStatistics(run.trades),
    cagrPercent: compoundAnnualGrowthPercent(run.initialEquity, run.finalEquity, run.startDate, run.endDate),
    maximumDrawdownPercent: maximumDrawdownPercent(run.equityCurve),
    longestLosingStreak: longestLosingStreak(run.trades),
    exitReasons,
    signalCounters: run.counters,
    perYear,
  };
}
