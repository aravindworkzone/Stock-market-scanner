/**
 * Trade plan for one long swing candidate. Pure: takes the signal-day values, the account and a
 * StrategyConfig, so other timeframes can reuse it with their own config.
 */
import type { ChargeRates, StrategyConfig } from "./trading-config.js";
import { estimateDeliveryCharges, roundTripCharges } from "./delivery-charges.js";
import { roundTo } from "./swing-rules.js";

export interface TradePlanInput {
  symbol: string;
  symboltoken: string;
  signalDate: string;
  signalHigh: number;
  atr: number;
  lastSwingLow: number | null;
  /** Resistance prices above the signal close, any order. */
  resistanceLevels: number[];
}

export interface AccountState {
  equity: number;
  availableCash: number;
}

export interface TradePlan {
  symbol: string;
  symboltoken: string;
  signalDate: string;
  accepted: boolean;
  rejectionReasons: string[];
  entryTrigger: number;
  stopLoss: number;
  stopBasis: string;
  target: number;
  targetBasis: string;
  timeStopTradingDays: number;
  quantity: number;
  quantityLimitedBy: string;
  cashNeeded: number;
  /** Loss at the stop including round-trip charges (before slippage and gaps). */
  riskAmount: number;
  grossReward: number;
  roundTripChargesAtTarget: number;
  roundTripChargesAtStop: number;
  netReward: number;
  netRewardRisk: number | null;
  notes: string[];
}

export const STOP_NOT_GUARANTEED_NOTE =
  "Stops are not guaranteed: the price can gap through the stop (overnight news, results, circuit limits), so the realised loss can be larger than riskAmount.";

function floorToTick(price: number, tickSize: number): number {
  return roundTo(Math.floor(roundTo(price / tickSize, 6)) * tickSize, 2);
}

function ceilToTick(price: number, tickSize: number): number {
  return roundTo(Math.ceil(roundTo(price / tickSize, 6)) * tickSize, 2);
}

/**
 * Entry = signal-day high + one tick.
 * levelRule "swingLowAndResistance" (baseline):
 *   Stop = the tighter (higher) of entry - stopAtrMultiple x ATR and the last swing low,
 *   but never closer to entry than minimumStopAtrMultiple x ATR.
 *   Target = the nearer of the nearest resistance above entry and entry + targetAtrMultiple x ATR.
 * levelRule "atrOnly" (variantB):
 *   Stop = entry - max(stopAtrMultiple, minimumStopAtrMultiple) x ATR; target = entry + targetAtrMultiple x ATR.
 *   The swing low and the nearest resistance are only mentioned in the basis text.
 */
export function computeEntryStopTarget(input: TradePlanInput, strategy: StrategyConfig) {
  const { tickSize, stopAtrMultiple, minimumStopAtrMultiple, targetAtrMultiple } = strategy.plan;
  const entryTrigger = roundTo(input.signalHigh + tickSize, 2);

  if (strategy.plan.levelRule === "atrOnly") {
    const stopMultiple = Math.max(stopAtrMultiple, minimumStopAtrMultiple);
    const swingLowText = input.lastSwingLow !== null && input.lastSwingLow < entryTrigger ? `last swing low ${input.lastSwingLow}` : "no swing low below entry";
    const resistanceAboveEntry = input.resistanceLevels.filter((price) => price > entryTrigger);
    const resistanceText = resistanceAboveEntry.length > 0 ? `nearest resistance ${Math.min(...resistanceAboveEntry)}` : "no resistance above entry";
    return {
      entryTrigger,
      stopLoss: floorToTick(entryTrigger - stopMultiple * input.atr, tickSize),
      stopBasis: `${stopMultiple}x ATR below entry (${swingLowText}; informational only)`,
      target: floorToTick(entryTrigger + targetAtrMultiple * input.atr, tickSize),
      targetBasis: `${targetAtrMultiple}x ATR above entry (${resistanceText}; informational only, no cap)`,
    };
  }

  const atrStop = entryTrigger - stopAtrMultiple * input.atr;
  const swingStopUsable = input.lastSwingLow !== null && input.lastSwingLow < entryTrigger;
  let rawStop = atrStop;
  let stopBasis = `${stopAtrMultiple}x ATR below entry`;
  if (swingStopUsable && (input.lastSwingLow as number) > atrStop) {
    rawStop = input.lastSwingLow as number;
    stopBasis = "last swing low (tighter than the ATR stop)";
  }
  const furthestAllowedStop = entryTrigger - minimumStopAtrMultiple * input.atr;
  if (rawStop > furthestAllowedStop) {
    rawStop = furthestAllowedStop;
    stopBasis = `widened to ${minimumStopAtrMultiple}x ATR (swing low was closer than that)`;
  }
  const stopLoss = floorToTick(rawStop, tickSize);

  const atrTarget = entryTrigger + targetAtrMultiple * input.atr;
  const resistanceAboveEntry = input.resistanceLevels.filter((price) => price > entryTrigger);
  const nearestResistance = resistanceAboveEntry.length > 0 ? Math.min(...resistanceAboveEntry) : null;
  const useResistance = nearestResistance !== null && nearestResistance < atrTarget;
  const target = useResistance ? floorToTick(nearestResistance as number, tickSize) : floorToTick(atrTarget, tickSize);
  const targetBasis = useResistance ? "nearest resistance above entry" : `${targetAtrMultiple}x ATR above entry`;

  return { entryTrigger, stopLoss, stopBasis, target, targetBasis };
}

