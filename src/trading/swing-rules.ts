/**
 * Swing setup rules over daily candles. Pure: everything is computed from the candles passed
 * in, whose last candle is the signal day, so callers control look-ahead by slicing.
 * Indicator values come from the shared get* helpers.
 */
import { AppError } from "../core/errors.js";
import type { AngelOneCandle } from "../types/angelone.js";
import { getEMA } from "../calculators/indicators/ema.js";
import { getRSI } from "../calculators/indicators/rsi.js";
import { getATR } from "../calculators/indicators/atr.js";
import { getVolumeAverage } from "../calculators/indicators/volume-average.js";
import { getSupportResistance } from "../calculators/indicators/support-resistance.js";
import type { StrategyConfig } from "./trading-config.js";

export type SetupType = "breakout" | "pullback";

export interface SupportResistanceLevel {
  price: number;
  touches: number;
  lastTouched: string;
}

export interface SwingSnapshot {
  signalDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  previousClose: number;
  volume: number;
  emaFast: number;
  emaTrendFast: number;
  emaTrendSlow: number;
  rsi: number;
  atr: number;
  /** Average volume of the `volumeAverage` candles before the signal day (the signal day is excluded). */
  priorAverageVolume: number;
  relativeVolume: number | null;
  /** Highest high of the `breakoutLookback` candles before the signal day. */
  priorBreakoutHigh: number;
  /** Mean of close x volume over the last `turnoverAverage` candles, in rupees. */
  averageTurnover: number;
  nearestSupport: number | null;
  nearestResistance: number | null;
  /** Resistance levels above the close, nearest first. */
  resistanceLevels: number[];
  /** Price of the most recently touched support level below the close (the last swing low zone). */
  lastSwingLow: number | null;
}

export interface SetupEvaluation {
  trendIntact: boolean;
  setupType: SetupType | null;
  score: number;
  scoreComponents: Record<string, number>;
  reasons: string[];
}

export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function candleDate(candle: AngelOneCandle): string {
  return String(candle[0]).slice(0, 10);
}

/** Fewest candles computeSwingSnapshot accepts for this strategy. */
export function requiredSnapshotCandles(strategy: StrategyConfig): number {
  const { periods, supportResistance } = strategy;
  return Math.max(
    periods.emaTrendSlow,
    periods.rsi + 1,
    periods.atr + 1,
    periods.volumeAverage + 1,
    periods.breakoutLookback + 1,
    periods.turnoverAverage,
    supportResistance.leftBars + supportResistance.rightBars + 1,
  );
}

export function computeSwingSnapshot(candles: AngelOneCandle[], strategy: StrategyConfig): SwingSnapshot {
  const requiredCandles = requiredSnapshotCandles(strategy);
  if (candles.length < requiredCandles) {
    throw new AppError("NO_DATA", `Insufficient candles. Required: ${requiredCandles}, Available: ${candles.length}.`);
  }
  const { periods, supportResistance } = strategy;
  const signalCandle = candles[candles.length - 1];
  const candlesBeforeSignal = candles.slice(0, -1);

  const priorAverageVolume = getVolumeAverage(candlesBeforeSignal, periods.volumeAverage)["average volume"];
  const volume = Number(signalCandle[5]);
  const priorBreakoutHigh = Math.max(
    ...candlesBeforeSignal.slice(-periods.breakoutLookback).map((candle) => Number(candle[2])),
  );
  const turnoverCandles = candles.slice(-periods.turnoverAverage);
  const averageTurnover =
    turnoverCandles.reduce((sum, candle) => sum + Number(candle[4]) * Number(candle[5]), 0) / turnoverCandles.length;

  const levels = getSupportResistance(
    candles,
    supportResistance.leftBars,
    supportResistance.rightBars,
    supportResistance.tolerancePercent,
  );
  const supportLevels: SupportResistanceLevel[] = levels.supportLevels;
  const mostRecentSupport = [...supportLevels].sort((first, second) =>
    second.lastTouched.localeCompare(first.lastTouched),
  )[0];

  return {
    signalDate: candleDate(signalCandle),
    open: Number(signalCandle[1]),
    high: Number(signalCandle[2]),
    low: Number(signalCandle[3]),
    close: Number(signalCandle[4]),
    previousClose: Number(candlesBeforeSignal[candlesBeforeSignal.length - 1][4]),
    volume,
    emaFast: getEMA(candles, periods.emaFast)["latest ema"],
    emaTrendFast: getEMA(candles, periods.emaTrendFast)["latest ema"],
    emaTrendSlow: getEMA(candles, periods.emaTrendSlow)["latest ema"],
    rsi: getRSI(candles, periods.rsi).value,
    atr: getATR(candles, periods.atr).value,
    priorAverageVolume,
    relativeVolume: priorAverageVolume > 0 ? roundTo(volume / priorAverageVolume, 2) : null,
    priorBreakoutHigh,
    averageTurnover: Math.round(averageTurnover),
    nearestSupport: levels.nearestSupport?.price ?? null,
    nearestResistance: levels.nearestResistance?.price ?? null,
    resistanceLevels: levels.resistanceLevels.map((level: SupportResistanceLevel) => level.price),
    lastSwingLow: mostRecentSupport?.price ?? null,
  };
}

/** Price and liquidity filters; returns the reasons a symbol is excluded (empty when it passes). */
export function universeFilterFailures(snapshot: SwingSnapshot, strategy: StrategyConfig): string[] {
  const failures: string[] = [];
  if (snapshot.close < strategy.universe.minimumPrice) {
    failures.push(`close ${snapshot.close} < minimum price ${strategy.universe.minimumPrice}`);
  }
  if (snapshot.averageTurnover < strategy.universe.minimumAverageTurnover) {
    failures.push(`average turnover ${snapshot.averageTurnover} < minimum ${strategy.universe.minimumAverageTurnover}`);
  }
  return failures;
}

