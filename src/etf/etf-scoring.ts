/**
 * Transparent long-term score for etf_rank_longterm. Pure: values in, ranked list out.
 *
 * - Each component's raw value is turned into a percentile score (0-100) within the peers that
 *   have a value: share of other peers it beats, ties counting half. "Lower is better"
 *   components are inverted. A component with fewer than 2 values is dropped for everyone.
 * - An ETF's score is the weighted average of its available component scores; the weights of
 *   missing components are left out and the rest rescaled (shown as effectiveWeight).
 * - An ETF is ranked only if its available components carry at least minimumWeightCoverage
 *   of the total weight; otherwise it is listed as unranked with the missing components.
 */
import { roundTo } from "./etf-metrics.js";
import type { EtfFundamentals } from "./etf-fundamentals.js";
import type { EtfSnapshot } from "./etf-analytics.js";

export const RANK_COMPONENTS = ["expenseRatio", "trackingError", "cagr", "volatility", "maxDrawdown", "liquidity", "aum"] as const;
export type RankComponentName = (typeof RANK_COMPONENTS)[number];

export interface RankComponentDefinition {
  label: string;
  unit: string;
  betterWhen: "higher" | "lower";
}

export const RANK_COMPONENT_DEFINITIONS: Record<RankComponentName, RankComponentDefinition> = {
  expenseRatio: { label: "Expense ratio (TER)", unit: "%", betterWhen: "lower" },
  trackingError: { label: "Tracking error", unit: "%", betterWhen: "lower" },
  cagr: { label: "CAGR", unit: "%", betterWhen: "higher" },
  volatility: { label: "Annualized volatility", unit: "%", betterWhen: "lower" },
  maxDrawdown: { label: "Max drawdown", unit: "% (negative)", betterWhen: "higher" },
  liquidity: { label: "Average daily traded value", unit: "rupees", betterWhen: "higher" },
  aum: { label: "Average AUM", unit: "rupees crore", betterWhen: "higher" },
};

export interface ComponentValue {
  value: number | null;
  reason: string | null;
}

export interface RankCandidate {
  symbol: string;
  values: Record<RankComponentName, ComponentValue>;
}

export interface ScoredComponent {
  component: RankComponentName;
  label: string;
  unit: string;
  betterWhen: "higher" | "lower";
  rawValue: number | null;
  /** 0-100 within the peers, or null when the value (or the component) is unavailable. */
  percentileScore: number | null;
  weight: number;
  /** Weight after rescaling over this ETF's available components (0 when unavailable). */
  effectiveWeight: number;
  /** effectiveWeight x percentileScore: this component's share of the final score. */
  contribution: number;
  reason: string | null;
}

export interface RankedEtf {
  rank: number;
  symbol: string;
  score: number;
  weightCoverage: number;
  components: ScoredComponent[];
}

export interface UnrankedEtf {
  symbol: string;
  weightCoverage: number;
  reason: string;
  components: ScoredComponent[];
}

/** Percentile score of each value among the non-null values: share of others beaten, ties count half. */
export function percentileScores(values: (number | null)[], betterWhen: "higher" | "lower"): (number | null)[] {
  const presentValues = values.filter((value): value is number => value !== null);
  if (presentValues.length < 2) {
    return values.map(() => null);
  }
  return values.map((value) => {
    if (value === null) {
      return null;
    }
    let beaten = 0;
    let tied = -1; // exclude itself
    for (const otherValue of presentValues) {
      if (otherValue === value) {
        tied++;
      } else if (betterWhen === "higher" ? value > otherValue : value < otherValue) {
        beaten++;
      }
    }
    return roundTo(((beaten + tied / 2) / (presentValues.length - 1)) * 100, 1);
  });
}

