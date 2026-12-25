/**
 * A project's own sandbox sites and folders, on its settings page: added to
 * the app's for that project's discussions only, saved as each box is left,
 * what the sandbox would not take said and not saved.
 *
 * The dialog is real, its stores too; only the preload API is faked
 * (support/settings-boundary).
 */

import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_CONFIG } from '@shared/types';

import { useSettingsStore } from '../../../stores/settings';

import { fakeElectron, mountSettings } from './support/settings-boundary';

const PROJECT = '/home/user/project';
const ELSEWHERE = '/home/user/other';

let api: ReturnType<typeof fakeElectron>;
let wrapper: ReturnType<typeof mountSettings> | null = null;

async function openProject(): Promise<ReturnType<typeof mountSettings>> {
  wrapper = mountSettings();
  await flushPromises();
  await wrapper.find('#settings-tab-project-0').trigger('click');
  await flushPromises();
  return wrapper;
}

async function type(panel: ReturnType<typeof mountSettings>, id: string, text: string): Promise<void> {
  const box = panel.get(`#${id}`);
  await box.setValue(text);
  await box.trigger('blur');
  await flushPromises();
}

const box = (panel: ReturnType<typeof mountSettings>, id: string) => (panel.get(`#${id}`).element as HTMLTextAreaElement).value;

beforeEach(() => {
  setActivePinia(createPinia());
  api = fakeElectron({ conversation: { projectFolders: vi.fn().mockResolvedValue({ active: [PROJECT], archived: [] }) } });
  useSettingsStore().config = {
    ...DEFAULT_CONFIG, advancedSettings: true,
    workingDirectory: PROJECT,
    projectSandboxes: {
      [PROJECT]: { allowedDomains: ['a.example'], allowWrite: [] },
      [ELSEWHERE]: { allowedDomains: [], allowWrite: ['/srv/other'] },
    },
  };
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("a project's own sandbox sites and folders", () => {
  it("shows this project's, not another's, and says they are for its discussions only", async () => {
    const panel = await openProject();

    expect(box(panel, 'project-sandbox-domains')).toBe('a.example');
    expect(box(panel, 'project-sandbox-write')).toBe('');
    expect(panel.get('[data-testid="project-sandbox-settings"]').text()).toContain('a discussion in another project does not get them');
  });

  it('saves a box as it is left, leaving the other projects as they were', async () => {
    const panel = await openProject();

    await type(panel, 'project-sandbox-write', '/srv/data\n\n ~/.cache ');

    expect(api.config!.set).toHaveBeenLastCalledWith({
      projectSandboxes: {
        [PROJECT]: { allowedDomains: ['a.example'], allowWrite: ['/srv/data', '~/.cache'] },
        [ELSEWHERE]: { allowedDomains: [], allowWrite: ['/srv/other'] },
      },
    });
  });

  it('says what the sandbox would not take, and does not save it', async () => {
    const panel = await openProject();

    await type(panel, 'project-sandbox-domains', 'a.example\nhttps://bad.example/x');

    expect(panel.get('[data-testid="project-sandbox-settings"]').text()).toContain('Not a host name, and not saved: https://bad.example/x');
    expect(api.config!.set).not.toHaveBeenCalled();
  });

  it('says which listed folders commands still cannot write to, and saves them all the same', async () => {
    api.sandbox!.foldersKeptReadOnly = vi.fn(async (folders: string[]) => folders.filter((f) => f.startsWith('~/.claude/projects')));
    (window as unknown as { electron: Record<string, unknown> }).electron.sandbox = api.sandbox;
    const panel = await openProject();
    const note = () => panel.find('[data-testid="folders-kept-read-only"]');
    expect(note().exists()).toBe(false);

    await type(panel, 'project-sandbox-write', '~/.cache\n~/.claude/projects/a/memory');

    expect(note().text()).toContain('~/.claude/projects/a/memory');
    expect(note().text()).not.toContain('~/.cache');
    expect(api.config!.set).toHaveBeenLastCalledWith(expect.objectContaining({
      projectSandboxes: expect.objectContaining({
        [PROJECT]: { allowedDomains: ['a.example'], allowWrite: ['~/.cache', '~/.claude/projects/a/memory'] },
      }),
    }));

    await type(panel, 'project-sandbox-write', '~/.cache');
    expect(note().exists()).toBe(false);
  });

  it('forgets the project once both its lists are emptied', async () => {
    const panel = await openProject();

    await type(panel, 'project-sandbox-domains', '');

    expect(api.config!.set).toHaveBeenLastCalledWith({
      projectSandboxes: { [ELSEWHERE]: { allowedDomains: [], allowWrite: ['/srv/other'] } },
    });
  });

  it('saves nothing for a box left unchanged', async () => {
    const panel = await openProject();

    await panel.get('#project-sandbox-domains').trigger('blur');
    await flushPromises();

    expect(api.config!.set).not.toHaveBeenCalled();
  });
});
