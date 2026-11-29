/**
 * A shell command's card says how the command will run — in the
 * discussion's sandbox, or as the user anywhere on the computer — and a
 * grant that lets every command of the shell through beyond the sandbox
 * takes a second, deliberate click.
 */

import { flushPromises, mount } from '@vue/test-utils';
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
  (window as unknown as { electron: unknown }).electron = { platform: 'linux', conversation: { sandboxChoices } };
  useSettingsStore().config.workingDirectory = PROJECT;
  useConversationsStore().currentConversationId = 'conv-1';
});

const OPTIONS: PermissionScopeOption[] = [
  { scope: 'session', label: 'Allow Bash this session', description: 'Allow all Bash for this session' },
  { scope: 'session', variant: 'narrow', label: 'Allow this exact command this session', description: 'Allow only this exact command for this session' },
  { scope: 'project', label: 'Allow Bash in project', description: 'Allow all Bash in this project' },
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
    permissionInfo: { alwaysAllowLabel: 'Allow Bash in project', description: '', scope: 'project', scopeOptions: OPTIONS },
    ...(shell ? { shell } : {}),
    ...overrides,
  } as PendingAction;
}

let wrapper: ReturnType<typeof mount> | null = null;

function mountCard(pending: PendingAction) {
  wrapper = mount(ActionApproval, { props: { action: pending }, attachTo: document.body, global: { stubs: { Icon: true } } });
  return wrapper;
}

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = '';
});

function button(card: ReturnType<typeof mount>, label: string) {
  const found = card.findAll('button').find((b) => b.text().trim() === label);
  if (!found) throw new Error(`No button "${label}" in: ${card.findAll('button').map((b) => b.text().trim()).join(' | ')}`);
  return found;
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

    await button(card, 'Allow Bash this session').trigger('click');

    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', undefined]]);
  });

  it('asks again before granting the whole shell to an unsandboxed session, and grants it on the second click', async () => {
    const card = mountCard(bashAction({ sandboxed: false }));

    await button(card, 'Allow Bash this session').trigger('click');
    expect(card.emitted('approve')).toBeUndefined();
    expect(card.get('[data-testid="broad-grant-confirm"]').text()).toContain('anywhere on this computer');

    await card.get('[data-testid="broad-grant-confirm-yes"]').trigger('click');
    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', undefined]]);
  });

  it('saves the whole shell for the project at one click from inside the sandbox, where no discussion of it runs unsandboxed', async () => {
    sandboxChoices.mockResolvedValue([
      { id: 'conv-1', workingDirectory: PROJECT, sandboxed: true },
      { id: 'conv-2', workingDirectory: PROJECT, sandboxed: true },
      { id: 'conv-3', workingDirectory: '/home/user/other', sandboxed: false },
    ]);
    const card = mountCard(bashAction({ sandboxed: true }));

    await button(card, 'Allow Bash in project').trigger('click');
    await flushPromises();

    expect(card.find('[data-testid="broad-grant-confirm"]').exists()).toBe(false);
    expect(card.emitted('approve')).toEqual([['act-1', true, 'project', undefined]]);
  });

  describe('saved from inside the sandbox, reaching discussions that run unsandboxed', () => {
    const GLOBAL: PermissionScopeOption = { scope: 'global', label: 'Allow Bash everywhere', description: '' };
    const confirmText = (card: ReturnType<typeof mount>) => card.get('[data-testid="broad-grant-confirm"]').text();

    it("asks first for the project, counting its other discussions that are not sandboxed — one saved without a choice taking the app's", async () => {
      sandboxChoices.mockResolvedValue([
        { id: 'conv-1', workingDirectory: PROJECT, sandboxed: true },
        { id: 'conv-2', workingDirectory: PROJECT, sandboxed: false },
        { id: 'conv-3', workingDirectory: PROJECT },
        { id: 'conv-4', workingDirectory: '/home/user/other', sandboxed: false },
      ]);
      useSettingsStore().config.sandbox = { ...useSettingsStore().config.sandbox, enabledByDefault: true };
      const card = mountCard(bashAction({ sandboxed: true }));

      await button(card, 'Allow Bash in project').trigger('click');
      await flushPromises();

      expect(card.emitted('approve')).toBeUndefined();
      expect(confirmText(card)).toContain(
        'Claude will run any Bash command without asking in every discussion of this project. 1 of them is not sandboxed: there, a command can change or delete any of your files, anywhere on this computer.',
      );

      await card.get('[data-testid="broad-grant-confirm-yes"]').trigger('click');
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
        permissionInfo: { alwaysAllowLabel: '', description: '', scope: 'global', scopeOptions: [GLOBAL] },
      }));

      await button(card, 'Allow Bash everywhere').trigger('click');
      await flushPromises();

      expect(confirmText(card)).toContain(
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

      await button(card, 'Allow Bash in project').trigger('click');
      await flushPromises();

      expect(confirmText(card)).toContain('1 of them is not sandboxed');
    });

    it('takes a click made while it looks for a first one, never as the second', async () => {
      let answer!: (choices: unknown[]) => void;
      sandboxChoices.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
      const card = mountCard(bashAction({ sandboxed: true }));

      await button(card, 'Allow Bash in project').trigger('click');
      await button(card, 'Allow Bash in project').trigger('click');
      answer([{ id: 'conv-2', workingDirectory: PROJECT, sandboxed: false }]);
      await flushPromises();

      expect(card.emitted('approve')).toBeUndefined();
      expect(card.find('[data-testid="broad-grant-confirm"]').exists()).toBe(true);
    });

    it('asks too when which run unsandboxed cannot be read', async () => {
      sandboxChoices.mockRejectedValue(new Error('unreadable index'));
      const card = mountCard(bashAction({ sandboxed: true }));

      await button(card, 'Allow Bash in project').trigger('click');
      await flushPromises();

      expect(card.emitted('approve')).toBeUndefined();
      expect(confirmText(card)).toContain('could not be read');
    });
  });

  it('asks again before saving the whole shell for the project from an unsandboxed discussion, saying what is at risk', async () => {
    const card = mountCard(bashAction({ sandboxed: false }));

    await button(card, 'Allow Bash in project').trigger('click');
    expect(card.emitted('approve')).toBeUndefined();
    expect(card.get('[data-testid="broad-grant-confirm"]').text()).toContain(
      'Claude will run any Bash command in every discussion of this project without asking. This discussion is not sandboxed: a command can change or delete any of your files, anywhere on this computer.',
    );

    await button(card, 'Cancel').trigger('click');
    expect(card.find('[data-testid="broad-grant-confirm"]').exists()).toBe(false);
    expect(card.emitted('approve')).toBeUndefined();
  });

  it('grants one command at one click, sandboxed or not', async () => {
    const card = mountCard(bashAction({ sandboxed: false }));

    await button(card, 'Allow this exact command this session').trigger('click');

    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', 'narrow']]);
  });

  it('asks again from the keyboard too', async () => {
    const card = mountCard(bashAction({ sandboxed: false }));
    (card.element as HTMLElement).focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's' }));
    await card.vm.$nextTick();
    expect(card.emitted('approve')).toBeUndefined();
    expect(card.find('[data-testid="broad-grant-confirm"]').exists()).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's' }));
    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', undefined]]);
  });
});

