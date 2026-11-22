import type { AngelOneCandle } from "../../src/types/angelone.js";
import { appendCandle, extendCandles, round2, trendingCandles } from "./synthetic-candles.js";
import { computeSwingSnapshot } from "../../src/trading/swing-rules.js";
import { SWING_STRATEGY } from "../../src/trading/trading-config.js";

/** 250-day uptrend (close ~140 -> 160, RSI in the 40s-60s at the wiggles). */
export function uptrendCandles(): AngelOneCandle[] {
  return trendingCandles({ candleCount: 250, startPrice: 100, dailyDrift: 0.002, wiggleAmplitude: 0.02, wigglePeriodDays: 10, volume: 1_000_000 });
}

/** Uptrend, 30-day sideways range, then a close 0.5% above the range high on 2x volume (Setup A). */
export function breakoutCandles(): AngelOneCandle[] {
  const base = extendCandles(uptrendCandles(), { candleCount: 30, dailyDrift: 0.0003, wiggleAmplitude: 0.012, wigglePeriodDays: 8, volume: 1_000_000 });
  const lastClose = Number(base[base.length - 1][4]);
  const breakoutClose = round2(computeSwingSnapshot(base, SWING_STRATEGY).priorBreakoutHigh * 1.005);
  return appendCandle(base, lastClose, round2(breakoutClose * 1.002), round2(lastClose * 0.997), breakoutClose, 2_000_000);
}

/** The sideways range without the breakout day (trend intact, no setup). */
export function rangeWithoutSetupCandles(): AngelOneCandle[] {
  return breakoutCandles().slice(0, -1);
}

/** Uptrend, a 7-day dip toward EMA20, then a bullish close (Setup B). */
export function pullbackCandles(): AngelOneCandle[] {
  const dip = extendCandles(uptrendCandles(), { candleCount: 7, dailyDrift: -0.003, wiggleAmplitude: 0.004, wigglePeriodDays: 6, volume: 1_000_000 });
  const lastClose = Number(dip[dip.length - 1][4]);
  return appendCandle(dip, round2(lastClose * 0.998), round2(lastClose * 1.012), round2(lastClose * 0.995), round2(lastClose * 1.01), 1_100_000);
}

/** Same candles with every price divided by `divisor` (volume unchanged). */
export function scalePrices(candles: AngelOneCandle[], divisor: number): AngelOneCandle[] {
  return candles.map(([timestamp, open, high, low, close, volume]) => [
    timestamp, round2(open / divisor), round2(high / divisor), round2(low / divisor), round2(close / divisor), volume,
  ]);
}
