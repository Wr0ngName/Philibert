/**
 * Tests for McpServersPanel.
 *
 * The panel is the only place a non-technical user meets MCP, so these cover
 * the behaviours that decide whether they end up with a working server:
 * the empty and no-project states, that saving sends exactly what the user
 * typed, that a bad program path is called out before saving, and that a
 * failed save keeps the form open with its contents intact.
 *
 * `window.electron` is the process boundary, so it is the only thing
 * mocked — `mcp`, and the folders of the discussions the store reads (none);
 * the store runs for real.
 */

import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

import type { McpServerEntry } from '@shared/types';

import { useSettingsStore } from '../../../stores/settings';
import { logger } from '../../../utils/logger';
import McpServersPanel from '../McpServersPanel.vue';

const PROJECT = '/home/user/project';

const mcpApi = {
  list: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
  setEnabled: vi.fn(),
  checkCommand: vi.fn(),
  getRuntimeInfo: vi.fn(),
  pickExecutable: vi.fn(),
  pickFile: vi.fn(),
  globalTools: vi.fn(),
  setOffEverywhere: vi.fn(),
  saveUserServer: vi.fn(),
  removeUserServer: vi.fn(),
};

function stdioServer(overrides: Partial<McpServerEntry> = {}): McpServerEntry {
  return {
    name: 'gsc',
    transport: 'stdio',
    command: '/opt/gsc-mcp',
    enabled: true,
    check: { ok: true },
    ...overrides,
  };
}

function mountPanel(scope: 'project' | 'user' = 'project') {
  return mount(McpServersPanel, { props: { scope } });
}

/** Point the settings store at a project, or at none when null. */
function setProject(dir: string | null): void {
  const settings = useSettingsStore();
  settings.config.workingDirectory = dir ?? '';
}

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();

  mcpApi.list.mockResolvedValue([]);
  mcpApi.getRuntimeInfo.mockResolvedValue({ platform: 'linux', bundledNodePath: null });
  mcpApi.checkCommand.mockResolvedValue({ ok: true });

  (window as unknown as { electron: unknown }).electron = {
    mcp: mcpApi,
    conversation: { projectFolders: vi.fn().mockResolvedValue({ active: [], archived: [] }) },
  };
  setProject(PROJECT);
});

describe('project gating', () => {
  it('asks for a project folder before showing any controls', async () => {
    setProject(null);
    const wrapper = mountPanel();
    await flushPromises();

    expect(wrapper.text()).toContain('Choose a project folder first');
    expect(wrapper.text()).not.toContain('Add server');
    expect(mcpApi.list).not.toHaveBeenCalled();
  });

  it('loads the project servers on mount', async () => {
    mountPanel();
    await flushPromises();

    expect(mcpApi.list).toHaveBeenCalledWith(PROJECT);
    expect(mcpApi.getRuntimeInfo).toHaveBeenCalled();
  });
});

describe('server list', () => {
  it('shows an empty state when the project declares none', async () => {
    const wrapper = mountPanel();
    await flushPromises();

    expect(wrapper.text()).toContain('No tool servers in this project');
  });

  it('lists a server with its command and on/off state', async () => {
    mcpApi.list.mockResolvedValue([stdioServer({ args: ['--verbose'] })]);
    const wrapper = mountPanel();
    await flushPromises();

    expect(wrapper.text()).toContain('gsc');
    expect(wrapper.text()).toContain('/opt/gsc-mcp --verbose');
    expect(wrapper.text()).toContain('On');
  });

  it('shows a remote server by its url', async () => {
    mcpApi.list.mockResolvedValue([
      { name: 'remote', transport: 'http', url: 'https://example.com/mcp', enabled: true },
    ]);
    const wrapper = mountPanel();
    await flushPromises();

    expect(wrapper.text()).toContain('https://example.com/mcp');
  });

  it('surfaces a broken command so the user sees why it will not work', async () => {
    mcpApi.list.mockResolvedValue([
      stdioServer({
        command: 'npx',
        check: { ok: false, problem: 'no-package-runner', message: 'Philibert does not include npx.' },
      }),
    ]);
    const wrapper = mountPanel();
    await flushPromises();

    expect(wrapper.text()).toContain('Philibert does not include npx.');
  });

  it('turns a server off through the store', async () => {
    mcpApi.list.mockResolvedValue([stdioServer()]);
    mcpApi.setEnabled.mockResolvedValue([stdioServer({ enabled: false })]);
    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.findAll('button').find((b) => b.text() === 'Turn off')!.trigger('click');
    await flushPromises();

    expect(mcpApi.setEnabled).toHaveBeenCalledWith(PROJECT, 'gsc', false);
    expect(wrapper.text()).toContain('Off');
  });

  it('requires confirmation before removing', async () => {
    mcpApi.list.mockResolvedValue([stdioServer()]);
    mcpApi.remove.mockResolvedValue([]);
    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.find('button[title="Remove"]').trigger('click');
    await flushPromises();
    expect(mcpApi.remove).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('Remove “gsc” from this project?');

    await wrapper.findAll('button').find((b) => b.text() === 'Remove' && !b.attributes('title'))!
      .trigger('click');
    await flushPromises();

    expect(mcpApi.remove).toHaveBeenCalledWith(PROJECT, 'gsc');
  });
});