const NETWORK_OPTIONS: PermissionScopeOption[] = [
  { scope: 'session', label: 'Allow example.com this session', description: '' },
  { scope: 'session', variant: 'all-network', label: 'Allow all network access this session', description: '' },
  { scope: 'project', label: 'Allow example.com in project', description: '' },
  { scope: 'project', variant: 'all-network', label: 'Allow all network access in project', description: '' },
];

function networkAction(): PendingAction {
  return bashAction(undefined, {
    toolName: 'SandboxNetworkAccess',
    description: 'Network access: example.com',
    networkHost: 'example.com',
    type: 'generic-tool',
    input: { host: 'example.com' },
    details: { rawInput: { host: 'example.com' }, secondaryFields: [{ label: 'host', value: 'example.com' }], jsonFields: [] },
    permissionInfo: { alwaysAllowLabel: 'Allow example.com in project', description: '', scope: 'project', scopeOptions: NETWORK_OPTIONS },
  } as unknown as Partial<PendingAction>);
}

describe('a network ask from a sandboxed command', () => {
  it('names the host', () => {
    const card = mountCard(networkAction());

    expect(card.get('[data-testid="network-host-banner"]').text()).toContain('example.com');
  });

  it('allows the host at one click', async () => {
    const card = mountCard(networkAction());

    await button(card, 'Allow example.com this session').trigger('click');

    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', undefined]]);
  });

  it('asks again before allowing every host, and allows it on the second click', async () => {
    const card = mountCard(networkAction());

    await button(card, 'Allow all network access this session').trigger('click');
    expect(card.emitted('approve')).toBeUndefined();
    expect(card.get('[data-testid="broad-grant-confirm"]').text()).toContain('any site on the internet');

    await card.get('[data-testid="broad-grant-confirm-yes"]').trigger('click');
    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', 'all-network']]);
  });

  it('says allowing every host for the project is saved for its other discussions', async () => {
    const card = mountCard(networkAction());

    await button(card, 'Allow all network access in project').trigger('click');

    expect(card.get('[data-testid="broad-grant-confirm"]').text()).toContain('every discussion of this project');
    expect(card.emitted('approve')).toBeUndefined();
  });

  it('allows the host, not every host, from the keyboard', async () => {
    const card = mountCard(networkAction());
    (card.element as HTMLElement).focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's' }));
    await card.vm.$nextTick();

    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', undefined]]);
  });
});
