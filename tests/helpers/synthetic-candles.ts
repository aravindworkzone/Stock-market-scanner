import type { AngelOneCandle } from "../../src/types/angelone.js";

const FIRST_DATE_MILLISECONDS = Date.parse("2024-01-01T00:00:00Z");

export function syntheticDate(dayIndex: number): string {
  return new Date(FIRST_DATE_MILLISECONDS + dayIndex * 86_400_000).toISOString().slice(0, 10);
}

export function syntheticCandle(dayIndex: number, open: number, high: number, low: number, close: number, volume: number): AngelOneCandle {
  return [`${syntheticDate(dayIndex)}T00:00:00+05:30`, open, high, low, close, volume];
}

export interface TrendSeriesSettings {
  candleCount: number;
  startPrice: number;
  /** Daily log drift, e.g. 0.002 for a steady uptrend. */
  dailyDrift: number;
  /** Relative size of the sine wiggle around the trend, e.g. 0.02. */
  wiggleAmplitude: number;
  wigglePeriodDays: number;
  volume: number;
}

/** Deterministic trending series with a sine wiggle; open = previous close, high/low 0.5% outside the body. */
export function trendingCandles(settings: TrendSeriesSettings): AngelOneCandle[] {
  const candles: AngelOneCandle[] = [];
  let previousClose = settings.startPrice;
  for (let dayIndex = 0; dayIndex < settings.candleCount; dayIndex++) {
    const trendPrice = settings.startPrice * Math.exp(settings.dailyDrift * dayIndex);
    const close = round2(trendPrice * (1 + settings.wiggleAmplitude * Math.sin((2 * Math.PI * dayIndex) / settings.wigglePeriodDays)));
    const open = round2(previousClose);
    candles.push(syntheticCandle(dayIndex, open, round2(Math.max(open, close) * 1.005), round2(Math.min(open, close) * 0.995), close, settings.volume));
    previousClose = close;
  }
  return candles;
}

/** Continues a series from its last close with a new drift and wiggle (e.g. a sideways consolidation). */
export function extendCandles(candles: AngelOneCandle[], settings: Omit<TrendSeriesSettings, "startPrice">): AngelOneCandle[] {
  const firstDayIndex = candles.length;
  let previousClose = Number(candles[candles.length - 1][4]);
  const startPrice = previousClose;
  const extension: AngelOneCandle[] = [];
  for (let stepIndex = 1; stepIndex <= settings.candleCount; stepIndex++) {
    const trendPrice = startPrice * Math.exp(settings.dailyDrift * stepIndex);
    const close = round2(trendPrice * (1 + settings.wiggleAmplitude * Math.sin((2 * Math.PI * stepIndex) / settings.wigglePeriodDays)));
    const open = round2(previousClose);
    extension.push(syntheticCandle(firstDayIndex + stepIndex - 1, open, round2(Math.max(open, close) * 1.005), round2(Math.min(open, close) * 0.995), close, settings.volume));
    previousClose = close;
  }
  return [...candles, ...extension];
}

/** Appends one candle after the series (next calendar day). */
export function appendCandle(candles: AngelOneCandle[], open: number, high: number, low: number, close: number, volume: number): AngelOneCandle[] {
  return [...candles, syntheticCandle(candles.length, open, high, low, close, volume)];
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