describe('adding a server', () => {
  async function openForm() {
    const wrapper = mountPanel();
    await flushPromises();
    await wrapper.findAll('button').find((b) => b.text().includes('Add server'))!.trigger('click');
    await flushPromises();
    return wrapper;
  }

  it('sends the typed program and arguments', async () => {
    mcpApi.save.mockResolvedValue([stdioServer()]);
    const wrapper = await openForm();

    await wrapper.find('#mcp-project-name').setValue('gsc');
    await wrapper.find('#mcp-project-command').setValue('/opt/gsc-mcp');
    await wrapper.find('#mcp-project-args').setValue('--verbose\n\n--port 80');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mcpApi.save).toHaveBeenCalledWith(PROJECT, null, {
      name: 'gsc',
      transport: 'stdio',
      command: '/opt/gsc-mcp',
      args: ['--verbose', '--port 80'],
      env: undefined,
    });
  });

  it('sends variables the user added', async () => {
    mcpApi.save.mockResolvedValue([stdioServer()]);
    const wrapper = await openForm();

    await wrapper.find('#mcp-project-name').setValue('gsc');
    await wrapper.find('#mcp-project-command').setValue('/opt/gsc-mcp');
    await wrapper.findAll('button').find((b) => b.text().includes('Add a variable'))!
      .trigger('click');
    await flushPromises();

    const pairInputs = wrapper.findAll('input[type="text"]');
    await pairInputs[pairInputs.length - 2].setValue('GOOGLE_SERVICE_ACCOUNT_FILE');
    await pairInputs[pairInputs.length - 1].setValue('/home/user/key.json');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mcpApi.save).toHaveBeenCalledWith(
      PROJECT,
      null,
      expect.objectContaining({
        env: { GOOGLE_SERVICE_ACCOUNT_FILE: '/home/user/key.json' },
      })
    );
  });

  it('switches to url fields for a remote server', async () => {
    mcpApi.save.mockResolvedValue([]);
    const wrapper = await openForm();

    await wrapper.findAll('button').find((b) => b.text().includes('A web address'))!
      .trigger('click');
    await flushPromises();

    expect(wrapper.find('#mcp-project-command').exists()).toBe(false);
    await wrapper.find('#mcp-project-name').setValue('remote');
    await wrapper.find('#mcp-project-url').setValue('https://example.com/mcp');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mcpApi.save).toHaveBeenCalledWith(PROJECT, null, {
      name: 'remote',
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: undefined,
    });
  });

  it('warns about a bad program path while typing, before any save', async () => {
    mcpApi.checkCommand.mockResolvedValue({
      ok: false,
      problem: 'no-package-runner',
      message: 'Philibert does not include npx.',
    });
    const wrapper = await openForm();

    await wrapper.find('#mcp-project-command').setValue('npx');
    await flushPromises();

    expect(mcpApi.checkCommand).toHaveBeenCalledWith('npx');
    expect(wrapper.text()).toContain('Philibert does not include npx.');
    expect(mcpApi.save).not.toHaveBeenCalled();
  });

  it('will not let a server be added with a program that cannot run', async () => {
    mcpApi.checkCommand.mockResolvedValue({
      ok: false,
      problem: 'not-found',
      message: 'No file at that path.',
    });
    const wrapper = await openForm();

    await wrapper.find('#mcp-project-name').setValue('gsc');
    await wrapper.find('#mcp-project-command').setValue('/gone/missing');
    await flushPromises();

    const add = wrapper.findAll('button').find((b) => b.text() === 'Add')!;
    expect(add.attributes('disabled')).toBeDefined();

    await wrapper.find('form').trigger('submit');
    await flushPromises();
    expect(mcpApi.save).not.toHaveBeenCalled();
  });

  it('re-enables Add once the program path is corrected', async () => {
    mcpApi.checkCommand.mockResolvedValueOnce({
      ok: false,
      problem: 'not-found',
      message: 'No file at that path.',
    });
    const wrapper = await openForm();

    await wrapper.find('#mcp-project-name').setValue('gsc');
    await wrapper.find('#mcp-project-command').setValue('/gone/missing');
    await flushPromises();
    expect(wrapper.findAll('button').find((b) => b.text() === 'Add')!.attributes('disabled'))
      .toBeDefined();

    mcpApi.checkCommand.mockResolvedValue({ ok: true });
    await wrapper.find('#mcp-project-command').setValue('/opt/gsc-mcp');
    await flushPromises();

    expect(wrapper.findAll('button').find((b) => b.text() === 'Add')!.attributes('disabled'))
      .toBeUndefined();
    expect(wrapper.text()).toContain('Found — this program can be started.');
  });

  it('does not block a remote server on a stale program check', async () => {
    mcpApi.checkCommand.mockResolvedValue({
      ok: false,
      problem: 'not-found',
      message: 'No file at that path.',
    });
    mcpApi.save.mockResolvedValue([]);
    const wrapper = await openForm();

    await wrapper.find('#mcp-project-command').setValue('/gone/missing');
    await flushPromises();

    await wrapper.findAll('button').find((b) => b.text().includes('A web address'))!
      .trigger('click');
    await wrapper.find('#mcp-project-name').setValue('remote');
    await wrapper.find('#mcp-project-url').setValue('https://example.com/mcp');
    await flushPromises();

    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mcpApi.save).toHaveBeenCalled();
  });

  it('fills the program field from the file picker', async () => {
    mcpApi.pickExecutable.mockResolvedValue('/picked/server');
    const wrapper = await openForm();

    await wrapper.findAll('button').find((b) => b.text() === 'Browse…')!.trigger('click');
    await flushPromises();

    expect((wrapper.find('#mcp-project-command').element as HTMLInputElement).value)
      .toBe('/picked/server');
  });

  it('keeps the form open with its values when saving fails', async () => {
    const failure = new Error("Error invoking remote method 'mcp:save': A server named \"gsc\" already exists in this project.");
    mcpApi.save.mockRejectedValue(failure);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const wrapper = await openForm();

    await wrapper.find('#mcp-project-name').setValue('gsc');
    await wrapper.find('#mcp-project-command').setValue('/opt/gsc-mcp');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('form').exists()).toBe(true);
    expect((wrapper.find('#mcp-project-name').element as HTMLInputElement).value).toBe('gsc');
    // The main process message is shown without Electron's IPC wrapper text.
    expect(wrapper.text()).toContain('A server named "gsc" already exists in this project.');
    expect(wrapper.text()).not.toContain('Error invoking remote method');
    expect(error).toHaveBeenCalledExactlyOnceWith('MCP project save failed', failure);
  });

  it('closes the form after a successful save', async () => {
    mcpApi.save.mockResolvedValue([stdioServer()]);
    const wrapper = await openForm();

    await wrapper.find('#mcp-project-name').setValue('gsc');
    await wrapper.find('#mcp-project-command').setValue('/opt/gsc-mcp');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('form').exists()).toBe(false);
    expect(wrapper.text()).toContain('gsc');
  });
});

