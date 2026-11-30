/**
 * Where a session permission's chip ("sandboxed", "not sandboxed", "stopped")
 * stands, in a real browser with the app's own styles: at the end of the
 * line, whatever the sentence's length — not just after its last word.
 *
 * Run with `npm run test:browser`.
 */

import '../../../assets/styles/main.css';

import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';

import type { SessionPermissionEntry } from '@shared/types';

import { useChatStore } from '../../../stores/chat';
import { useConversationsStore } from '../../../stores/conversations';
import { useSettingsStore } from '../../../stores/settings';
import SessionPermissionsDropdown from '../SessionPermissionsDropdown.vue';

/** A sentence that fits on one line, with room left: where its chip went astray. */
const SHORT: SessionPermissionEntry = {
  id: 'perm-short', kind: 'rule', toolName: 'Bash', ruleContent: 'ls', description: '', grantedAt: 0, sandboxed: true,
};
const LONG: SessionPermissionEntry = {
  id: 'perm-long', kind: 'rule', toolName: 'Bash', ruleContent: 'npm run build -- --mode production --watch', description: '', grantedAt: 0, sandboxed: true,
};

let wrapper: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  (window as unknown as { electron: unknown }).electron = {
    platform: 'linux',
    claude: {
      getSessionPermissions: async () => [SHORT, LONG],
      revokeSessionPermission: async () => undefined,
      getProjectPermissions: async () => [],
      revokeProjectPermission: async () => [],
      getToolGrants: async () => [],
      setEditWithoutAsking: async () => undefined,
    },
    config: { set: async () => undefined },
    files: { onChange: () => () => {} },
    conversation: { projectFolders: async () => ({ active: [], archived: [] }) },
  };
  useSettingsStore().config.workingDirectory = '/home/user/project';
  useConversationsStore().currentConversationId = 'conv-1';
  useChatStore().setCurrentConversation('conv-1');
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("a session permission's chip", () => {
  it('stands at the end of the line, for a short sentence as for a long one', async () => {
    wrapper = mount(SessionPermissionsDropdown, { attachTo: document.body });
    await flushPromises();
    await wrapper.get('[data-testid="permissions-shield"]').trigger('click');
    await flushPromises();

    const sentences = [...document.querySelectorAll<HTMLElement>('[data-testid="session-permission"]')];
    const chips = [...document.querySelectorAll<HTMLElement>('[data-testid="shell-reach"]')];
    expect(chips.map((chip) => chip.textContent)).toEqual(['sandboxed', 'sandboxed']);

    // Each chip ends where its row's content does: no room is kept for the
    // remove button, hidden until hovered, which floats over the line instead.
    for (const [i, chip] of chips.entries()) {
      const row = sentences[i]!.closest<HTMLElement>('.group')!;
      const contentRight = row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight);
      expect(Math.round(chip.getBoundingClientRect().right)).toBe(Math.round(contentRight));
    }
  });
});
