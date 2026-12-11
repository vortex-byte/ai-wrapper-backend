import { describe, expect, it } from 'vitest';
import {
  resolveOutputCeiling,
  resolveOutputHistory,
} from '@/context-builder/output-budget.ts';

describe('resolveOutputHistory', () => {
  it('reserves only the floor so history keeps the remaining window', () => {
    const budget = resolveOutputHistory({
      contextWindow: 100_000,
      desiredCeiling: 32_768,
      floor: 4_096,
      systemTokens: 1_000,
      newUserTokens: 500,
      safetyMargin: 3_000,
      userRemainingQuota: null,
    });
    expect(budget).not.toBeNull();
    expect(budget?.modelInputBudget).toBe(92_904);
    expect(budget?.historyBudget).toBe(91_404);
    expect(budget?.quotaInputBudget).toBe(Number.POSITIVE_INFINITY);
  });

  it('trims history to the affordable quota when it is the binding limit', () => {
    const budget = resolveOutputHistory({
      contextWindow: 100_000,
      desiredCeiling: 32_768,
      floor: 4_096,
      systemTokens: 1_000,
      newUserTokens: 500,
      safetyMargin: 3_000,
      userRemainingQuota: 10_000,
    });
    expect(budget?.quotaInputBudget).toBe(5_904);
    expect(budget?.historyBudget).toBe(4_404);
  });

  it('fails when the window cannot hold the floor and margin', () => {
    expect(
      resolveOutputHistory({
        contextWindow: 5_000,
        desiredCeiling: 4_096,
        floor: 4_096,
        systemTokens: 0,
        newUserTokens: 0,
        safetyMargin: 3_000,
        userRemainingQuota: null,
      }),
    ).toBeNull();
  });

  it('never applies a floor above the desired ceiling', () => {
    const budget = resolveOutputHistory({
      contextWindow: 100_000,
      desiredCeiling: 1_000,
      floor: 8_192,
      systemTokens: 0,
      newUserTokens: 0,
      safetyMargin: 3_000,
      userRemainingQuota: null,
    });
    expect(budget?.modelInputBudget).toBe(96_000);
  });
});

describe('resolveOutputCeiling', () => {
  it('returns the desired ceiling when the input leaves room', () => {
    expect(
      resolveOutputCeiling({
        contextWindow: 100_000,
        desiredCeiling: 32_768,
        floor: 4_096,
        estimatedInputTokens: 10_000,
        safetyMargin: 3_000,
      }),
    ).toBe(32_768);
  });

  it('shrinks to the room left by a large input', () => {
    expect(
      resolveOutputCeiling({
        contextWindow: 100_000,
        desiredCeiling: 32_768,
        floor: 4_096,
        estimatedInputTokens: 80_000,
        safetyMargin: 3_000,
      }),
    ).toBe(17_000);
  });

  it('never drops below the floor', () => {
    expect(
      resolveOutputCeiling({
        contextWindow: 100_000,
        desiredCeiling: 32_768,
        floor: 4_096,
        estimatedInputTokens: 99_000,
        safetyMargin: 3_000,
      }),
    ).toBe(4_096);
  });

  it('never exceeds the desired ceiling', () => {
    expect(
      resolveOutputCeiling({
        contextWindow: 1_000_000,
        desiredCeiling: 8_192,
        floor: 4_096,
        estimatedInputTokens: 1_000,
        safetyMargin: 3_000,
      }),
    ).toBe(8_192);
  });
});
