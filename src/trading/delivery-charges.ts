/**
 * NSE delivery equity charges for one order leg. Pure. Rates come from ChargeRates
 * (UNVERIFIED, see trading-config.ts). Each item is rounded to 4 decimals and the total is the
 * sum of the rounded items, which reproduces the audit estimateCharges sample exactly.
 */
import type { ChargeRates } from "./trading-config.js";

export type TradeSide = "BUY" | "SELL";

export interface ChargeBreakdown {
  side: TradeSide;
  tradeValue: number;
  brokerage: number;
  securitiesTransactionTax: number;
  exchangeTransactionCharge: number;
  sebiFee: number;
  stampDuty: number;
  goodsAndServicesTax: number;
  depositoryCharge: number;
  totalCharges: number;
}

function roundToFourDecimals(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function estimateDeliveryCharges(side: TradeSide, quantity: number, price: number, rates: ChargeRates): ChargeBreakdown {
  const tradeValue = quantity * price;
  const brokerage = roundToFourDecimals(Math.min((tradeValue * rates.brokeragePercent) / 100, rates.brokerageMaximum));
  const securitiesTransactionTax = roundToFourDecimals((tradeValue * rates.sttPercent) / 100);
  const exchangeTransactionCharge = roundToFourDecimals((tradeValue * rates.exchangePercent) / 100);
  const sebiFee = roundToFourDecimals((tradeValue * rates.sebiPerCrore) / 10_000_000);
  const stampDuty = side === "BUY" ? roundToFourDecimals((tradeValue * rates.stampDutyBuyPercent) / 100) : 0;
  const goodsAndServicesTax = roundToFourDecimals(((brokerage + exchangeTransactionCharge + sebiFee) * rates.gstPercent) / 100);
  const depositoryCharge = side === "SELL" ? rates.dpChargePerSell : 0;
  const totalCharges = roundToFourDecimals(
    brokerage + securitiesTransactionTax + exchangeTransactionCharge + sebiFee + stampDuty + goodsAndServicesTax + depositoryCharge,
  );
  return {
    side,
    tradeValue,
    brokerage,
    securitiesTransactionTax,
    exchangeTransactionCharge,
    sebiFee,
    stampDuty,
    goodsAndServicesTax,
    depositoryCharge,
    totalCharges,
  };
}

/** Buy at entryPrice and sell at exitPrice, same quantity. */
export function roundTripCharges(quantity: number, entryPrice: number, exitPrice: number, rates: ChargeRates): number {
  return roundToFourDecimals(
    estimateDeliveryCharges("BUY", quantity, entryPrice, rates).totalCharges +
      estimateDeliveryCharges("SELL", quantity, exitPrice, rates).totalCharges,
  );
}
