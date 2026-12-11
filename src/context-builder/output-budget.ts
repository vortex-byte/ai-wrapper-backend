export interface OutputHistoryInput {
  readonly contextWindow: number;
  readonly desiredCeiling: number;
  readonly floor: number;
  readonly systemTokens: number;
  readonly newUserTokens: number;
  readonly safetyMargin: number;
  readonly userRemainingQuota: number | null;
}

export interface OutputHistoryResult {
  readonly floor: number;
  readonly modelInputBudget: number;
  readonly quotaInputBudget: number;
  readonly historyBudget: number;
}

export function resolveOutputHistory(input: OutputHistoryInput): OutputHistoryResult | null {
  const floor = effectiveFloor(input.floor, input.desiredCeiling);
  const modelInputBudget = input.contextWindow - floor - input.safetyMargin;
  if (modelInputBudget <= 0) return null;
  const quotaInputBudget =
    input.userRemainingQuota === null
      ? Number.POSITIVE_INFINITY
      : Math.max(0, input.userRemainingQuota - floor);
  return {
    floor,
    modelInputBudget,
    quotaInputBudget,
    historyBudget:
      Math.min(modelInputBudget, quotaInputBudget) - input.systemTokens - input.newUserTokens,
  };
}

export interface OutputCeilingInput {
  readonly contextWindow: number;
  readonly desiredCeiling: number;
  readonly floor: number;
  readonly estimatedInputTokens: number;
  readonly safetyMargin: number;
}

export function resolveOutputCeiling(input: OutputCeilingInput): number {
  const floor = effectiveFloor(input.floor, input.desiredCeiling);
  const room = input.contextWindow - input.estimatedInputTokens - input.safetyMargin;
  return Math.max(floor, Math.min(input.desiredCeiling, room));
}

function effectiveFloor(floor: number, desiredCeiling: number): number {
  return Math.max(1, Math.min(floor, desiredCeiling));
}
