/**
 * A shell command's card says how the command will run — in the
 * discussion's sandbox, or as the user anywhere on the computer — and an
 * option that lets every command of the shell through beyond the sandbox
 * takes a second, deliberate click, saying what is at risk.
 */

import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

import { SANDBOXED_SHELL_SUMMARY, UNSANDBOXED_SHELL_SUMMARY } from '@shared/sandbox';
import type { PendingAction, PermissionScopeOption, ShellRunContext } from '@shared/types';

import { useConversationsStore } from '../../../stores/conversations';
import { useSettingsStore } from '../../../stores/settings';
import ActionApproval from '../ActionApproval.vue';

vi.mock('../../../utils/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const PROJECT = '/home/user/project';

/** The discussions as the main process lists their sandbox choices (ConversationService.sandboxChoices). */
let sandboxChoices: ReturnType<typeof vi.fn>;

beforeEach(() => {
  setActivePinia(createPinia());
  sandboxChoices = vi.fn().mockResolvedValue([]);
  (window as unknown as { electron: unknown }).electron = {
    platform: 'linux',
    conversation: { sandboxChoices },
    // A sandbox switched reaches the running session (conversations.setCurrentSettings).
    claude: { discussionSettingsChanged: async () => undefined },
  };
  useSettingsStore().config.workingDirectory = PROJECT;
  useConversationsStore().currentConversationId = 'conv-1';
});

const SESSION_BASH = 'Allow any Bash command in this discussion';
const SESSION_COMMAND = 'Allow this exact command in this discussion';
const PROJECT_BASH = 'Allow any Bash command in every discussion of this project';

const OPTIONS: PermissionScopeOption[] = [
  { scope: 'session', variant: 'narrow', label: SESSION_COMMAND },
  { scope: 'session', label: SESSION_BASH },
  { scope: 'project', label: PROJECT_BASH },
];

function bashAction(shell: ShellRunContext | undefined, overrides: Partial<PendingAction> = {}): PendingAction {
  return {
    id: 'act-1',
    type: 'bash-command',
    toolName: 'Bash',
    description: 'Run command: make',
    input: { command: 'make' },
    status: 'pending',
    timestamp: 0,
    details: { command: 'make', workingDirectory: '' },
    permissionInfo: { scopeOptions: OPTIONS },
    ...(shell ? { shell } : {}),
    ...overrides,
  } as PendingAction;
}

let wrapper: ReturnType<typeof mount> | null = null;

function mountCard(pending: PendingAction) {
  wrapper = mount(ActionApproval, { props: { action: pending }, attachTo: document.body, global: { stubs: { Icon: true } } });
  return wrapper;
}

/** What opens over the window, out of the card (teleported to the page's body): the options menu, the confirming dialog. */
function overWindow(): DOMWrapper<HTMLElement> {
  return new DOMWrapper(document.body);
}

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = '';
});

function button(card: ReturnType<typeof mount> | DOMWrapper<HTMLElement>, label: string) {
  const found = card.findAll('button').find((b) => b.text().trim() === label);
  if (!found) throw new Error(`No button "${label}" in: ${card.findAll('button').map((b) => b.text().trim()).join(' | ')}`);
  return found;
}

/** One of the card's other ways to allow, its menu opened from Allow's arrow for it. */
async function option(card: ReturnType<typeof mount>, label: string) {
  if (!overWindow().find('[role="menu"]').exists()) await card.get('[data-testid="action-more"]').trigger('click');
  return button(overWindow(), label);
}

