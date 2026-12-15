/**
 * The reason typed beside Deny: it goes with the refusal, for Claude to be
 * told, and the field is where Enter denies — what is typed there is never
 * an Allow. An ask answered by allow or deny alone (channel mode) offers no
 * field, as the reason would be dropped.
 */

import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';

import type { PendingAction } from '@shared/types';

import ActionApproval from '../ActionApproval.vue';

function action(overrides: Partial<PendingAction> = {}): PendingAction {
  return {
    id: 'act-1',
    type: 'bash-command',
    toolName: 'Bash',
    description: 'Run command: touch denied-file',
    input: { command: 'touch denied-file' },
    status: 'pending',
    timestamp: 0,
    details: { command: 'touch denied-file', workingDirectory: '' },
    ...overrides,
  } as PendingAction;
}

let wrappers: ReturnType<typeof mount>[] = [];

function mountCard(pending: PendingAction) {
  const wrapper = mount(ActionApproval, { props: { action: pending }, attachTo: document.body, global: { stubs: { Icon: true } } });
  wrappers.push(wrapper);
  return wrapper;
}

beforeEach(() => {
  setActivePinia(createPinia());
  (window as unknown as { electron: unknown }).electron = { platform: 'linux' };
});

afterEach(() => {
  for (const wrapper of wrappers) wrapper.unmount();
  wrappers = [];
  document.body.innerHTML = '';
});

describe('the reason to deny', () => {
  it('goes with Deny, trimmed', async () => {
    const card = mountCard(action());
    await card.get('[data-testid="action-deny-reason"]').setValue('  use the staging folder  ');
    await card.get('[data-testid="action-deny"]').trigger('click');

    expect(card.emitted('reject')).toEqual([['act-1', 'use the staging folder']]);
  });

  it('is left out when nothing, or only spaces, was typed', async () => {
    const card = mountCard(action());
    await card.get('[data-testid="action-deny-reason"]').setValue('   ');
    await card.get('[data-testid="action-deny"]').trigger('click');

    expect(card.emitted('reject')).toEqual([['act-1']]);
  });

  it('denies with Enter in its field, and never allows', async () => {
    const card = mountCard(action());
    const field = card.get('[data-testid="action-deny-reason"]');
    await field.setValue('not on main');
    (field.element as HTMLInputElement).focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));

    expect(card.emitted('approve')).toBeUndefined();
    expect(card.emitted('reject')).toEqual([['act-1', 'not on main']]);
  });

  it('still lets Enter on the card allow once', () => {
    const card = mountCard(action());
    (card.element as HTMLElement).focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));

    expect(card.emitted('reject')).toBeUndefined();
    expect(card.emitted('approve')).toEqual([['act-1', false]]);
  });

  it('goes with Escape, as Escape denies', async () => {
    const card = mountCard(action());
    const field = card.get('[data-testid="action-deny-reason"]');
    await field.setValue('wrong folder');
    (field.element as HTMLInputElement).focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    expect(card.emitted('reject')).toEqual([['act-1', 'wrong folder']]);
  });

  it('is not offered on an ask answered by allow or deny alone', async () => {
    const card = mountCard(action({ verdictOnly: true, onceOnly: true }));

    expect(card.find('[data-testid="action-deny-reason"]').exists()).toBe(false);
    await card.get('[data-testid="action-deny"]').trigger('click');
    expect(card.emitted('reject')).toEqual([['act-1']]);
  });

  it('waits for an input method: its Enter picks a candidate, and denies nothing', async () => {
    const card = mountCard(action());
    const field = card.get('[data-testid="action-deny-reason"]');
    await field.setValue('ステージング');
    (field.element as HTMLInputElement).focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));

    expect(card.emitted('reject')).toBeUndefined();
    expect(card.emitted('approve')).toBeUndefined();
  });

  it("stays where it is being typed when another card appears: the Enter denies the first, and allows nothing", async () => {
    const first = mountCard(action());
    const field = first.get('[data-testid="action-deny-reason"]');
    await field.setValue('not this one');
    (field.element as HTMLInputElement).focus();

    const second = mountCard(action({ id: 'act-2' }));
    expect(document.activeElement).toBe(field.element);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));

    expect(second.emitted('approve')).toBeUndefined();
    expect(second.emitted('reject')).toBeUndefined();
    expect(first.emitted('reject')).toEqual([['act-1', 'not this one']]);
  });

  it('still takes the focus when it appears with no card being answered', () => {
    const card = mountCard(action());
    expect(document.activeElement).toBe(card.element);
  });
});