describe('editing a server', () => {
  it('loads the existing values and saves under the previous name', async () => {
    mcpApi.list.mockResolvedValue([stdioServer({ env: { KEY: 'value' } })]);
    mcpApi.save.mockResolvedValue([stdioServer({ name: 'renamed' })]);
    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.find('button[title="Edit"]').trigger('click');
    await flushPromises();

    expect((wrapper.find('#mcp-project-name').element as HTMLInputElement).value).toBe('gsc');
    expect((wrapper.find('#mcp-project-command').element as HTMLInputElement).value)
      .toBe('/opt/gsc-mcp');

    await wrapper.find('#mcp-project-name').setValue('renamed');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mcpApi.save).toHaveBeenCalledWith(
      PROJECT,
      'gsc',
      expect.objectContaining({ name: 'renamed', env: { KEY: 'value' } })
    );
  });
});

describe('bundled Node helper', () => {
  it('is offered only when Philibert ships a Node binary', async () => {
    mcpApi.getRuntimeInfo.mockResolvedValue({
      platform: 'win32',
      bundledNodePath: 'C:\\Philibert\\resources\\node.exe',
    });
    const wrapper = mountPanel();
    await flushPromises();
    await wrapper.findAll('button').find((b) => b.text().includes('Add server'))!.trigger('click');
    await flushPromises();

    const helper = wrapper.findAll('button')
      .find((b) => b.text().includes('Use the Node included with Philibert'));
    expect(helper).toBeDefined();

    await helper!.trigger('click');
    await flushPromises();

    expect((wrapper.find('#mcp-project-command').element as HTMLInputElement).value)
      .toBe('C:\\Philibert\\resources\\node.exe');
  });

  it('is hidden when no Node is bundled', async () => {
    const wrapper = mountPanel();
    await flushPromises();
    await wrapper.findAll('button').find((b) => b.text().includes('Add server'))!.trigger('click');
    await flushPromises();

    expect(wrapper.text()).not.toContain('Use the Node included with Philibert');
  });
});

