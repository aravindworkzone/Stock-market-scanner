/**
 * DEFAULT HYPOTHESES, NOT PROVEN. Every number below is a starting assumption for research;
 * none has been shown to produce an edge. Change them only on out-of-sample evidence.
 * Rules, plans and the backtest take a StrategyConfig, so a weekly or intraday config can reuse them later.
 */

/**
 * How entry/stop/target levels are derived (see computeEntryStopTarget):
 * - "swingLowAndResistance": baseline. Stop = tighter of the ATR stop and the last swing low
 *   (never closer than minimumStopAtrMultiple x ATR); target = nearer of resistance and the ATR target.
 * - "atrOnly": stop and target from ATR multiples only; swing low and resistance are informational.
 */
export type LevelRule = "swingLowAndResistance" | "atrOnly";

/**
 * What to do with candles flagged by the integrity check (src/candles/candle-integrity.ts):
 * - "window": block only signal dates whose look-back (minimumHistoryCandles candles) or holding
 *   period (timeStopTradingDays + 1 candles ahead) touches a blocking finding.
 * - "symbol": drop every symbol with any blocking finding.
 * - "none": use all candles as stored.
 */
export type IntegrityExclusionMode = "window" | "symbol" | "none";

export const SWING_STRATEGY = {
  name: "swing-daily",
  periods: { emaFast: 20, emaTrendFast: 50, emaTrendSlow: 200, rsi: 14, atr: 14, volumeAverage: 20, breakoutLookback: 20, turnoverAverage: 20 },
  universe: { minimumHistoryCandles: 250, minimumPrice: 50, minimumAverageTurnover: 50_000_000 },
  breakout: { volumeMultiple: 1.5, rsiMinimum: 55, rsiMaximum: 75, maximumAtrAboveEmaFast: 1.5 },
  pullback: { rsiMinimum: 40, rsiMaximum: 55, maximumAtrFromLevel: 1 },
  supportResistance: { leftBars: 5, rightBars: 5, tolerancePercent: 1 },
  plan: {
    levelRule: "swingLowAndResistance" as LevelRule,
    tickSize: 0.05,
    stopAtrMultiple: 2,
    minimumStopAtrMultiple: 1,
    targetAtrMultiple: 3,
    timeStopTradingDays: 10,
    riskPercent: 2,
    maximumPositionPercent: 40,
    minimumNetRewardRisk: 2,
  },
  backtest: { slippageBps: 10, maximumOpenPositions: 3, inSampleFraction: 0.7 },
  // Default: exclude flagged windows (data-quality guard, applies to every variant equally).
  dataIntegrity: { exclusionMode: "window" as IntegrityExclusionMode },
};
// plan.tickSize 0.05 is UNVERIFIED: the instrument master tick_size field is stripped (audit B8), so per-symbol ticks are UNKNOWN.
export type StrategyConfig = typeof SWING_STRATEGY;

/**
 * variantB: the ONE pre-registered change to the baseline, chosen before looking at results.
 *
 * Reasoning (logic, not data): under the baseline, target = min(resistance, entry + 3 ATR) and
 * stop = the tighter of 2 ATR and the swing low, so whenever the ATR stop applies the
 * gross reward:risk is at most 3 / 2 = 1.5, below the 2.0 net floor before charges are even
 * counted. The R:R gate then admits only trades whose swing low happens to sit 1-1.5 ATR below
 * entry and whose resistance is far away: the gate, not the setup, selects the trades.
 * variantB makes the gate reachable by construction: stop = 1.5 x ATR14 below entry (it is never
 * closer than 1 x ATR, since 1.5 > 1), target = entry + 3.5 x ATR14, gross R:R = 3.5 / 1.5 = 2.33,
 * leaving room for charges and slippage under the unchanged net R:R >= 2 check. Swing low and
 * resistance are reported but do not move the levels (they made the R:R depend on noisy pivot
 * detection). Everything else is unchanged: setups, 10-day time stop, 2% risk sizing, caps, costs.
 * The multiples 1.5 and 3.5 are round numbers fixed here and must not be tuned on results.
 */
export const SWING_STRATEGY_VARIANT_B: StrategyConfig = {
  ...SWING_STRATEGY,
  name: "swing-daily-variantB",
  plan: { ...SWING_STRATEGY.plan, levelRule: "atrOnly", stopAtrMultiple: 1.5, targetAtrMultiple: 3.5 },
};

/** The two pre-registered variants compared by the evaluation protocol. Add nothing here without a new pre-registration. */
export const SWING_STRATEGY_VARIANTS = {
  baselineVariant: SWING_STRATEGY,
  variantB: SWING_STRATEGY_VARIANT_B,
} as const satisfies Record<string, StrategyConfig>;
export type SwingVariantName = keyof typeof SWING_STRATEGY_VARIANTS;

/** NSE delivery equity charges. UNVERIFIED: inferred from one estimateCharges sample (audit/fixtures, 8,000 INR buy). DP charge on sells is UNKNOWN, so 0. */
export const DELIVERY_CHARGE_RATES = { brokeragePercent: 0.1, brokerageMaximum: 20, sttPercent: 0.1, exchangePercent: 0.00307, sebiPerCrore: 10, stampDutyBuyPercent: 0.015, gstPercent: 18, dpChargePerSell: 0 };
export type ChargeRates = typeof DELIVERY_CHARGE_RATES;

/**
 * Every charge item multiplied by `multiplier`. GST is a percentage of brokerage + exchange + SEBI,
 * so it scales with them and gstPercent stays unchanged; the brokerage cap scales too.
 */
export function scaleChargeRates(rates: ChargeRates, multiplier: number): ChargeRates {
  return {
    brokeragePercent: rates.brokeragePercent * multiplier,
    brokerageMaximum: rates.brokerageMaximum * multiplier,
    sttPercent: rates.sttPercent * multiplier,
    exchangePercent: rates.exchangePercent * multiplier,
    sebiPerCrore: rates.sebiPerCrore * multiplier,
    stampDutyBuyPercent: rates.stampDutyBuyPercent * multiplier,
    gstPercent: rates.gstPercent,
    dpChargePerSell: rates.dpChargePerSell * multiplier,
  };
}
