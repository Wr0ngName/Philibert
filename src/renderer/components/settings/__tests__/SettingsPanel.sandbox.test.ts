/**
 * The shell sandbox in Settings: whether new discussions start in it, and
 * the sites and folders it lets sandboxed commands reach — one a line,
 * what the sandbox would not take said and not saved. On Windows, its
 * one-time setup, run from here.
 *
 * The dialog is real; only the preload API is faked (support/settings-boundary).
 */

import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { DEFAULT_CONFIG } from '@shared/types';

import { resetWindowsSandboxState } from '../../../composables/useWindowsSandbox';
import { useSettingsStore } from '../../../stores/settings';

import { fakeElectron, mountSettings } from './support/settings-boundary';

vi.mock('../../../utils/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const configApi = { set: vi.fn() };

type Panel = ReturnType<typeof mountSettings>;
let wrapper: Panel | null = null;

async function click(panel: Panel, text: string): Promise<void> {
  const button = panel.findAll('button').find((b) => b.text() === text);
  if (!button) throw new Error(`no ${text} button`);
  await button.trigger('click');
  await flushPromises();
}

const section = (panel: Panel) => panel.get('[data-testid="sandbox-settings"]');

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  configApi.set.mockResolvedValue(undefined);
  fakeElectron({ config: configApi });
  useSettingsStore().config = {
    ...DEFAULT_CONFIG, advancedSettings: true,
    sandbox: { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: ['example.com'], allowWrite: ['~/.npm'] },
  };
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe('the shell sandbox in Settings', () => {
  it('shows what is saved, one entry a line', async () => {
    wrapper = mountSettings();
    await flushPromises();

    expect((wrapper.get('#sandbox-domains').element as HTMLTextAreaElement).value).toBe('example.com');
    expect((wrapper.get('#sandbox-write').element as HTMLTextAreaElement).value).toBe('~/.npm');
    expect(section(wrapper).text()).toContain('Not sandboxed, a command can change any of your files.');
    expect(wrapper.get('[data-testid="edit-default-toggle"]').attributes('aria-checked')).toBe('false');
  });

  it('saves "edit without asking" for new discussions, beside the sandbox', async () => {
    wrapper = mountSettings();
    await flushPromises();

    await wrapper.get('[data-testid="edit-default-toggle"]').trigger('click');
    await click(wrapper, 'Save Changes');

    expect(configApi.set).toHaveBeenCalledWith({ sandbox: expect.objectContaining({ enabledByDefault: true, editWithoutAskingByDefault: true }) });
  });

  it('saves "read anywhere without asking" for new discussions, off until switched on', async () => {
    wrapper = mountSettings();
    await flushPromises();
    expect(wrapper.get('[data-testid="read-default-toggle"]').attributes('aria-checked')).toBe('false');

    await wrapper.get('[data-testid="read-default-toggle"]').trigger('click');
    await click(wrapper, 'Save Changes');

    expect(configApi.set).toHaveBeenCalledWith({ sandbox: expect.objectContaining({ editWithoutAskingByDefault: false, readAnywhereByDefault: true }) });
  });

  it('saves the default and the lists, leaving out what the sandbox would not take', async () => {
    wrapper = mountSettings();
    await flushPromises();

    await section(wrapper).get('button[role="switch"], input[type="checkbox"]').trigger('click');
    await wrapper.get('#sandbox-domains').setValue('example.com\n\n *.npmjs.org \nhttps://bad.example/x');
    await wrapper.get('#sandbox-write').setValue('~/.npm\nrelative/dir\n/srv/cache');
    expect(section(wrapper).text()).toContain('Not a host name, and not saved: https://bad.example/x');
    expect(section(wrapper).text()).toContain('Not an absolute path, and not saved: relative/dir');
    await click(wrapper, 'Save Changes');

    expect(configApi.set).toHaveBeenCalledWith({
      sandbox: { enabledByDefault: false, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: ['example.com', '*.npmjs.org'], allowWrite: ['~/.npm', '/srv/cache'] },
    });
  });

  describe('starting new discussions unsandboxed while a shell is allowed whole', () => {
    const confirm = (panel: Panel) => panel.find('[data-testid="sandbox-default-off-confirm"]');
    const toggle = (panel: Panel) => panel.get('[data-testid="sandbox-default-toggle"]');

    /** Bash allowed everywhere, and PowerShell in two of three projects, one of them with archived discussions only. */
    function allowed() {
      const getToolGrants = vi.fn(async (dir: string | null) => {
        if (dir === null) return [{ toolName: 'Bash', scope: 'global' }];
        const own = dir === '/p/one' || dir === '/p/old' ? [{ toolName: 'PowerShell', scope: 'project' }] : [];
        return [...own, { toolName: 'Bash', scope: 'global' }];
      });
      fakeElectron({
        config: configApi,
        claude: { getToolGrants },
        conversation: { projectFolders: vi.fn().mockResolvedValue({ active: ['/p/one', '/p/two'], archived: ['/p/old'] }) },
      });
      return getToolGrants;
    }

    it('asks first, saying which commands would run unasked and where they were allowed, then saves it off', async () => {
      const getToolGrants = allowed();
      wrapper = mountSettings();
      await flushPromises();

      await toggle(wrapper).trigger('click');
      await flushPromises();

      expect(getToolGrants.mock.calls.map(([dir]) => dir)).toEqual([null, '/p/one', '/p/two', '/p/old']);
      expect(toggle(wrapper).attributes('aria-checked')).toBe('true');
      expect(confirm(wrapper).find('p').text()).toBe(
        'New discussions will start unsandboxed, and Claude will run any Bash or PowerShell command in them without asking (you allowed it everywhere, and in 2 projects): a command can change or delete any of your files, anywhere on this computer.',
      );

      await click(wrapper, 'Start them unsandboxed');
      expect(confirm(wrapper).exists()).toBe(false);
      expect(toggle(wrapper).attributes('aria-checked')).toBe('false');
      await click(wrapper, 'Save Changes');

      expect(configApi.set).toHaveBeenCalledWith({ sandbox: expect.objectContaining({ enabledByDefault: false }) });
    });

    it('does not ask when only some commands, or a file tool, are allowed', async () => {
      fakeElectron({
        config: configApi,
        claude: { getToolGrants: vi.fn().mockResolvedValue([{ toolName: 'Bash', ruleContent: 'npm test', scope: 'global' }, { toolName: 'Write', scope: 'global' }]) },
      });
      wrapper = mountSettings();
      await flushPromises();

      await toggle(wrapper).trigger('click');
      await flushPromises();

      expect(confirm(wrapper).exists()).toBe(false);
      expect(toggle(wrapper).attributes('aria-checked')).toBe('false');
    });

    it('keeps them sandboxed when told to', async () => {
      allowed();
      wrapper = mountSettings();
      await flushPromises();

      await toggle(wrapper).trigger('click');
      await flushPromises();
      await click(wrapper, 'Keep them sandboxed');
      await click(wrapper, 'Save Changes');

      expect(confirm(wrapper).exists()).toBe(false);
      expect(configApi.set).toHaveBeenCalledWith({ sandbox: expect.objectContaining({ enabledByDefault: true }) });
    });

    it('asks too when what is allowed cannot be read', async () => {
      fakeElectron({ config: configApi, claude: { getToolGrants: vi.fn().mockRejectedValue(new Error('unreadable')) } });
      wrapper = mountSettings();
      await flushPromises();

      await toggle(wrapper).trigger('click');
      await flushPromises();

      expect(confirm(wrapper).text()).toContain('could not be read');
      expect(toggle(wrapper).attributes('aria-checked')).toBe('true');
    });
  });

  it('goes back to what is saved on cancel', async () => {
    wrapper = mountSettings();
    await flushPromises();

    await wrapper.get('#sandbox-domains').setValue('other.example');
    await click(wrapper, 'Cancel');

    expect(configApi.set).not.toHaveBeenCalledWith(expect.objectContaining({ sandbox: expect.anything() }));
    expect((wrapper.get('#sandbox-domains').element as HTMLTextAreaElement).value).toBe('example.com');
  });
});

describe('the Windows sandbox setup in Settings', () => {
  const NOT_SET_UP = { available: true, installed: false, policyLocked: false, reasons: ['Sandbox user not provisioned'] };
  const SET_UP = { available: true, installed: true, policyLocked: false, reasons: [] };

  function onWindows(sandbox: Record<string, unknown>) {
    return fakeElectron({ config: configApi, sandbox }, 'win32').sandbox as Record<string, ReturnType<typeof vi.fn>>;
  }

  beforeEach(resetWindowsSandboxState);

  const setup = (panel: Panel) => panel.get('[data-testid="windows-sandbox-setup"]');
  const state = (panel: Panel) => panel.get('[data-testid="windows-sandbox-state"]').text();

  it('says it is not set up, sets it up at a click, and then says it is', async () => {
    const api = onWindows({
      windowsStatus: vi.fn().mockResolvedValueOnce(NOT_SET_UP).mockResolvedValueOnce(SET_UP),
      installWindows: vi.fn().mockResolvedValue({ status: 'ok', message: 'Sandbox user and network filters installed.' }),
    });
    wrapper = mountSettings();
    await flushPromises();

    expect(state(wrapper)).toBe('Not set up on this computer yet. Until it is, shell commands run unsandboxed — each still asked for unless you allow it.');
    expect(wrapper.get('[data-testid="sandbox-default-toggle"]').attributes('disabled')).toBeDefined();
    expect(setup(wrapper).text()).toContain('Windows asks for administrator permission');

    await click(wrapper, 'Set up the sandbox');

    expect(api.installWindows).toHaveBeenCalledTimes(1);
    expect(state(wrapper)).toBe('Set up on this computer.');
    expect(wrapper.get('[data-testid="sandbox-default-toggle"]').attributes('disabled')).toBeUndefined();
    expect(wrapper.get('[data-testid="sandbox-default-toggle"]').attributes('aria-checked')).toBe('true');
    expect(wrapper.find('[data-testid="windows-sandbox-install"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="windows-sandbox-result"]').exists()).toBe(false);
  });

  it('asks the user to choose Yes at the Windows prompt while it runs', async () => {
    let finish: (value: unknown) => void = () => {};
    onWindows({ installWindows: vi.fn(() => new Promise((resolve) => { finish = resolve; })) });
    wrapper = mountSettings();
    await flushPromises();

    await wrapper.get('[data-testid="windows-sandbox-install"]').trigger('click');
    expect(setup(wrapper).text()).toContain('Choose Yes when Windows asks for permission');

    finish({ status: 'ok', message: '' });
    await flushPromises();
    expect(setup(wrapper).text()).not.toContain('Choose Yes when Windows asks for permission');
  });

  it('says a declined Windows prompt left it unfinished, and offers it again', async () => {
    onWindows({ installWindows: vi.fn().mockResolvedValue({ status: 'cancelled', message: 'Install was cancelled at the elevation prompt.' }) });
    wrapper = mountSettings();
    await flushPromises();

    await click(wrapper, 'Set up the sandbox');

    expect(wrapper.get('[data-testid="windows-sandbox-result"]').text()).toBe(
      'The Windows permission prompt was declined, so the setup did not finish. Try again and choose Yes.',
    );
    expect(wrapper.find('[data-testid="windows-sandbox-install"]').exists()).toBe(true);
  });

  it('says what Claude Code said when the setup failed', async () => {
    onWindows({ installWindows: vi.fn().mockResolvedValue({ status: 'error', message: 'The install timed out after 2 minutes.' }) });
    wrapper = mountSettings();
    await flushPromises();

    await click(wrapper, 'Set up the sandbox');

    expect(wrapper.get('[data-testid="windows-sandbox-result"]').text()).toBe(
      'The setup did not finish. Claude Code said: The install timed out after 2 minutes.',
    );
  });

  it('says Claude Code does not offer its sandbox here, in its words too, its default off and not to be turned on', async () => {
    onWindows({ windowsStatus: vi.fn().mockResolvedValue({
      available: false, installed: false, policyLocked: false, reasons: ['The Windows sandbox is not enabled on this build.'],
    }) });
    wrapper = mountSettings();
    await flushPromises();

    expect(state(wrapper)).toContain('Claude Code does not offer its sandbox on this computer: on Windows it is still experimental');
    expect(state(wrapper)).toContain('Until it is, shell commands run unsandboxed');
    expect(wrapper.get('[data-testid="windows-sandbox-reasons"]').text()).toBe('Claude Code says: The Windows sandbox is not enabled on this build.');
    expect(wrapper.find('[data-testid="windows-sandbox-install"]').exists()).toBe(false);
    const toggle = wrapper.get('[data-testid="sandbox-default-toggle"]');
    expect(toggle.attributes('aria-checked')).toBe('false');
    expect(toggle.attributes('disabled')).toBeDefined();
  });

  it('keeps the default as saved where Claude Code does not offer its sandbox, for when it does', async () => {
    onWindows({ windowsStatus: vi.fn().mockResolvedValue({ available: false, installed: false, policyLocked: false, reasons: [] }) });
    wrapper = mountSettings();
    await flushPromises();

    await click(wrapper, 'Save Changes');

    expect(configApi.set).toHaveBeenCalledWith(expect.objectContaining({ sandbox: expect.objectContaining({ enabledByDefault: true }) }));
  });

  it('offers no setup when an administrator manages it', async () => {
    onWindows({ windowsStatus: vi.fn().mockResolvedValue({ available: true, installed: false, policyLocked: true, reasons: [] }) });
    wrapper = mountSettings();
    await flushPromises();

    expect(state(wrapper)).toContain('your administrator manages it');
    expect(wrapper.find('[data-testid="windows-sandbox-install"]').exists()).toBe(false);
  });

  it('offers the setup when it cannot tell whether it is set up', async () => {
    onWindows({ windowsStatus: vi.fn().mockResolvedValue({ available: null, installed: null, policyLocked: false, reasons: [] }) });
    wrapper = mountSettings();
    await flushPromises();

    expect(state(wrapper)).toBe('Could not tell whether it is set up on this computer. Until it can, shell commands run unsandboxed.');
    expect(wrapper.find('[data-testid="windows-sandbox-install"]').exists()).toBe(true);
  });

  it('is not shown on Linux, which says what to install instead, nor on macOS', async () => {
    const linux = fakeElectron({ config: configApi }, 'linux').sandbox as Record<string, ReturnType<typeof vi.fn>>;
    wrapper = mountSettings();
    await flushPromises();
    expect(wrapper.find('[data-testid="windows-sandbox-setup"]').exists()).toBe(false);
    expect(section(wrapper).text()).toContain('sudo apt install bubblewrap socat');
    expect(linux.windowsStatus).not.toHaveBeenCalled();
    wrapper.unmount();

    fakeElectron({ config: configApi }, 'darwin');
    wrapper = mountSettings();
    await flushPromises();
    expect(wrapper.find('[data-testid="windows-sandbox-setup"]').exists()).toBe(false);
    expect(section(wrapper).text()).not.toContain('bubblewrap');
  });
});
