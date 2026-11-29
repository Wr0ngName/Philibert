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
    expect(rows.map(r => r.text())).toEqual([
      expect.stringContaining('Bash'),
      expect.stringContaining('Write'),
    ]);
    expect(rows[0].text()).toContain('npm test');
    expect(rows[1].text()).toContain('Any use of this tool');
    expect(rows[1].text()).toContain('shared, read-only');
  });

  it('counts session and project permissions in the badge', async () => {
    const wrapper = await mountOpen();

    expect(wrapper.find('button').attributes('title')).toBe('3 permissions active');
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
    id: 'perm-m', kind: 'mode', mode: 'acceptEdits', description: '', grantedAt: 0, sandboxed: true,
  };
  const SHELL_UNRESTRICTED: SessionPermissionEntry = {
    id: 'perm-u', kind: 'rule', toolName: 'PowerShell', ruleContent: 'Get-ChildItem', description: '', grantedAt: 0,
  };

  beforeEach(() => {
    setActivePinia(createPinia());
    (globalThis as unknown as { window: Record<string, unknown> }).window.electron = {
      claude: {
        getSessionPermissions: vi.fn().mockResolvedValue([SHELL_IN_SANDBOX, SHELL_UNRESTRICTED, SESSION_GRANT, MODE_IN_SANDBOX]),
        revokeSessionPermission: vi.fn(),
        getProjectPermissions: vi.fn().mockResolvedValue([]),
        revokeProjectPermission: vi.fn(),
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

  it('out of the sandbox, marks a grant made inside it inactive and one made outside it unrestricted, and the shield red', async () => {
    const wrapper = await mountOpen();

    await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
    await flushPromises();

    expect(reaches(wrapper)).toEqual(['inactive', 'unrestricted', 'inactive']);
    expect(wrapper.get('[data-testid="permissions-shield"]').classes()).toContain('text-red-500');
    expect(wrapper.get('[data-testid="permissions-shield"]').attributes('title')).toContain('not sandboxed');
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

    it('says a sandboxed discussion cannot start while the sandbox is not set up, and sets it up from here', async () => {
      const sandbox = onWindows(false);
      const wrapper = await mountOpen();

      expect(setup(wrapper).text()).toContain('Not set up on this computer yet: a sandboxed discussion cannot start until it is.');
      sandbox.windowsStatus.mockResolvedValue({ available: true, installed: true, policyLocked: false, reasons: [] });
      await wrapper.get('[data-testid="windows-sandbox-install"]').trigger('click');
      await flushPromises();

      expect(sandbox.installWindows).toHaveBeenCalledTimes(1);
      expect(setup(wrapper).exists()).toBe(false);
    });

    /** The switch, off and not to be turned on, and why, with no setup to try. */
    function expectNotOffered(wrapper: ReturnType<typeof mount>): void {
      const toggle = wrapper.get('[data-testid="sandbox-toggle"]');
      expect(toggle.attributes('aria-checked')).toBe('false');
      expect(toggle.attributes('disabled')).toBeDefined();
      expect(setup(wrapper).text()).toContain('Claude Code does not offer its sandbox on this computer');
      expect(wrapper.get('[data-testid="sandbox-summary"]').text()).toContain('Not sandboxed');
      expect(wrapper.find('[data-testid="windows-sandbox-install"]').exists()).toBe(false);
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

    it('says nothing of the setup once it is done', async () => {
      onWindows(true);
      const wrapper = await mountOpen();

      expect(setup(wrapper).exists()).toBe(false);
    });

    it('says nothing of the setup for a discussion out of the sandbox, which needs none', async () => {
      const sandbox = onWindows(false);
      const wrapper = await mountOpen();

      await wrapper.get('[data-testid="sandbox-toggle"]').trigger('click');
      await flushPromises();

      expect(setup(wrapper).exists()).toBe(false);
      expect(sandbox.windowsStatus).toHaveBeenCalledTimes(1);
    });
  });
});