/** Extracts component values from an ETF's snapshot and fundamentals; unreliable values become null with the reason. */
export function rankComponentValues(snapshot: EtfSnapshot, fundamentals: EtfFundamentals, cagrYears: number): Record<RankComponentName, ComponentValue> {
  const cagrWindow = snapshot.returns.returns.find((window) => window.years === cagrYears);
  const riskSuspects = snapshot.risk.priceBasis.suspectedCorporateActions;
  const riskSuspectReason =
    riskSuspects.length > 0 ? `Suspected unadjusted split on ${riskSuspects.map((action) => action.date).join(", ")}; value excluded.` : null;
  const fromFundamental = (fundamental: EtfFundamentals["expenseRatioPercent"]): ComponentValue => ({ value: fundamental.value, reason: fundamental.reason });

  let cagr: ComponentValue;
  if (cagrWindow === undefined) {
    cagr = { value: null, reason: `No ${cagrYears}-year return window is computed (see ETF_CONFIG.returnYears).` };
  } else if (cagrWindow.warnings.length > 0) {
    cagr = { value: null, reason: `${cagrWindow.warnings.join(" ")} Value excluded.` };
  } else {
    cagr = { value: cagrWindow.cagrPercent, reason: cagrWindow.reason };
  }
  return {
    expenseRatio: fromFundamental(fundamentals.expenseRatioPercent),
    trackingError: fromFundamental(fundamentals.trackingErrorPercent),
    cagr,
    volatility:
      riskSuspectReason !== null
        ? { value: null, reason: riskSuspectReason }
        : { value: snapshot.risk.annualizedVolatilityPercent, reason: snapshot.risk.volatilityReason },
    maxDrawdown:
      riskSuspectReason !== null
        ? { value: null, reason: riskSuspectReason }
        : { value: snapshot.risk.maxDrawdown.maxDrawdownPercent, reason: snapshot.risk.maxDrawdown.reason },
    liquidity: { value: snapshot.liquidity.averageDailyTradedValue, reason: snapshot.liquidity.reason ?? snapshot.liquidity.note },
    aum: fromFundamental(fundamentals.aumCrore),
  };
}

export function scoreEtfs(
  candidates: RankCandidate[],
  weights: Record<RankComponentName, number>,
  minimumWeightCoverage: number,
): { ranked: RankedEtf[]; unranked: UnrankedEtf[] } {
  const scoresByComponent = Object.fromEntries(
    RANK_COMPONENTS.map((component) => [
      component,
      percentileScores(candidates.map((candidate) => candidate.values[component].value), RANK_COMPONENT_DEFINITIONS[component].betterWhen),
    ]),
  ) as Record<RankComponentName, (number | null)[]>;
  const totalWeight = RANK_COMPONENTS.reduce((sum, component) => sum + weights[component], 0);

  const scored = candidates.map((candidate, candidateIndex) => {
    const availableWeight = RANK_COMPONENTS.reduce(
      (sum, component) => sum + (scoresByComponent[component][candidateIndex] !== null ? weights[component] : 0),
      0,
    );
    const components: ScoredComponent[] = RANK_COMPONENTS.map((component) => {
      const percentileScore = scoresByComponent[component][candidateIndex];
      const rawValue = candidate.values[component].value;
      const effectiveWeight = percentileScore !== null && availableWeight > 0 ? weights[component] / availableWeight : 0;
      return {
        component,
        ...RANK_COMPONENT_DEFINITIONS[component],
        rawValue,
        percentileScore,
        weight: weights[component],
        effectiveWeight: roundTo(effectiveWeight, 4),
        contribution: roundTo(effectiveWeight * (percentileScore ?? 0), 2),
        reason:
          percentileScore !== null
            ? null
            : rawValue !== null
              ? "Fewer than 2 peers have this value, so it cannot be compared."
              : candidate.values[component].reason ?? "Not available.",
      };
    });
    const weightCoverage = roundTo(availableWeight / totalWeight, 4);
    // From unrounded weights: the displayed effectiveWeight is rounded.
    const score = roundTo(
      RANK_COMPONENTS.reduce((sum, component, componentIndex) => {
        const percentileScore = components[componentIndex].percentileScore;
        return percentileScore === null || availableWeight === 0 ? sum : sum + (weights[component] / availableWeight) * percentileScore;
      }, 0),
      2,
    );
    return { symbol: candidate.symbol, weightCoverage, score, components };
  });

  const rankable = scored.filter((entry) => entry.weightCoverage >= minimumWeightCoverage);
  const ranked = rankable
    .sort((left, right) => right.score - left.score || left.symbol.localeCompare(right.symbol))
    .map((entry, index) => ({ rank: index + 1, ...entry }));
  const unranked = scored
    .filter((entry) => entry.weightCoverage < minimumWeightCoverage)
    .map((entry) => ({
      symbol: entry.symbol,
      weightCoverage: entry.weightCoverage,
      components: entry.components,
      reason: `Only ${Math.round(entry.weightCoverage * 100)}% of the score weight has data (minimum ${Math.round(minimumWeightCoverage * 100)}%); missing: ${entry.components
        .filter((component) => component.percentileScore === null)
        .map((component) => component.component)
        .join(", ")}.`,
    }));
  return { ranked, unranked };
}