/**
 * Score (0-100) = 40 x setup quality + 30 x trend spread + 30 x candle strength, each part 0..1:
 * - setup quality: breakout = min(relative volume / (2 x volume multiple), 1);
 *   pullback = 1 - (ATR distance to EMA20 or support) / maximum allowed distance.
 * - trend spread: min(((EMA50 - EMA200) / EMA200) / 20%, 1).
 * - candle strength: where the close sits in the signal-day range, (close - low) / (high - low).
 */
export function evaluateSwingSetup(snapshot: SwingSnapshot, strategy: StrategyConfig): SetupEvaluation {
  const { breakout, pullback, periods } = strategy;
  const reasons: string[] = [];
  const atr = snapshot.atr;

  const trendIntact = snapshot.close > snapshot.emaTrendFast && snapshot.emaTrendFast > snapshot.emaTrendSlow;
  reasons.push(
    `${trendIntact ? "trend intact" : "trend broken"}: close ${snapshot.close} > EMA${periods.emaTrendFast} ${snapshot.emaTrendFast} > EMA${periods.emaTrendSlow} ${snapshot.emaTrendSlow} is ${trendIntact}`,
  );
  if (!trendIntact || atr <= 0) {
    return { trendIntact, setupType: null, score: 0, scoreComponents: {}, reasons };
  }

  const atrAboveEmaFast = (snapshot.close - snapshot.emaFast) / atr;
  const breakoutChecks: Array<[boolean, string]> = [
    [snapshot.close > snapshot.priorBreakoutHigh, `close ${snapshot.close} above prior ${periods.breakoutLookback}-day high ${snapshot.priorBreakoutHigh}`],
    [snapshot.relativeVolume !== null && snapshot.relativeVolume >= breakout.volumeMultiple, `volume ${snapshot.relativeVolume}x its ${periods.volumeAverage}-day average (needs >= ${breakout.volumeMultiple}x)`],
    [snapshot.rsi >= breakout.rsiMinimum && snapshot.rsi <= breakout.rsiMaximum, `RSI ${snapshot.rsi} in ${breakout.rsiMinimum}-${breakout.rsiMaximum}`],
    [atrAboveEmaFast <= breakout.maximumAtrAboveEmaFast, `close ${roundTo(atrAboveEmaFast, 2)} ATR above EMA${periods.emaFast} (max ${breakout.maximumAtrAboveEmaFast})`],
  ];

  const distanceToEmaFast = Math.abs(snapshot.close - snapshot.emaFast) / atr;
  const distanceToSupport = snapshot.nearestSupport === null ? Number.POSITIVE_INFINITY : (snapshot.close - snapshot.nearestSupport) / atr;
  const levelDistance = Math.min(distanceToEmaFast, distanceToSupport);
  const bullishClose = snapshot.close > snapshot.open && snapshot.close > snapshot.previousClose;
  const pullbackChecks: Array<[boolean, string]> = [
    [snapshot.rsi >= pullback.rsiMinimum && snapshot.rsi <= pullback.rsiMaximum, `RSI ${snapshot.rsi} in ${pullback.rsiMinimum}-${pullback.rsiMaximum}`],
    [levelDistance <= pullback.maximumAtrFromLevel, `close within ${roundTo(levelDistance, 2)} ATR of EMA${periods.emaFast} or support (max ${pullback.maximumAtrFromLevel})`],
    [bullishClose, `bullish close: close ${snapshot.close} > open ${snapshot.open} and > previous close ${snapshot.previousClose}`],
  ];

  const isBreakout = breakoutChecks.every(([passed]) => passed);
  const isPullback = !isBreakout && pullbackChecks.every(([passed]) => passed);
  const setupType: SetupType | null = isBreakout ? "breakout" : isPullback ? "pullback" : null;
  const describeChecks = (checks: Array<[boolean, string]>) =>
    checks.map(([passed, text]) => `${passed ? "PASS" : "FAIL"} ${text}`);

  if (setupType === null) {
    reasons.push(...describeChecks(breakoutChecks).map((text) => `breakout: ${text}`));
    reasons.push(...describeChecks(pullbackChecks).map((text) => `pullback: ${text}`));
    return { trendIntact, setupType, score: 0, scoreComponents: {}, reasons };
  }
  reasons.push(...describeChecks(setupType === "breakout" ? breakoutChecks : pullbackChecks));

  const setupQuality =
    setupType === "breakout"
      ? Math.min((snapshot.relativeVolume ?? 0) / (2 * breakout.volumeMultiple), 1)
      : Math.max(1 - levelDistance / pullback.maximumAtrFromLevel, 0);
  const trendSpread = Math.min((snapshot.emaTrendFast - snapshot.emaTrendSlow) / snapshot.emaTrendSlow / 0.2, 1);
  const dayRange = snapshot.high - snapshot.low;
  const candleStrength = dayRange > 0 ? (snapshot.close - snapshot.low) / dayRange : 0.5;
  const scoreComponents = {
    setupQuality: roundTo(40 * setupQuality, 2),
    trendSpread: roundTo(30 * trendSpread, 2),
    candleStrength: roundTo(30 * candleStrength, 2),
  };
  const score = roundTo(scoreComponents.setupQuality + scoreComponents.trendSpread + scoreComponents.candleStrength, 2);
  return { trendIntact, setupType, score, scoreComponents, reasons };
}
