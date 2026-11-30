import { describe, expect, it } from 'vitest';
import {
  usableForNewConversation,
  visibleInModelPicker,
} from '@/providers/domain/registry.ts';

describe('model visibility', () => {
  it('keeps a hidden model out of the picker and out of new conversations', () => {
    const model = { status: 'active' as const, visible: false };

    expect(visibleInModelPicker(model)).toBe(false);
    expect(usableForNewConversation(model)).toBe(false);
  });

  it('offers a visible active model', () => {
    const model = { status: 'active' as const, visible: true };

    expect(visibleInModelPicker(model)).toBe(true);
    expect(usableForNewConversation(model)).toBe(true);
  });

  it('still hides a disabled model even when it is visible', () => {
    const model = { status: 'disabled' as const, visible: true };

    expect(visibleInModelPicker(model)).toBe(false);
    expect(usableForNewConversation(model)).toBe(false);
  });
});