/**
 * Quantity = floor(riskPercent of equity / (entry - stop)), capped by maximumPositionPercent of
 * equity and by available cash (including buy charges).
 */
export function computeQuantity(entryTrigger: number, stopLoss: number, account: AccountState, strategy: StrategyConfig, rates: ChargeRates) {
  const perShareRisk = entryTrigger - stopLoss;
  if (!(perShareRisk > 0) || !(account.equity > 0)) {
    return { quantity: 0, quantityLimitedBy: "invalid risk or equity" };
  }
  const riskQuantity = Math.floor((account.equity * strategy.plan.riskPercent) / 100 / perShareRisk);
  const positionCapQuantity = Math.floor((account.equity * strategy.plan.maximumPositionPercent) / 100 / entryTrigger);
  let cashQuantity = Math.floor(Math.max(account.availableCash, 0) / entryTrigger);
  while (cashQuantity > 0 && cashQuantity * entryTrigger + estimateDeliveryCharges("BUY", cashQuantity, entryTrigger, rates).totalCharges > account.availableCash) {
    cashQuantity--;
  }
  const quantity = Math.max(Math.min(riskQuantity, positionCapQuantity, cashQuantity), 0);
  const quantityLimitedBy =
    quantity === riskQuantity
      ? `${strategy.plan.riskPercent}% risk`
      : quantity === positionCapQuantity
        ? `${strategy.plan.maximumPositionPercent}% position cap`
        : "available cash";
  return { quantity, quantityLimitedBy };
}

export function buildTradePlan(input: TradePlanInput, account: AccountState, strategy: StrategyConfig, rates: ChargeRates): TradePlan {
  const levels = computeEntryStopTarget(input, strategy);
  const { quantity, quantityLimitedBy } = computeQuantity(levels.entryTrigger, levels.stopLoss, account, strategy, rates);

  const chargesAtTarget = quantity > 0 ? roundTripCharges(quantity, levels.entryTrigger, levels.target, rates) : 0;
  const chargesAtStop = quantity > 0 ? roundTripCharges(quantity, levels.entryTrigger, levels.stopLoss, rates) : 0;
  const grossReward = roundTo(quantity * (levels.target - levels.entryTrigger), 2);
  const netReward = roundTo(grossReward - chargesAtTarget, 2);
  const riskAmount = roundTo(quantity * (levels.entryTrigger - levels.stopLoss) + chargesAtStop, 2);
  const netRewardRisk = quantity > 0 && riskAmount > 0 ? roundTo(netReward / riskAmount, 2) : null;

  const rejectionReasons: string[] = [];
  if (quantity < 1) {
    rejectionReasons.push(`quantity ${quantity} < 1 (limited by ${quantityLimitedBy})`);
  }
  if (netRewardRisk === null || netRewardRisk < strategy.plan.minimumNetRewardRisk) {
    rejectionReasons.push(`net reward:risk ${netRewardRisk ?? "n/a"} < ${strategy.plan.minimumNetRewardRisk} after charges`);
  }

  return {
    symbol: input.symbol,
    symboltoken: input.symboltoken,
    signalDate: input.signalDate,
    accepted: rejectionReasons.length === 0,
    rejectionReasons,
    ...levels,
    timeStopTradingDays: strategy.plan.timeStopTradingDays,
    quantity,
    quantityLimitedBy,
    cashNeeded: quantity > 0 ? roundTo(quantity * levels.entryTrigger + estimateDeliveryCharges("BUY", quantity, levels.entryTrigger, rates).totalCharges, 2) : 0,
    riskAmount,
    grossReward,
    roundTripChargesAtTarget: chargesAtTarget,
    roundTripChargesAtStop: chargesAtStop,
    netReward,
    netRewardRisk,
    notes: [
      STOP_NOT_GUARANTEED_NOTE,
      `Entry only if price trades at or above ${levels.entryTrigger} on the next session; exit at the close after ${strategy.plan.timeStopTradingDays} trading days if neither stop nor target is hit.`,
      "Charges use UNVERIFIED rates (trading-config.ts); the DP charge on the sell is UNKNOWN and not included.",
    ],
  };
}
