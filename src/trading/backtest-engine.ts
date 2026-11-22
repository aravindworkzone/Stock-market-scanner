/**
 * Daily-bar backtest engine. Pure and deterministic.
 * - Signals on day t see only candles up to and including t (the generator gets a slice).
 * - A signal places a buy-stop at the plan entry trigger, valid only on the next bar (t+1).
 *   Fill = max(open, trigger) plus slippage, so a gap above the trigger fills at the open;
 *   quantity is re-sized so the risk to the stop stays within the plan risk.
 * - Exits, checked in this order on every later bar: open at/below stop (gap, fill at open),
 *   low at/below stop (fill at stop), open at/above target (fill at open), high at/above target,
 *   then the time stop at the close. The stop is checked before the target, so a bar that
 *   touches both counts as a STOP. On the entry bar only the stop is checked.
 * - 2% risk sizing on mark-to-market equity, charges on both legs, max open positions,
 *   one position per symbol. Open positions are closed at the last close of the run.
 */
import type { AngelOneCandle } from "../types/angelone.js";
import type { ChargeRates, StrategyConfig } from "./trading-config.js";
import { estimateDeliveryCharges } from "./delivery-charges.js";
import { buildTradePlan, type TradePlanInput } from "./trade-plan.js";
import {
  candleDate,
  computeSwingSnapshot,
  evaluateSwingSetup,
  roundTo,
  universeFilterFailures,
} from "./swing-rules.js";

export interface SymbolSeries {
  symbol: string;
  symboltoken: string;
  candles: AngelOneCandle[];
  /** Signal dates excluded by the data-integrity check (no new signal on these dates). */
  blockedSignalDates?: ReadonlySet<string>;
}

export interface SignalCandidate {
  setupType: string;
  score: number;
  planInput: TradePlanInput;
}

/** Called with the candles up to and including the signal day only. */
export type SignalGenerator = (series: SymbolSeries, candlesUpToSignal: AngelOneCandle[], strategy: StrategyConfig) => SignalCandidate | null;

export type ExitReason = "stop" | "stop-gap" | "target" | "target-gap" | "time" | "end-of-test";

export interface BacktestTrade {
  symbol: string;
  setupType: string;
  signalDate: string;
  entryDate: string;
  exitDate: string;
  quantity: number;
  entryPrice: number;
  exitPrice: number;
  stopLoss: number;
  target: number;
  barsHeld: number;
  charges: number;
  netProfit: number;
  initialRisk: number;
  rMultiple: number;
  exitReason: ExitReason;
}

export interface EquityPoint {
  date: string;
  equity: number;
}

export interface BacktestRun {
  startDate: string;
  endDate: string;
  initialEquity: number;
  finalEquity: number;
  trades: BacktestTrade[];
  equityCurve: EquityPoint[];
  signalLog: Array<{ date: string; symbol: string; setupType: string; accepted: boolean }>;
  counters: { signals: number; rejectedPlans: number; skippedForCapacity: number; unfilledOrders: number; gapAboveTargetSkips: number };
}

export interface BacktestSettings {
  initialEquity: number;
  /** First and last dates (YYYY-MM-DD) on which the engine trades; earlier candles are warm-up only. */
  startDate: string;
  endDate: string;
}

interface OpenPosition {
  series: SymbolSeries;
  setupType: string;
  signalDate: string;
  entryDate: string;
  quantity: number;
  entryPrice: number;
  stopLoss: number;
  target: number;
  barsHeld: number;
  buyCharges: number;
  initialRisk: number;
}

interface PendingOrder {
  series: SymbolSeries;
  setupType: string;
  signalDate: string;
  validOnDate: string;
  entryTrigger: number;
  stopLoss: number;
  target: number;
  quantity: number;
  riskBudget: number;
}