describe('a shell command card', () => {
  it('says a sandboxed command can change only the discussion\'s folder', () => {
    const card = mountCard(bashAction({ sandboxed: true }));

    expect(card.get('[data-testid="shell-sandbox-banner"]').text()).toBe(SANDBOXED_SHELL_SUMMARY);
  });

  it('says an unsandboxed command can change anything, anywhere', () => {
    const card = mountCard(bashAction({ sandboxed: false }));

    expect(card.get('[data-testid="shell-sandbox-banner"]').text()).toBe(UNSANDBOXED_SHELL_SUMMARY);
  });

  it('says a request to leave the sandbox is not granted', () => {
    const card = mountCard(bashAction({ sandboxed: true, escapeRefused: true }));

    expect(card.get('[data-testid="shell-escape-refused"]').text()).toContain('so it runs inside');
  });

  it('says nothing of a sandbox for a tool that is not a shell', () => {
    const card = mountCard(bashAction(undefined, { toolName: 'WebFetch' }));

    expect(card.find('[data-testid="shell-sandbox-banner"]').exists()).toBe(false);
  });

  it('grants the whole shell for a sandboxed session at one click: the sandbox still holds it', async () => {
    const card = mountCard(bashAction({ sandboxed: true }));

    await (await option(card, SESSION_BASH)).trigger('click');

    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', undefined]]);
  });

  it('asks again before granting the whole shell to an unsandboxed session, and grants it on the second click', async () => {
    const card = mountCard(bashAction({ sandboxed: false }));

    await (await option(card, SESSION_BASH)).trigger('click');
    expect(card.emitted('approve')).toBeUndefined();
    expect(overWindow().get('[data-testid="broad-grant-confirm"]').text()).toContain('anywhere on this computer');

    await overWindow().get('[data-testid="broad-grant-confirm-yes"]').trigger('click');
    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', undefined]]);
  });

  it('saves the whole shell for the project at one click from inside the sandbox, where no discussion of it runs unsandboxed', async () => {
    sandboxChoices.mockResolvedValue([
      { id: 'conv-1', workingDirectory: PROJECT, sandboxed: true },
      { id: 'conv-2', workingDirectory: PROJECT, sandboxed: true },
      { id: 'conv-3', workingDirectory: '/home/user/other', sandboxed: false },
    ]);
    const card = mountCard(bashAction({ sandboxed: true }));

    await (await option(card, PROJECT_BASH)).trigger('click');
    await flushPromises();

    expect(overWindow().find('[data-testid="broad-grant-confirm"]').exists()).toBe(false);
    expect(card.emitted('approve')).toEqual([['act-1', true, 'project', undefined]]);
  });

  describe('saved from inside the sandbox, reaching discussions that run unsandboxed', () => {
    const GLOBAL: PermissionScopeOption = { scope: 'global', label: 'Allow any Bash command in every project' };
    const confirmText = () => overWindow().get('[data-testid="broad-grant-confirm"]').text();

    it("asks first for the project, counting its other discussions that are not sandboxed — one saved without a choice taking the app's", async () => {
      sandboxChoices.mockResolvedValue([
        { id: 'conv-1', workingDirectory: PROJECT, sandboxed: true },
        { id: 'conv-2', workingDirectory: PROJECT, sandboxed: false },
        { id: 'conv-3', workingDirectory: PROJECT },
        { id: 'conv-4', workingDirectory: '/home/user/other', sandboxed: false },
      ]);
      useSettingsStore().config.sandbox = { ...useSettingsStore().config.sandbox, enabledByDefault: true };
      const card = mountCard(bashAction({ sandboxed: true }));

      await (await option(card, PROJECT_BASH)).trigger('click');
      await flushPromises();

      expect(card.emitted('approve')).toBeUndefined();
      expect(confirmText()).toContain(
        'Claude will run any Bash command without asking in every discussion of this project. 1 of them is not sandboxed: there, a command can change or delete any of your files, anywhere on this computer.',
      );

      await overWindow().get('[data-testid="broad-grant-confirm-yes"]').trigger('click');
      expect(card.emitted('approve')).toEqual([['act-1', true, 'project', undefined]]);
    });

    it('counts every project for everywhere, and says new ones start unsandboxed where they do', async () => {
      sandboxChoices.mockResolvedValue([
        { id: 'conv-2', workingDirectory: PROJECT, sandboxed: false },
        { id: 'conv-4', workingDirectory: '/home/user/other', sandboxed: false },
        // Saved before it had a choice: the app's, unsandboxed.
        { id: 'conv-5', workingDirectory: '/home/user/other' },
      ]);
      useSettingsStore().config.sandbox = { ...useSettingsStore().config.sandbox, enabledByDefault: false };
      const card = mountCard(bashAction({ sandboxed: true }, {
        permissionInfo: { scopeOptions: [GLOBAL] },
      }));

      await (await option(card, GLOBAL.label)).trigger('click');
      await flushPromises();

      expect(confirmText()).toContain(
        'Claude will run any Bash command without asking in every discussion. 3 of them are not sandboxed, and new ones start unsandboxed: there,',
      );
    });

    it('takes a choice changed here and not saved yet over the saved one', async () => {
      sandboxChoices.mockResolvedValue([{ id: 'conv-2', workingDirectory: PROJECT, sandboxed: true }]);
      const conversations = useConversationsStore();
      conversations.currentConversationId = 'conv-2';
      await conversations.setCurrentSettings({ sandboxed: false });
      conversations.currentConversationId = 'conv-1';
      const card = mountCard(bashAction({ sandboxed: true }));

      await (await option(card, PROJECT_BASH)).trigger('click');
      await flushPromises();

      expect(confirmText()).toContain('1 of them is not sandboxed');
    });

    it('takes a click made while it looks for a first one, never as the second', async () => {
      let answer!: (choices: unknown[]) => void;
      sandboxChoices.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
      const card = mountCard(bashAction({ sandboxed: true }));

      await (await option(card, PROJECT_BASH)).trigger('click');
      await (await option(card, PROJECT_BASH)).trigger('click');
      answer([{ id: 'conv-2', workingDirectory: PROJECT, sandboxed: false }]);
      await flushPromises();

      expect(card.emitted('approve')).toBeUndefined();
      expect(overWindow().find('[data-testid="broad-grant-confirm"]').exists()).toBe(true);
    });

    it('asks too when which run unsandboxed cannot be read', async () => {
      sandboxChoices.mockRejectedValue(new Error('unreadable index'));
      const card = mountCard(bashAction({ sandboxed: true }));

      await (await option(card, PROJECT_BASH)).trigger('click');
      await flushPromises();

      expect(card.emitted('approve')).toBeUndefined();
      expect(confirmText()).toContain('could not be read');
    });
  });

  it('asks again before saving the whole shell for the project from an unsandboxed discussion, saying what is at risk', async () => {
    const card = mountCard(bashAction({ sandboxed: false }));

    await (await option(card, PROJECT_BASH)).trigger('click');
    expect(card.emitted('approve')).toBeUndefined();
    expect(overWindow().get('[data-testid="broad-grant-confirm"]').text()).toContain(
      'Claude will run any Bash command in every discussion of this project without asking. This discussion is not sandboxed: a command can change or delete any of your files, anywhere on this computer.',
    );

    await button(overWindow(), 'Cancel').trigger('click');
    expect(overWindow().find('[data-testid="broad-grant-confirm"]').exists()).toBe(false);
    expect(card.emitted('approve')).toBeUndefined();
  });

  it('grants one command at one click, sandboxed or not', async () => {
    const card = mountCard(bashAction({ sandboxed: false }));

    await (await option(card, SESSION_COMMAND)).trigger('click');

    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', 'narrow']]);
  });

  it('allows once from the keyboard, and denies with Escape: no option is taken by a key', async () => {
    const card = mountCard(bashAction({ sandboxed: false }));
    (card.element as HTMLElement).focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's' }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'A' }));
    expect(card.emitted('approve')).toBeUndefined();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(card.emitted('approve')).toEqual([['act-1', false]]);
    expect(card.emitted('reject')).toEqual([['act-1']]);
  });
});

