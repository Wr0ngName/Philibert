/**
 * Tests for the active permissions dropdown: project-scoped entries from the
 * working directory's settings files are listed beside the session grants,
 * can be revoked when they live in the local file, and are re-read when the
 * file watcher reports a change to a project settings file.
 */

import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { FileChange, ProjectPermissionEntry, SessionPermissionEntry } from '@shared/types';

vi.mock('../../../utils/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { resetWindowsSandboxState, useWindowsSandbox } from '../../../composables/useWindowsSandbox';
import { useChatStore } from '../../../stores/chat';
import { useConversationsStore } from '../../../stores/conversations';
import { useSettingsStore } from '../../../stores/settings';
import { useUiStore } from '../../../stores/ui';
import SessionPermissionsDropdown from '../SessionPermissionsDropdown.vue';

const PROJECT = '/home/user/project';

const LOCAL_RULE: ProjectPermissionEntry = {
  kind: 'rule', value: 'Bash(npm test)', toolName: 'Bash', ruleContent: 'npm test', source: 'local',
};
const SHARED_RULE: ProjectPermissionEntry = {
  kind: 'rule', value: 'Write', toolName: 'Write', source: 'shared',
};
const SESSION_GRANT: SessionPermissionEntry = {
  id: 'perm-1', kind: 'rule', toolName: 'WebSearch', description: 'Allow WebSearch for this session', grantedAt: 0,
};

let getProjectPermissions: ReturnType<typeof vi.fn>;
let revokeProjectPermission: ReturnType<typeof vi.fn>;
let emitFileChanges: (changes: FileChange[]) => void;

async function mountOpen() {
  const wrapper = mount(SessionPermissionsDropdown);
  await flushPromises();
  await wrapper.find('button').trigger('click');
  await flushPromises();
  return wrapper;
}

describe('SessionPermissionsDropdown project permissions', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    getProjectPermissions = vi.fn().mockResolvedValue([LOCAL_RULE, SHARED_RULE]);
    revokeProjectPermission = vi.fn().mockResolvedValue([SHARED_RULE]);
    (globalThis as unknown as { window: Record<string, unknown> }).window.electron = {
      claude: {
        getSessionPermissions: vi.fn().mockResolvedValue([SESSION_GRANT]),
        revokeSessionPermission: vi.fn(),
        getProjectPermissions,
        revokeProjectPermission,      },
      files: {
        onChange: vi.fn((callback: (changes: FileChange[]) => void) => {
          emitFileChanges = callback;
          return () => {};
        }),
      },
    } as never;
    useSettingsStore().config.workingDirectory = PROJECT;
    useConversationsStore().currentConversationId = 'conv-1';
    useChatStore().setCurrentConversation('conv-1');
  });

  it('lists project entries under their own heading, after the session grants', async () => {
    const wrapper = await mountOpen();

    expect(getProjectPermissions).toHaveBeenCalledWith(PROJECT);
    expect(wrapper.find('[data-testid="session-permissions-heading"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="project-permissions-heading"]').exists()).toBe(true);
    const rows = wrapper.findAll('[data-testid="project-permission"]');
    // Each in the approval card's sentence for it.
    // Named by the heading — "Allowed in project project" — not on each line again.
    expect(wrapper.get('[data-testid="session-permissions-heading"]').text()).toBe('Allowed in this discussion');
    expect(wrapper.get('[data-testid="project-permissions-heading"]').text()).toBe('Allowed in project project');
    expect(rows.map(r => r.text())).toEqual([
      expect.stringMatching(/^The command "npm test"\.claude\/settings\.local\.json/),
      expect.stringMatching(/^Writing files in the allowed folders\.claude\/settings\.json/),
    ]);
    expect(rows[1].text()).toContain('shared, read-only');
  });

  it('counts session and project permissions in the badge', async () => {
    const wrapper = await mountOpen();

    expect(wrapper.find('button').attributes('title')).toBe('Some changes happen unasked, only in the allowed folders — 3 permissions in force');
  });

  it('offers revoke only for entries in the local settings file', async () => {
    const wrapper = await mountOpen();

    const rows = wrapper.findAll('[data-testid="project-permission"]');
    expect(rows[0].find('[data-testid="revoke-project-permission"]').exists()).toBe(true);
    expect(rows[1].find('[data-testid="revoke-project-permission"]').exists()).toBe(false);
  });

  it('revokes through IPC and shows the list it returns', async () => {
    const wrapper = await mountOpen();

    await wrapper.find('[data-testid="revoke-project-permission"]').trigger('click');
    await flushPromises();

    expect(revokeProjectPermission).toHaveBeenCalledWith(PROJECT, 'rule', 'Bash(npm test)');
    expect(wrapper.findAll('[data-testid="project-permission"]')).toHaveLength(1);
  });

  it("says why a removal failed in the discussion's error toast, as Electron's prefix and the error's class are not for the user", async () => {
    revokeProjectPermission.mockRejectedValue(new Error(
      "Error invoking remote method 'claude:revoke-project-permission': ConfigurationError: Could not save settings.local.json.",
    ));
    const wrapper = await mountOpen();

    await wrapper.find('[data-testid="revoke-project-permission"]').trigger('click');
    await flushPromises();

    expect(useChatStore().error).toBe('The permission change failed: Could not save settings.local.json.');
    expect(wrapper.findAll('[data-testid="project-permission"]')).toHaveLength(2);
  });

  it('re-reads when a project settings file changes, and only then', async () => {
    await mountOpen();
    getProjectPermissions.mockClear();

    emitFileChanges([{ type: 'change', path: `${PROJECT}/src/index.ts` }]);
    await flushPromises();
    expect(getProjectPermissions).not.toHaveBeenCalled();

    emitFileChanges([{ type: 'change', path: `${PROJECT}/.claude/settings.local.json` }]);
    await flushPromises();
    expect(getProjectPermissions).toHaveBeenCalledWith(PROJECT);
  });

  it('matches Windows paths from the watcher too', async () => {
    await mountOpen();
    getProjectPermissions.mockClear();

    emitFileChanges([{ type: 'add', path: 'C:\\work\\project\\.claude\\settings.json' }]);
    await flushPromises();

    expect(getProjectPermissions).toHaveBeenCalledTimes(1);
  });

  it('re-reads for the new project when the working directory changes', async () => {
    await mountOpen();
    getProjectPermissions.mockClear();

    useSettingsStore().config.workingDirectory = '/home/user/other';
    await flushPromises();

    expect(getProjectPermissions).toHaveBeenCalledWith('/home/user/other');
  });

  it("opens Project settings, where all of this project's own settings are", async () => {
    const wrapper = await mountOpen();

    await wrapper.find('[data-testid="open-project-settings"]').trigger('click');
    await flushPromises();

    const ui = useUiStore();
    expect(ui.showSettings).toBe(true);
    expect(ui.pendingSettingsTab).toBe('project');
    expect(wrapper.find('[data-testid="open-project-settings"]').exists()).toBe(false);
  });
});

