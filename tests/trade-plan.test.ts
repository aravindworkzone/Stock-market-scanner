import { describe, expect, it } from "vitest";
import { DELIVERY_CHARGE_RATES, SWING_STRATEGY } from "../src/trading/trading-config.js";
import { estimateDeliveryCharges, roundTripCharges } from "../src/trading/delivery-charges.js";
import {
  buildTradePlan,
  computeEntryStopTarget,
  computeQuantity,
  STOP_NOT_GUARANTEED_NOTE,
  type TradePlanInput,
} from "../src/trading/trade-plan.js";
import { loadAuditFixture } from "./helpers/audit-fixtures.js";

interface ChargeItem {
  amount: number;
  breakup: ChargeItem[] | null;
}

const estimateChargesFixture = loadAuditFixture("estimateCharges") as {
  data: { summary: { total_charges: number; trade_value: number; breakup: ChargeItem[] } };
};

function planInput(overrides: Partial<TradePlanInput> = {}): TradePlanInput {
  return {
    symbol: "TEST",
    symboltoken: "1",
    signalDate: "2026-11-20",
    signalHigh: 100,
    atr: 2,
    lastSwingLow: null,
    resistanceLevels: [],
    ...overrides,
  };
}

describe("estimateDeliveryCharges vs the audit estimateCharges fixture (10 x 800 NSE delivery BUY)", () => {
  const charges = estimateDeliveryCharges("BUY", 10, 800, DELIVERY_CHARGE_RATES);
  const summary = estimateChargesFixture.data.summary;

  it("matches the total and trade value exactly", () => {
    expect(charges.tradeValue).toBe(summary.trade_value);
    expect(charges.totalCharges).toBe(summary.total_charges);
  });

  it("matches every amount in the fixture breakup (labels were redacted; mapping inferred)", () => {
    const [sttItem, otherChargesItem, brokerageWithTaxItem] = summary.breakup;
    expect(charges.securitiesTransactionTax).toBe(sttItem.amount);
    const otherAmounts = (otherChargesItem.breakup ?? []).map((item) => item.amount);
    expect(otherAmounts).toEqual([charges.exchangeTransactionCharge, charges.stampDuty, 0, charges.sebiFee]);
    expect(charges.exchangeTransactionCharge + charges.stampDuty + charges.sebiFee).toBeCloseTo(otherChargesItem.amount, 10);
    expect((brokerageWithTaxItem.breakup ?? []).map((item) => item.amount)).toEqual([charges.brokerage, charges.goodsAndServicesTax]);
  });

  it("caps brokerage at 20 rupees, charges no stamp duty on the sell, and adds the configured DP charge", () => {
    const largeBuy = estimateDeliveryCharges("BUY", 1000, 800, DELIVERY_CHARGE_RATES);
    expect(largeBuy.brokerage).toBe(20);
    const sell = estimateDeliveryCharges("SELL", 10, 800, DELIVERY_CHARGE_RATES);
    expect(sell.stampDuty).toBe(0);
    expect(sell.totalCharges).toBe(17.7392);
    const sellWithDepository = estimateDeliveryCharges("SELL", 10, 800, { ...DELIVERY_CHARGE_RATES, dpChargePerSell: 15.93 });
    expect(sellWithDepository.totalCharges).toBe(33.6692);
  });

  it("adds both legs for a round trip", () => {
    expect(roundTripCharges(10, 800, 800, DELIVERY_CHARGE_RATES)).toBe(36.6784);
  });
});

describe("computeEntryStopTarget", () => {
  it("enters one tick above the signal high and uses 2x ATR when there is no swing low", () => {
    expect(computeEntryStopTarget(planInput(), SWING_STRATEGY)).toMatchObject({
      entryTrigger: 100.05,
      stopLoss: 96.05,
      target: 106.05,
      targetBasis: "3x ATR above entry",
    });
  });

  it("keeps the 2x ATR stop when the swing low is further away", () => {
    expect(computeEntryStopTarget(planInput({ lastSwingLow: 90 }), SWING_STRATEGY).stopLoss).toBe(96.05);
  });

  it("uses the swing low when it is tighter than 2x ATR", () => {
    const levels = computeEntryStopTarget(planInput({ lastSwingLow: 97 }), SWING_STRATEGY);
    expect(levels.stopLoss).toBe(97);
    expect(levels.stopBasis).toMatch(/swing low/);
  });

  it("never puts the stop closer than 1x ATR", () => {
    const levels = computeEntryStopTarget(planInput({ lastSwingLow: 99.5 }), SWING_STRATEGY);
    expect(levels.stopLoss).toBe(98.05);
    expect(levels.stopBasis).toMatch(/widened/);
  });

  it("targets the nearest resistance above entry when it is closer than 3x ATR, ignoring levels below entry", () => {
    const levels = computeEntryStopTarget(planInput({ resistanceLevels: [99, 104.03, 105] }), SWING_STRATEGY);
    expect(levels.target).toBe(104);
    expect(levels.targetBasis).toBe("nearest resistance above entry");
    expect(computeEntryStopTarget(planInput({ resistanceLevels: [120] }), SWING_STRATEGY).target).toBe(106.05);
  });
});