const HOST_SESSION = 'Allow example.com in this discussion';
const ALL_SESSION = 'Allow any site in this discussion';
const ALL_PROJECT = 'Allow any site in this project';

const NETWORK_OPTIONS: PermissionScopeOption[] = [
  { scope: 'session', label: HOST_SESSION },
  { scope: 'session', variant: 'all-network', label: ALL_SESSION },
  { scope: 'project', label: 'Allow example.com in this project' },
  { scope: 'project', variant: 'all-network', label: ALL_PROJECT },
];

function networkAction(): PendingAction {
  return bashAction(undefined, {
    toolName: 'SandboxNetworkAccess',
    description: 'Network access: example.com',
    networkHost: 'example.com',
    type: 'generic-tool',
    input: { host: 'example.com' },
    details: { rawInput: { host: 'example.com' }, secondaryFields: [{ label: 'host', value: 'example.com' }], jsonFields: [] },
    permissionInfo: { scopeOptions: NETWORK_OPTIONS },
  } as unknown as Partial<PendingAction>);
}

describe('a network ask from a sandboxed command', () => {
  it('names the host', () => {
    const card = mountCard(networkAction());

    expect(card.get('[data-testid="network-host-banner"]').text()).toContain('example.com');
  });

  it('counts how long it has waited, in its corner, and says nothing more of time', async () => {
    vi.useFakeTimers({ now: 100_000 });
    try {
      const card = mountCard({ ...networkAction(), timestamp: 100_000 - 42_000 });
      const timer = () => card.get('[data-testid="network-timer"]').text();

      expect(timer()).toBe('0:42');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(timer()).toBe('1:02');
      expect(card.get('[data-testid="network-host-banner"]').text()).toBe('A running command wants to connect to example.com.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says it timed out once expired, with no answer left to give, nor a key to give one', async () => {
    const card = mountCard(networkAction());
    await (await option(card, ALL_SESSION)).trigger('click');
    expect(overWindow().find('[data-testid="broad-grant-confirm"]').exists()).toBe(true);

    await card.setProps({ action: { ...networkAction(), status: 'expired' } });

    expect(card.get('[data-testid="network-timer"]').text()).toBe('Timed out');
    expect(card.get('[data-testid="network-host-banner"]').text()).toContain('example.com was not allowed');
    expect(card.find('[data-testid="action-allow"]').exists()).toBe(false);
    expect(card.find('[data-testid="action-deny"]').exists()).toBe(false);
    // The confirming dialog it had open goes with the answers.
    expect(overWindow().find('[data-testid="broad-grant-confirm"]').exists()).toBe(false);
    (card.element as HTMLElement).focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(card.emitted('approve')).toBeUndefined();
    expect(card.emitted('reject')).toBeUndefined();
  });

  it('has no counter on an ask that is not a network one', () => {
    const card = mountCard(bashAction({ sandboxed: true }));

    expect(card.find('[data-testid="network-timer"]').exists()).toBe(false);
  });

  it('allows the host at one click', async () => {
    const card = mountCard(networkAction());

    await (await option(card, HOST_SESSION)).trigger('click');

    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', undefined]]);
  });

  it('asks again before allowing every host, and allows it on the second click', async () => {
    const card = mountCard(networkAction());

    await (await option(card, ALL_SESSION)).trigger('click');
    expect(card.emitted('approve')).toBeUndefined();
    expect(overWindow().get('[data-testid="broad-grant-confirm"]').text()).toContain('any site on the internet');
    // In a dialog over the window, not in the card's own scrolling box.
    expect(card.find('[data-testid="broad-grant-confirm"]').exists()).toBe(false);

    await overWindow().get('[data-testid="broad-grant-confirm-yes"]').trigger('click');
    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', 'all-network']]);
    expect(overWindow().find('[data-testid="broad-grant-confirm"]').exists()).toBe(false);
  });

  it('says allowing every host for the project is saved for its other discussions', async () => {
    const card = mountCard(networkAction());

    await (await option(card, ALL_PROJECT)).trigger('click');

    expect(overWindow().get('[data-testid="broad-grant-confirm"]').text()).toContain('every discussion of this project');
    expect(card.emitted('approve')).toBeUndefined();
  });

  it('allows this connection once from the keyboard, nothing broader', async () => {
    const card = mountCard(networkAction());
    (card.element as HTMLElement).focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));

    expect(card.emitted('approve')).toEqual([['act-1', false]]);
  });
});
