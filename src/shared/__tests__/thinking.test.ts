import { describe, expect, it } from 'vitest';

import { canTurnThinkingOff } from '../thinking';
import type { ModelInfo } from '../types';

const row = (value: string, supportsThinkingOff?: boolean, resolvedModel?: string): ModelInfo => ({
  value, resolvedModel, displayName: value, supportsThinkingOff,
});

const MODELS = [
  row('default', false, 'claude-opus-5-6'),
  row('opus', false, 'claude-opus-5-6'),
  row('claude-opus-5', true),
  row('claude-mystery-9'),
];

describe('canTurnThinkingOff', () => {
  it("answers what the selected model's row says", () => {
    expect(canTurnThinkingOff(MODELS, 'opus')).toBe(false);
    expect(canTurnThinkingOff(MODELS, 'claude-opus-5-6')).toBe(false);
    expect(canTurnThinkingOff(MODELS, 'claude-opus-5')).toBe(true);
  });

  it('with no model pinned, goes by the one running, or the default before any runs', () => {
    expect(canTurnThinkingOff(MODELS, '', 'claude-opus-5')).toBe(true);
    expect(canTurnThinkingOff(MODELS, '', 'claude-opus-5-6')).toBe(false);
    expect(canTurnThinkingOff(MODELS, '')).toBe(false);
  });

  it('goes by the selected model, not the one running before it', () => {
    expect(canTurnThinkingOff(MODELS, 'claude-opus-5', 'claude-opus-5-6')).toBe(true);
  });

  it('leaves the choice open where nothing is known', () => {
    expect(canTurnThinkingOff(MODELS, 'claude-mystery-9')).toBe(true);
    expect(canTurnThinkingOff(MODELS, 'claude-unlisted-1')).toBe(true);
    expect(canTurnThinkingOff([], 'opus')).toBe(true);
  });
});
