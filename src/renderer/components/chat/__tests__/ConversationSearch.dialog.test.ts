/**
 * The search dialog is modeless and movable, as Claude's questions are: the
 * discussion behind it stays readable while searching, and the dialog can be
 * moved off what is being read; resizable, its size remembered.
 */

import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import Modal from '../../shared/Modal.vue';
import ConversationSearch from '../ConversationSearch.vue';

let wrapper: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  (window as unknown as { electron: unknown }).electron = {
    conversation: { search: async () => [] },
    config: { set: async () => undefined },
  };
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = '';
});

describe('the search dialog', () => {
  it('leaves the discussion behind it usable, can be moved, and resized', () => {
    wrapper = mount(ConversationSearch, { props: { open: true }, attachTo: document.body, global: { stubs: { Icon: true } } });

    const dialog = wrapper.getComponent(Modal);
    expect(dialog.props('modeless')).toBe(true);
    expect(dialog.props('movable')).toBe(true);
    expect(dialog.props('resizeKey')).toBe('search');
  });
});