describe("computeQuantity", () => {
  it("sizes to 2% risk of equity", () => {
    // 2% of 100,000 = 2,000; 2,000 / (100 - 90) = 200, below the 40% cap of 40,000 / 100 = 400.
    expect(computeQuantity(100, 90, { equity: 100_000, availableCash: 100_000 }, SWING_STRATEGY, DELIVERY_CHARGE_RATES)).toEqual({
      quantity: 200,
      quantityLimitedBy: "2% risk",
    });
  });

  it("caps at 40% of equity per position", () => {
    expect(computeQuantity(100, 96, { equity: 100_000, availableCash: 100_000 }, SWING_STRATEGY, DELIVERY_CHARGE_RATES)).toEqual({
      quantity: 400,
      quantityLimitedBy: "40% position cap",
    });
  });

  it("caps by available cash including buy charges", () => {
    // 10,000 / 100 = 100 shares, but 100 x 100 + charges > 10,000, so 99.
    expect(computeQuantity(100, 96, { equity: 100_000, availableCash: 10_000 }, SWING_STRATEGY, DELIVERY_CHARGE_RATES)).toEqual({
      quantity: 99,
      quantityLimitedBy: "available cash",
    });
  });
});

describe("buildTradePlan", () => {
  it("accepts a plan with net reward:risk >= 2 and reports every amount", () => {
    // entry 101.00, swing-low stop 98 (= 1 ATR), target 101 + 3 x 3 = 110, quantity capped at 40% -> 396.
    const plan = buildTradePlan(
      planInput({ signalHigh: 100.95, atr: 3, lastSwingLow: 98 }),
      { equity: 100_000, availableCash: 100_000 },
      SWING_STRATEGY,
      DELIVERY_CHARGE_RATES,
    );
    expect(plan).toMatchObject({
      accepted: true,
      rejectionReasons: [],
      entryTrigger: 101,
      stopLoss: 98,
      target: 110,
      timeStopTradingDays: 10,
      quantity: 396,
      quantityLimitedBy: "40% position cap",
      cashNeeded: 40_067.09,
      grossReward: 3_564,
      roundTripChargesAtTarget: 139.881,
      roundTripChargesAtStop: 134.9511,
      netReward: 3_424.12,
      riskAmount: 1_322.95,
      netRewardRisk: 2.59,
    });
    expect(plan.notes).toContain(STOP_NOT_GUARANTEED_NOTE);
  });

  it("rejects when net reward:risk after charges is below 2 (2x ATR stop vs 3x ATR target)", () => {
    const plan = buildTradePlan(planInput(), { equity: 100_000, availableCash: 100_000 }, SWING_STRATEGY, DELIVERY_CHARGE_RATES);
    expect(plan.accepted).toBe(false);
    expect(plan.netRewardRisk).toBeLessThan(1.5);
    expect(plan.rejectionReasons[0]).toMatch(/net reward:risk .* < 2 after charges/);
  });

  it("rejects when the quantity is below 1", () => {
    const plan = buildTradePlan(planInput({ signalHigh: 100.95, atr: 3, lastSwingLow: 98 }), { equity: 100_000, availableCash: 50 }, SWING_STRATEGY, DELIVERY_CHARGE_RATES);
    expect(plan.accepted).toBe(false);
    expect(plan.quantity).toBe(0);
    expect(plan.rejectionReasons[0]).toMatch(/quantity 0 < 1/);
  });
});

describe("variantB levels (pre-registered: 1.5 ATR stop, 3.5 ATR target, ATR only)", () => {
  it("ignores a tighter swing low and a nearer resistance, which are only mentioned in the basis", async () => {
    const { SWING_STRATEGY_VARIANT_B, SWING_STRATEGY_VARIANTS } = await import("../src/trading/trading-config.js");
    // entry 100.05, ATR 2: stop 100.05 - 3 = 97.05, target 100.05 + 7 = 107.05
    const levels = computeEntryStopTarget(planInput({ lastSwingLow: 99, resistanceLevels: [101, 103] }), SWING_STRATEGY_VARIANT_B);
    expect(levels).toMatchObject({ entryTrigger: 100.05, stopLoss: 97.05, target: 107.05 });
    expect(levels.stopBasis).toMatch(/1\.5x ATR below entry \(last swing low 99; informational only\)/);
    expect(levels.targetBasis).toMatch(/3\.5x ATR above entry \(nearest resistance 101; informational only, no cap\)/);
    expect(SWING_STRATEGY_VARIANTS.baselineVariant).toBe(SWING_STRATEGY);
  });

  it("changes only the plan level rule and the two ATR multiples versus the baseline", async () => {
    const { SWING_STRATEGY_VARIANT_B } = await import("../src/trading/trading-config.js");
    const { name: _variantName, plan: variantPlan, ...variantRest } = SWING_STRATEGY_VARIANT_B;
    const { name: _baselineName, plan: baselinePlan, ...baselineRest } = SWING_STRATEGY;
    expect(variantRest).toEqual(baselineRest);
    expect({ ...variantPlan, levelRule: baselinePlan.levelRule, stopAtrMultiple: baselinePlan.stopAtrMultiple, targetAtrMultiple: baselinePlan.targetAtrMultiple }).toEqual(baselinePlan);
    expect(variantPlan).toMatchObject({ levelRule: "atrOnly", stopAtrMultiple: 1.5, targetAtrMultiple: 3.5, timeStopTradingDays: 10, riskPercent: 2, minimumNetRewardRisk: 2 });
  });

  it("makes the net R:R >= 2 check reachable where the baseline cannot pass it", async () => {
    const { SWING_STRATEGY_VARIANT_B } = await import("../src/trading/trading-config.js");
    const account = { equity: 1_000_000, availableCash: 1_000_000 };
    const input = planInput({ signalHigh: 500, atr: 15, resistanceLevels: [] });
    expect(buildTradePlan(input, account, SWING_STRATEGY, DELIVERY_CHARGE_RATES).accepted).toBe(false);
    const variantPlan = buildTradePlan(input, account, SWING_STRATEGY_VARIANT_B, DELIVERY_CHARGE_RATES);
    expect(variantPlan.accepted).toBe(true);
    expect(variantPlan.netRewardRisk).toBeGreaterThanOrEqual(2);
  });
});