/**
 * The same panel for the user-wide servers: no project needed, written
 * through Claude Code's own commands, and on or off everywhere rather than
 * per project.
 */
describe('user-wide servers', () => {
  const tools = (userServers: McpServerEntry[], offEverywhere: string[] = []) => ({ statuses: [], userServers, offEverywhere });

  beforeEach(() => {
    mcpApi.globalTools.mockResolvedValue(tools([]));
  });

  async function mountUser(userServers: McpServerEntry[] = []) {
    mcpApi.globalTools.mockResolvedValue(tools(userServers));
    const wrapper = mountPanel('user');
    // What the Tools page does when it opens.
    const { useMcpStore } = await import('../../../stores/mcp');
    await useMcpStore().checkGlobalTools();
    await flushPromises();
    return wrapper;
  }

  it('needs no project, and says they are in every project', async () => {
    setProject(null);
    const wrapper = await mountUser();

    expect(wrapper.text()).not.toContain('Choose a project folder first');
    expect(wrapper.text()).toContain('Servers available in every project');
    expect(wrapper.text()).toContain('No tool servers of your own yet');
    expect(mcpApi.list).not.toHaveBeenCalled();
  });

  it('adds one as a user-wide server, with ids of its own beside the project form', async () => {
    mcpApi.saveUserServer.mockResolvedValue([stdioServer()]);
    const wrapper = await mountUser();

    await wrapper.findAll('button').find((b) => b.text().includes('Add server'))!.trigger('click');
    await wrapper.find('#mcp-user-name').setValue('gsc');
    await wrapper.find('#mcp-user-command').setValue('/opt/gsc-mcp');
    await flushPromises();
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mcpApi.saveUserServer).toHaveBeenCalledWith(null, { name: 'gsc', transport: 'stdio', command: '/opt/gsc-mcp', args: [], env: undefined });
    expect(mcpApi.save).not.toHaveBeenCalled();
    expect(wrapper.find('#mcp-project-name').exists()).toBe(false);
  });

  it('turns one off everywhere, and says so', async () => {
    mcpApi.setOffEverywhere.mockResolvedValue(tools([stdioServer({ enabled: false })], ['gsc']));
    const wrapper = await mountUser([stdioServer()]);

    await wrapper.findAll('button').find((b) => b.text() === 'Turn off everywhere')!.trigger('click');
    await flushPromises();

    expect(mcpApi.setOffEverywhere).toHaveBeenCalledWith('gsc', true);
    expect(mcpApi.setEnabled).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('Off everywhere');
    expect(wrapper.text()).toContain('Turn on');
  });

  it('asks before removing one from every project', async () => {
    mcpApi.removeUserServer.mockResolvedValue([]);
    const wrapper = await mountUser([stdioServer()]);

    await wrapper.find('button[title="Remove"]').trigger('click');
    expect(wrapper.text()).toContain('Remove “gsc” from every project?');
    await wrapper.findAll('button').find((b) => b.text() === 'Remove')!.trigger('click');
    await flushPromises();

    expect(mcpApi.removeUserServer).toHaveBeenCalledWith('gsc');
    expect(mcpApi.remove).not.toHaveBeenCalled();
  });
});
