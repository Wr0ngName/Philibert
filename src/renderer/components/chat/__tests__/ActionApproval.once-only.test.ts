/**
 * An ask the CLI says must be allowed once at most (the SDK's
 * `suppressAlwaysAllowRule`), and channel mode's, whose terminal takes allow
 * or deny only: the card offers Allow and Deny, and no other option —
 * neither listed nor by a key.
 */

import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';

import type { PendingAction } from '@shared/types';

import ActionApproval from '../ActionApproval.vue';

const OPTIONS = { scopeOptions: [{ scope: 'session' as const, label: 'Allow Monitor in this discussion' }] };

function action(overrides: Partial<PendingAction> = {}): PendingAction {
  return {
    id: 'act-1',
    type: 'execute_command',
    toolName: 'Monitor',
    description: 'count ticks',
    input: { command: 'node -e "1"', description: 'count ticks' },
    status: 'pending',
    timestamp: 0,
    permissionInfo: OPTIONS,
    ...overrides,
  } as PendingAction;
}

let wrapper: ReturnType<typeof mount> | null = null;

function mountCard(pending: PendingAction) {
  wrapper = mount(ActionApproval, { props: { action: pending }, attachTo: document.body, global: { stubs: { Icon: true } } });
  return wrapper;
}

beforeEach(() => {
  setActivePinia(createPinia());
  (window as unknown as { electron: unknown }).electron = { platform: 'linux' };
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = '';
});

function buttons(card: ReturnType<typeof mount>): string[] {
  return card.findAll('button').map((b) => b.text().trim()).filter(Boolean);
}

describe('a once-only ask', () => {
  it('offers Allow and Deny, and no other option', () => {
    const card = mountCard(action({ onceOnly: true }));

    expect(buttons(card)).toEqual(['Deny', 'Allow']);
  });

  it('allows once with Enter, and nothing more with Shift+Enter', async () => {
    const card = mountCard(action({ onceOnly: true }));
    (card.element as HTMLElement).focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }));
    expect(card.emitted('approve')).toBeUndefined();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(card.emitted('approve')).toEqual([['act-1', false]]);
  });

  it('offers its options on an ordinary ask, under "More options"', async () => {
    const card = mountCard(action());

    expect(buttons(card)).toEqual(['Deny', 'More options', 'Allow']);
    await card.get('[data-testid="action-more"]').trigger('click');
    expect(card.findAll('[data-testid="action-option"]').map((b) => b.text())).toEqual(['Allow Monitor in this discussion']);
  });
});