describe('SessionPermissionsDropdown sandbox', () => {
  const SHELL_IN_SANDBOX: SessionPermissionEntry = {
    id: 'perm-s', kind: 'rule', toolName: 'Bash', description: 'Allow Bash for this session', grantedAt: 0, sandboxed: true,
  };
  const MODE_IN_SANDBOX: SessionPermissionEntry = {
    id: 'perm-m', kind: 'directory', directory: '/home/user/other', description: '', grantedAt: 0, sandboxed: true,
  };
  const SHELL_UNRESTRICTED: SessionPermissionEntry = {
    id: 'perm-u', kind: 'rule', toolName: 'PowerShell', ruleContent: 'Get-ChildItem', description: '', grantedAt: 0,
  };

  /** The shells allowed whole by a saved rule (main: ProjectPermissionService.wholeToolGrants). */
  let getToolGrants: ReturnType<typeof vi.fn>;
  /** The running session's edit mode, switched (main: ClaudeCodeService.setEditWithoutAsking). */
  let setEditWithoutAsking: ReturnType<typeof vi.fn>;
  /** The running session's reading anywhere, switched (main: ClaudeCodeService.setReadAnywhere). */
  let setReadAnywhere: ReturnType<typeof vi.fn>;
  /** The sandbox switched, told to the running session (main: ClaudeCodeService.discussionSettingsChanged). */
  let discussionSettingsChanged: ReturnType<typeof vi.fn>;
  /** "Stop and apply now" on a pending change (main: ClaudeCodeService.applyPermissionsNow). */
  let applyPermissionsNow: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setActivePinia(createPinia());
    getToolGrants = vi.fn().mockResolvedValue([]);
    setEditWithoutAsking = vi.fn().mockResolvedValue(undefined);
    setReadAnywhere = vi.fn().mockResolvedValue(undefined);
    discussionSettingsChanged = vi.fn().mockResolvedValue(false);
    applyPermissionsNow = vi.fn().mockResolvedValue(undefined);
    (globalThis as unknown as { window: Record<string, unknown> }).window.electron = {
      claude: {
        getSessionPermissions: vi.fn().mockResolvedValue([SHELL_IN_SANDBOX, SHELL_UNRESTRICTED, SESSION_GRANT, MODE_IN_SANDBOX]),
        revokeSessionPermission: vi.fn(),
        getProjectPermissions: vi.fn().mockResolvedValue([]),
        revokeProjectPermission: vi.fn(),
        getToolGrants,
        setEditWithoutAsking,
        setReadAnywhere,
        discussionSettingsChanged,
        applyPermissionsNow,
      },
      config: { set: vi.fn().mockResolvedValue(undefined) },
      files: { onChange: vi.fn(() => () => {}) },
    } as never;
    useSettingsStore().config.workingDirectory = PROJECT;
    useConversationsStore().currentConversationId = 'conv-1';
    useChatStore().setCurrentConversation('conv-1');
  });

  const reaches = (wrapper: ReturnType<typeof mount>) =>
    wrapper.findAll('[data-testid="shell-reach"]').map((badge) => badge.text());

  it('shows the discussion sandboxed, and every shell grant as reaching only inside it', async () => {
    const wrapper = await mountOpen();

    expect(wrapper.get('[data-testid="sandbox-toggle"]').attributes('aria-checked')).toBe('true');
    expect(reaches(wrapper)).toEqual(['sandboxed', 'sandboxed']);
    expect(wrapper.get('[data-testid="permissions-shield"]').classes()).not.toContain('text-red-500');
  });

  it('takes this discussion out of the sandbox, leaving the default for new ones as it was', async () => {
    const wrapper = await mountOpen();

    await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
    await flushPromises();

    expect(useConversationsStore().settingsOf('conv-1').sandboxed).toBe(false);
    expect(useSettingsStore().sandbox.enabledByDefault).toBe(true);
    expect(window.electron.config.set).not.toHaveBeenCalled();
  });

  it('tells the running session at once, for it to start again sandboxed as it now is', async () => {
    const wrapper = await mountOpen();

    await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
    await flushPromises();

    expect(discussionSettingsChanged).toHaveBeenCalledWith('conv-1', expect.objectContaining({ sandboxed: false }));
  });

  it('puts the switch back when the user, asked as work ran, keeps the sandbox as it was', async () => {
    discussionSettingsChanged.mockResolvedValue(true);
    const wrapper = await mountOpen();

    await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
    await flushPromises();

    expect(useConversationsStore().settingsOf('conv-1').sandboxed).toBe(true);
    expect(wrapper.get('[data-testid="sandbox-toggle"]').attributes('aria-checked')).toBe('true');
  });

  describe('a change not applied to the session yet', () => {
    it('is said on the shield, and in the menu with what it waits for', async () => {
      useChatStore().setPermissionsPending('conv-1', '1 background task still running');
      const wrapper = await mountOpen();

      expect(wrapper.find('[data-testid="permissions-pending-dot"]').exists()).toBe(true);
      expect(wrapper.get('[data-testid="permissions-shield"]').attributes('title')).toMatch(/^Changes not applied yet/);
      expect(wrapper.get('[data-testid="permissions-pending"]').text()).toContain(
        'Changes not applied yet: 1 background task still running. Until it ends, the previous permissions stay in force.',
      );
    });

    it('is applied now, stopping what runs, from its button', async () => {
      useChatStore().setPermissionsPending('conv-1', '1 background task still running');
      const wrapper = await mountOpen();

      await wrapper.get('[data-testid="apply-permissions-now"]').trigger('click');

      expect(applyPermissionsNow).toHaveBeenCalledWith('conv-1');
    });

    it('is not shown once applied, nor for another discussion', async () => {
      useChatStore().setPermissionsPending('conv-2', '1 background task still running');
      useChatStore().setPermissionsPending('conv-1', '1 background task still running');
      useChatStore().setPermissionsPending('conv-1', null);
      const wrapper = await mountOpen();

      expect(wrapper.find('[data-testid="permissions-pending-dot"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="permissions-pending"]').exists()).toBe(false);
    });
  });

  it('out of the sandbox, marks a grant made inside it stopped and one made outside it as reaching anywhere, and the shield red', async () => {
    const wrapper = await mountOpen();

    await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
    await flushPromises();

    expect(reaches(wrapper)).toEqual(['stopped', 'not sandboxed', 'stopped']);
    expect(wrapper.get('[data-testid="permissions-shield"]').classes()).toContain('text-red-500');
    expect(wrapper.get('[data-testid="permissions-shield"]').attributes('title')).toContain('Some Bash/PowerShell commands run unasked, outside the sandbox');
  });

  describe('leaving it while a shell is allowed whole', () => {
    const confirm = (wrapper: ReturnType<typeof mount>) => wrapper.find('[data-testid="sandbox-leave-confirm"]');

    it('asks first, saying which commands would run unasked, where they were allowed, and what is at risk', async () => {
      getToolGrants.mockResolvedValue([{ toolName: 'Bash', scope: 'project' }]);
      const wrapper = await mountOpen();

      await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
      await flushPromises();

      expect(getToolGrants).toHaveBeenCalledWith(PROJECT);
      expect(useConversationsStore().settingsOf('conv-1').sandboxed).toBe(true);
      expect(confirm(wrapper).find('p').text()).toBe(
        'Out of the sandbox, Claude will run any Bash command without asking (you allowed it for this project): it can change or delete any of your files, anywhere on this computer.',
      );

      await wrapper.get('[data-testid="sandbox-leave"]').trigger('click');
      await flushPromises();

      expect(useConversationsStore().settingsOf('conv-1').sandboxed).toBe(false);
      expect(confirm(wrapper).exists()).toBe(false);
    });

    it('leaves at once when only some commands, or a file tool, are allowed: no "any command" to warn of', async () => {
      getToolGrants.mockResolvedValue([{ toolName: 'Bash', ruleContent: 'npm test', scope: 'project' }, { toolName: 'Write', scope: 'project' }]);
      const wrapper = await mountOpen();

      await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
      await flushPromises();

      expect(confirm(wrapper).exists()).toBe(false);
      expect(useConversationsStore().settingsOf('conv-1').sandboxed).toBe(false);
    });

    it('stays sandboxed when told to', async () => {
      getToolGrants.mockResolvedValue([{ toolName: 'Bash', scope: 'global' }, { toolName: 'PowerShell', scope: 'project' }]);
      const wrapper = await mountOpen();

      await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
      await flushPromises();
      expect(confirm(wrapper).text()).toContain('any Bash or PowerShell command without asking (you allowed it everywhere, for this project)');

      await wrapper.get('[data-testid="sandbox-stay"]').trigger('click');
      await flushPromises();

      expect(useConversationsStore().settingsOf('conv-1').sandboxed).toBe(true);
      expect(confirm(wrapper).exists()).toBe(false);
    });

    it('counts a whole shell this session allowed outside the sandbox, not one allowed inside it nor one command', async () => {
      const outside: SessionPermissionEntry = { id: 'perm-o', kind: 'rule', toolName: 'Bash', description: '', grantedAt: 0 };
      (window.electron.claude.getSessionPermissions as ReturnType<typeof vi.fn>).mockResolvedValue([SHELL_IN_SANDBOX, SHELL_UNRESTRICTED, outside]);
      const wrapper = await mountOpen();

      await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
      await flushPromises();

      expect(confirm(wrapper).text()).toContain('any Bash command without asking (you allowed it in this discussion)');
    });

    it('asks too when what is allowed cannot be read', async () => {
      getToolGrants.mockRejectedValue(new Error('unreadable settings'));
      const wrapper = await mountOpen();

      await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
      await flushPromises();

      expect(useConversationsStore().settingsOf('conv-1').sandboxed).toBe(true);
      expect(confirm(wrapper).text()).toContain('could not be read');
    });
  });

  describe('its edit mode', () => {
    const shield = (wrapper: ReturnType<typeof mount>) => wrapper.get('[data-testid="permissions-shield"]');

    // Nothing allowed this session: what the colour says is the edit mode's.
    beforeEach(() => {
      (window.electron.claude.getSessionPermissions as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    });

    it('is a switch right by the sandbox, off by default: every change asks', async () => {
      const wrapper = await mountOpen();

      expect(wrapper.get('[data-testid="edit-toggle"]').attributes('aria-checked')).toBe('false');
      expect(wrapper.get('[data-testid="edit-summary"]').text()).toBe('Every edit asks.');
      expect(shield(wrapper).attributes('data-state')).toBe('asks');
      expect(shield(wrapper).classes()).toContain('text-emerald-600');
    });

    it('switches the running session at once, says what it lets through, and turns the shield amber with a pulse', async () => {
      const wrapper = await mountOpen();

      await wrapper.get('[data-testid="edit-toggle"]').trigger('click');
      await flushPromises();
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
      await flushPromises();

      expect(setEditWithoutAsking).toHaveBeenCalledWith('conv-1', true);
      expect(useConversationsStore().settingsOf('conv-1').editWithoutAsking).toBe(true);
      expect(wrapper.get('[data-testid="edit-summary"]').text()).toBe('Edits, and rm/mv/cp, in the allowed folders: unasked.');
      expect(shield(wrapper).attributes('data-state')).toBe('folders');
      expect(shield(wrapper).classes()).toContain('text-amber-500');
      expect(shield(wrapper).find('svg').classes()).toContain('shield-pulse');
    });

    it('says when Claude Code is planning, a mode the switch has no position for', async () => {
      useConversationsStore().noteReportedMode('conv-1', 'plan');
      const wrapper = await mountOpen();

      expect(wrapper.get('[data-testid="edit-other-mode"]').text()).toBe('Claude Code is planning: it changes nothing until you approve its plan.');
    });
  });

  describe('its reading anywhere', () => {
    beforeEach(() => {
      (window.electron.claude.getSessionPermissions as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    });

    it('is a switch right under the edit mode, off by default: a read outside the allowed folders asks', async () => {
      const wrapper = await mountOpen();

      const switches = wrapper.findAll('[role="switch"]').map((s) => s.attributes('data-testid'));
      expect(switches.slice(switches.indexOf('edit-toggle'), switches.indexOf('edit-toggle') + 2)).toEqual(['edit-toggle', 'read-toggle']);
      expect(wrapper.get('[data-testid="read-toggle"]').attributes('aria-checked')).toBe('false');
      expect(wrapper.get('[data-testid="read-summary"]').text()).toBe('Reads outside the allowed folders ask.');
    });

    it('switches the running session at once and says what it lets through, the shield staying as it was: a read changes nothing', async () => {
      const wrapper = await mountOpen();

      await wrapper.get('[data-testid="read-toggle"]').trigger('click');
      await flushPromises();

      expect(setReadAnywhere).toHaveBeenCalledWith('conv-1', true);
      expect(setEditWithoutAsking).not.toHaveBeenCalled();
      expect(useConversationsStore().settingsOf('conv-1').readAnywhere).toBe(true);
      expect(wrapper.get('[data-testid="read-toggle"]').attributes('aria-checked')).toBe('true');
      expect(wrapper.get('[data-testid="read-summary"]').text()).toBe('Any file on this computer: read unasked.');
      expect(wrapper.get('[data-testid="permissions-shield"]').attributes('data-state')).toBe('asks');
    });
  });

  describe("the shield's colour: how far something can change without asking", () => {
    const state = (wrapper: ReturnType<typeof mount>) => wrapper.get('[data-testid="permissions-shield"]').attributes('data-state');
    const sessionRules = (...entries: SessionPermissionEntry[]) =>
      (window.electron.claude.getSessionPermissions as ReturnType<typeof vi.fn>).mockResolvedValue(entries);
    const bash = (sandboxed = false, ruleContent?: string): SessionPermissionEntry => ({
      id: `b-${String(sandboxed)}-${ruleContent ?? ''}`, kind: 'rule', toolName: 'Bash', description: '', grantedAt: 0,
      ...(ruleContent ? { ruleContent } : {}), ...(sandboxed ? { sandboxed } : {}),
    });

    it('is green out of the sandbox when every change asks: nothing changes unless allowed there and then', async () => {
      sessionRules(SESSION_GRANT);
      await useConversationsStore().setCurrentSettings({ sandboxed: false });
      const wrapper = await mountOpen();

      expect(state(wrapper)).toBe('asks');
      expect(wrapper.get('[data-testid="shield-level"]').text()).toBe('Every change asks first');
    });

    it('is red out of the sandbox with a command allowed without asking — one command, or the shell whole', async () => {
      sessionRules(bash(false, 'npm test'));
      await useConversationsStore().setCurrentSettings({ sandboxed: false });

      expect(state(await mountOpen())).toBe('anywhere');
    });

    it("is red for a project's or everywhere's command rule too", async () => {
      sessionRules();
      (window.electron.claude.getProjectPermissions as ReturnType<typeof vi.fn>).mockResolvedValue([
        { kind: 'rule', value: 'Bash(npm test)', toolName: 'Bash', ruleContent: 'npm test', source: 'local' },
      ]);
      await useConversationsStore().setCurrentSettings({ sandboxed: false });
      expect(state(await mountOpen())).toBe('anywhere');

      (window.electron.claude.getProjectPermissions as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      getToolGrants.mockResolvedValue([{ toolName: 'PowerShell', scope: 'global' }]);
      expect(state(await mountOpen())).toBe('anywhere');
      expect(getToolGrants).toHaveBeenCalledWith(null);
    });

    it('is amber for a command allowed in the sandbox, which stays in the allowed folders', async () => {
      sessionRules(bash(true));

      expect(state(await mountOpen())).toBe('folders');
    });

    it('is amber for a file tool allowed, whose writes elsewhere ask', async () => {
      sessionRules();
      getToolGrants.mockResolvedValue([{ toolName: 'Write', scope: 'global' }]);
      await useConversationsStore().setCurrentSettings({ sandboxed: false });

      expect(state(await mountOpen())).toBe('folders');
    });

    it('is green again out of the sandbox for a command allowed only inside it: it asks again', async () => {
      sessionRules(bash(true));
      await useConversationsStore().setCurrentSettings({ sandboxed: false });

      expect(state(await mountOpen())).toBe('asks');
    });
  });

  describe('on Windows', () => {
    /** On Windows, with the sandbox's setup as `windowsStatus` says; the sandbox API faked. */
    function onWindows(installed: boolean | null, available: boolean | null = true) {
      const sandbox = {
        windowsStatus: vi.fn().mockResolvedValue({ available, installed, policyLocked: false, reasons: [] }),
        installWindows: vi.fn().mockResolvedValue({ status: 'ok', message: '' }),
      };
      Object.assign(window.electron, { platform: 'win32', sandbox });
      return sandbox;
    }

    beforeEach(resetWindowsSandboxState);

    const setup = (wrapper: ReturnType<typeof mount>) => wrapper.find('[data-testid="windows-sandbox-setup"]');

    /** The sandbox's own lines: not the edit mode's nor reading anywhere's, below it. */
    const sandboxLines = (wrapper: ReturnType<typeof mount>) =>
      wrapper.get('[data-testid="sandbox-section"]').findAll('p:not([data-testid^="edit-"]):not([data-testid^="read-"])').map((p) => p.text());

    /** The switch's state: on or off, and whether it can be changed. */
    const toggle = (wrapper: ReturnType<typeof mount>) => {
      const element = wrapper.get('[data-testid="sandbox-toggle"]');
      return { on: element.attributes('aria-checked') === 'true', disabled: element.attributes('disabled') !== undefined };
    };

    it('keeps the switch off until the sandbox is set up, with one line and the setup, then lets it be used', async () => {
      const sandbox = onWindows(false);
      await useWindowsSandbox().refresh();
      const wrapper = await mountOpen();

      expect(toggle(wrapper)).toEqual({ on: false, disabled: true });
      expect(sandboxLines(wrapper)).toEqual([
        'Sandbox not set up. Bash/PowerShell run unconfined.',
      ]);

      sandbox.windowsStatus.mockResolvedValue({ available: true, installed: true, policyLocked: false, reasons: [] });
      await wrapper.get('[data-testid="windows-sandbox-install"]').trigger('click');
      await flushPromises();

      expect(sandbox.installWindows).toHaveBeenCalledTimes(1);
      expect(setup(wrapper).exists()).toBe(false);
      // The discussion's own choice, sandboxed by default, applies from then on.
      expect(toggle(wrapper)).toEqual({ on: true, disabled: false });
    });

    it('says a declined setup in a few words, and offers it again', async () => {
      const sandbox = onWindows(false);
      sandbox.installWindows.mockResolvedValue({ status: 'cancelled', message: 'Install was cancelled at the elevation prompt.' });
      await useWindowsSandbox().refresh();
      const wrapper = await mountOpen();

      await wrapper.get('[data-testid="windows-sandbox-install"]').trigger('click');
      await flushPromises();

      expect(wrapper.get('[data-testid="windows-sandbox-result"]').text()).toBe('Setup cancelled at the Windows prompt.');
      expect(wrapper.find('[data-testid="windows-sandbox-install"]').exists()).toBe(true);
    });

    /** The switch, off and not to be turned on, and one line: not available, and what to be careful about. */
    function expectNotOffered(wrapper: ReturnType<typeof mount>): void {
      const toggle = wrapper.get('[data-testid="sandbox-toggle"]');
      expect(toggle.attributes('aria-checked')).toBe('false');
      expect(toggle.attributes('disabled')).toBeDefined();
      expect(sandboxLines(wrapper)).toEqual([
        'Sandbox not available. Bash/PowerShell run unconfined.',
      ]);
      expect(setup(wrapper).exists()).toBe(false);
    }

    it('shows a discussion left sandboxed where Claude Code does not offer its sandbox as running unsandboxed, its switch off for good', async () => {
      onWindows(false, false);
      // Sandboxed before it was known not to be offered (as by 0.32.5-rc.5).
      await useConversationsStore().setCurrentSettings({ sandboxed: true });
      await useWindowsSandbox().refresh();
      const wrapper = await mountOpen();

      expectNotOffered(wrapper);
      await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-testid="sandbox-toggle"]').attributes('aria-checked')).toBe('false');
    });

    it('shows a new discussion out of the sandbox where Claude Code does not offer it, and why', async () => {
      onWindows(false, false);
      // Read at app start, before any discussion is opened.
      await useWindowsSandbox().refresh();
      const wrapper = await mountOpen();

      expectNotOffered(wrapper);
    });

    it('shows the switch as usual, and no setup, once it is set up', async () => {
      onWindows(true);
      await useWindowsSandbox().refresh();
      const wrapper = await mountOpen();

      expect(toggle(wrapper)).toEqual({ on: true, disabled: false });
      expect(setup(wrapper).exists()).toBe(false);
    });
  });
});
