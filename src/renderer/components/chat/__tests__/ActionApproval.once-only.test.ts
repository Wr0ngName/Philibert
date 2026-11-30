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

/** The card's buttons, by their text or else their accessible name. */
function buttons(card: ReturnType<typeof mount>): string[] {
  return card.findAll('button').map((b) => b.text().trim() || b.attributes('aria-label') || '').filter(Boolean);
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

  it("offers its options on an ordinary ask, in a menu from Allow's arrow, over the window", async () => {
    const card = mountCard(action());

    expect(buttons(card)).toEqual(['Deny', 'Allow', 'Other ways to allow']);
    await card.get('[data-testid="action-more"]').trigger('click');
    const items = [...document.body.querySelectorAll('[role="menu"] [role="menuitem"]')];
    expect(items.map((b) => b.textContent!.trim())).toEqual(['Allow Monitor in this discussion']);
    expect(card.element.contains(items[0]!)).toBe(false);
  });

  it('leaves a focused button its own Enter: Deny focused denies, and allows nothing', async () => {
    const card = mountCard(action());
    const deny = card.get('[data-testid="action-deny"]').element as HTMLButtonElement;
    deny.focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(card.emitted('approve')).toBeUndefined();
  });

  it('closes its menu with Escape, without denying', async () => {
    const card = mountCard(action());
    await card.get('[data-testid="action-more"]').trigger('click');
    (card.element as HTMLElement).focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await card.vm.$nextTick();
    expect(card.emitted('reject')).toBeUndefined();
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });
});