/** Default generator: the swing scanner rules (history, price/turnover filters, setup A or B). */
export const swingSignalGenerator: SignalGenerator = (series, candlesUpToSignal, strategy) => {
  if (candlesUpToSignal.length < strategy.universe.minimumHistoryCandles) return null;
  const snapshot = computeSwingSnapshot(candlesUpToSignal, strategy);
  if (universeFilterFailures(snapshot, strategy).length > 0) return null;
  const evaluation = evaluateSwingSetup(snapshot, strategy);
  if (evaluation.setupType === null) return null;
  return {
    setupType: evaluation.setupType,
    score: evaluation.score,
    planInput: {
      symbol: series.symbol,
      symboltoken: series.symboltoken,
      signalDate: snapshot.signalDate,
      signalHigh: snapshot.high,
      atr: snapshot.atr,
      lastSwingLow: snapshot.lastSwingLow,
      resistanceLevels: snapshot.resistanceLevels,
    },
  };
};

/**
 * Caches a generator's output per (symbol token, signal date, signal-relevant config). Signals do not
 * depend on the plan, costs or account, so variant and cost-sensitivity runs can share them.
 * Only valid while the candles of a symbol token do not change between runs.
 */
export function createMemoizedSignalGenerator(signalGenerator: SignalGenerator = swingSignalGenerator): SignalGenerator {
  const cache = new Map<string, SignalCandidate | null>();
  return (series, candlesUpToSignal, strategy) => {
    const signalConfig = JSON.stringify([strategy.periods, strategy.universe, strategy.breakout, strategy.pullback, strategy.supportResistance]);
    const cacheKey = `${series.symboltoken}|${candleDate(candlesUpToSignal[candlesUpToSignal.length - 1])}|${candlesUpToSignal.length}|${signalConfig}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null;
    let signal: SignalCandidate | null;
    try {
      signal = signalGenerator(series, candlesUpToSignal, strategy);
    } catch {
      signal = null;
    }
    cache.set(cacheKey, signal);
    return signal;
  };
}

function withSlippage(price: number, side: "BUY" | "SELL", slippageBps: number): number {
  const factor = slippageBps / 10_000;
  return roundTo(side === "BUY" ? price * (1 + factor) : price * (1 - factor), 4);
}

export function runBacktest(
  seriesList: SymbolSeries[],
  strategy: StrategyConfig,
  rates: ChargeRates,
  settings: BacktestSettings,
  signalGenerator: SignalGenerator = swingSignalGenerator,
): BacktestRun {
  const slippageBps = strategy.backtest.slippageBps;
  const indexByDate = seriesList.map((series) => new Map(series.candles.map((candle, candleIndex) => [candleDate(candle), candleIndex])));
  const tradingDates = [...new Set(seriesList.flatMap((series) => series.candles.map(candleDate)))]
    .filter((date) => date >= settings.startDate && date <= settings.endDate)
    .sort();

  let cash = settings.initialEquity;
  const openPositions = new Map<string, OpenPosition>();
  let pendingOrders: PendingOrder[] = [];
  const lastClose = new Map<string, number>();
  const trades: BacktestTrade[] = [];
  const equityCurve: EquityPoint[] = [];
  const signalLog: BacktestRun["signalLog"] = [];
  const counters = { signals: 0, rejectedPlans: 0, skippedForCapacity: 0, unfilledOrders: 0, gapAboveTargetSkips: 0 };

  const markToMarketEquity = () => {
    let equity = cash;
    for (const position of openPositions.values()) {
      equity += position.quantity * (lastClose.get(position.series.symboltoken) ?? position.entryPrice);
    }
    return equity;
  };

  const closePosition = (position: OpenPosition, exitDate: string, rawExitPrice: number, exitReason: ExitReason) => {
    const exitPrice = withSlippage(rawExitPrice, "SELL", slippageBps);
    const sellCharges = estimateDeliveryCharges("SELL", position.quantity, exitPrice, rates).totalCharges;
    cash += position.quantity * exitPrice - sellCharges;
    const charges = roundTo(position.buyCharges + sellCharges, 4);
    const netProfit = roundTo(position.quantity * (exitPrice - position.entryPrice) - charges, 4);
    trades.push({
      symbol: position.series.symbol,
      setupType: position.setupType,
      signalDate: position.signalDate,
      entryDate: position.entryDate,
      exitDate,
      quantity: position.quantity,
      entryPrice: position.entryPrice,
      exitPrice,
      stopLoss: position.stopLoss,
      target: position.target,
      barsHeld: position.barsHeld,
      charges,
      netProfit,
      initialRisk: roundTo(position.initialRisk, 4),
      rMultiple: position.initialRisk > 0 ? roundTo(netProfit / position.initialRisk, 4) : 0,
      exitReason,
    });
    openPositions.delete(position.series.symboltoken);
  };

  for (const date of tradingDates) {
    // 1. Exits for positions entered on earlier bars.
    for (const position of [...openPositions.values()]) {
      const seriesIndex = seriesList.indexOf(position.series);
      const candleIndex = indexByDate[seriesIndex].get(date);
      if (candleIndex === undefined) continue;
      const [, open, high, low, close] = position.series.candles[candleIndex];
      position.barsHeld++;
      if (open <= position.stopLoss) closePosition(position, date, open, "stop-gap");
      else if (low <= position.stopLoss) closePosition(position, date, position.stopLoss, "stop");
      else if (open >= position.target) closePosition(position, date, open, "target-gap");
      else if (high >= position.target) closePosition(position, date, position.target, "target");
      else if (position.barsHeld >= strategy.plan.timeStopTradingDays) closePosition(position, date, close, "time");
    }

    // 2. Fill or expire pending orders (valid on the bar after the signal only).
    const stillPending: PendingOrder[] = [];
    for (const order of pendingOrders) {
      if (order.validOnDate > date) {
        stillPending.push(order);
        continue;
      }
      const seriesIndex = seriesList.indexOf(order.series);
      const candleIndex = indexByDate[seriesIndex].get(date);
      if (order.validOnDate < date || candleIndex === undefined) {
        counters.unfilledOrders++;
        continue;
      }
      const [, open, high, low, close] = order.series.candles[candleIndex];
      if (high < order.entryTrigger) {
        counters.unfilledOrders++;
        continue;
      }
      const entryPrice = withSlippage(Math.max(open, order.entryTrigger), "BUY", slippageBps);
      if (entryPrice >= order.target) {
        counters.gapAboveTargetSkips++;
        continue;
      }
      let quantity = Math.min(order.quantity, Math.floor(order.riskBudget / (entryPrice - order.stopLoss)));
      while (quantity > 0 && quantity * entryPrice + estimateDeliveryCharges("BUY", quantity, entryPrice, rates).totalCharges > cash) {
        quantity--;
      }
      if (quantity < 1) {
        counters.unfilledOrders++;
        continue;
      }
      const buyCharges = estimateDeliveryCharges("BUY", quantity, entryPrice, rates).totalCharges;
      cash -= quantity * entryPrice + buyCharges;
      const position: OpenPosition = {
        series: order.series,
        setupType: order.setupType,
        signalDate: order.signalDate,
        entryDate: date,
        quantity,
        entryPrice,
        stopLoss: order.stopLoss,
        target: order.target,
        barsHeld: 1,
        buyCharges,
        initialRisk: quantity * (entryPrice - order.stopLoss),
      };
      openPositions.set(order.series.symboltoken, position);
      if (low <= order.stopLoss) closePosition(position, date, order.stopLoss, "stop");
      else if (position.barsHeld >= strategy.plan.timeStopTradingDays) closePosition(position, date, close, "time");
    }
    pendingOrders = stillPending;

    // 3. Mark to market at the close.
    seriesList.forEach((series, seriesIndex) => {
      const candleIndex = indexByDate[seriesIndex].get(date);
      if (candleIndex !== undefined) lastClose.set(series.symboltoken, series.candles[candleIndex][4]);
    });
    const equity = markToMarketEquity();
    equityCurve.push({ date, equity: roundTo(equity, 2) });

    // 4. Signals on today's close, using candles up to today only.
    if (date === settings.endDate) continue;
    const candidates: Array<{ series: SymbolSeries; signal: SignalCandidate; nextDate: string | null }> = [];
    seriesList.forEach((series, seriesIndex) => {
      const candleIndex = indexByDate[seriesIndex].get(date);
      if (candleIndex === undefined) return;
      if (openPositions.has(series.symboltoken) || pendingOrders.some((order) => order.series === series)) return;
      if (series.blockedSignalDates?.has(date)) return;
      let signal: SignalCandidate | null = null;
      try {
        signal = signalGenerator(series, series.candles.slice(0, candleIndex + 1), strategy);
      } catch {
        signal = null;
      }
      if (signal === null) return;
      const nextCandle = series.candles[candleIndex + 1];
      candidates.push({ series, signal, nextDate: nextCandle === undefined ? null : candleDate(nextCandle) });
    });
    candidates.sort((first, second) => second.signal.score - first.signal.score || first.series.symbol.localeCompare(second.series.symbol));

    for (const { series, signal, nextDate } of candidates) {
      counters.signals++;
      const plan = buildTradePlan(signal.planInput, { equity, availableCash: cash }, strategy, rates);
      signalLog.push({ date, symbol: series.symbol, setupType: signal.setupType, accepted: plan.accepted });
      if (!plan.accepted) {
        counters.rejectedPlans++;
        continue;
      }
      if (openPositions.size + pendingOrders.length >= strategy.backtest.maximumOpenPositions) {
        counters.skippedForCapacity++;
        continue;
      }
      if (nextDate === null || nextDate > settings.endDate) {
        counters.unfilledOrders++;
        continue;
      }
      pendingOrders.push({
        series,
        setupType: signal.setupType,
        signalDate: date,
        validOnDate: nextDate,
        entryTrigger: plan.entryTrigger,
        stopLoss: plan.stopLoss,
        target: plan.target,
        quantity: plan.quantity,
        riskBudget: (equity * strategy.plan.riskPercent) / 100,
      });
    }
  }

  const endDate = tradingDates[tradingDates.length - 1] ?? settings.endDate;
  for (const position of [...openPositions.values()]) {
    closePosition(position, endDate, lastClose.get(position.series.symboltoken) ?? position.entryPrice, "end-of-test");
  }
  if (equityCurve.length > 0) {
    equityCurve[equityCurve.length - 1] = { date: endDate, equity: roundTo(cash, 2) };
  }

  return {
    startDate: tradingDates[0] ?? settings.startDate,
    endDate,
    initialEquity: settings.initialEquity,
    finalEquity: roundTo(cash, 2),
    trades,
    equityCurve,
    signalLog,
    counters,
  };
}

/** Trading dates on which at least one symbol has enough history to signal, split chronologically. */
export function splitInSampleOutOfSample(seriesList: SymbolSeries[], strategy: StrategyConfig) {
  const firstTradableDates = seriesList
    .filter((series) => series.candles.length > strategy.universe.minimumHistoryCandles)
    .map((series) => candleDate(series.candles[strategy.universe.minimumHistoryCandles - 1]));
  if (firstTradableDates.length === 0) return null;
  const firstTradableDate = firstTradableDates.sort()[0];
  const tradableDates = [...new Set(seriesList.flatMap((series) => series.candles.map(candleDate)))]
    .filter((date) => date >= firstTradableDate)
    .sort();
  if (tradableDates.length < 2) return null;
  const splitIndex = Math.max(1, Math.min(tradableDates.length - 1, Math.floor(tradableDates.length * strategy.backtest.inSampleFraction)));
  return {
    inSample: { startDate: tradableDates[0], endDate: tradableDates[splitIndex - 1], dateCount: splitIndex },
    outOfSample: { startDate: tradableDates[splitIndex], endDate: tradableDates[tradableDates.length - 1], dateCount: tradableDates.length - splitIndex },
  };
}
