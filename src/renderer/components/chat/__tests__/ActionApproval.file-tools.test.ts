/**
 * A file write's card: its options are the discussion's own — editing
 * without asking, which switches the setting in the open (the switch in the
 * permissions menu) and allows this write once — and, for a file outside
 * the folders Claude may change, adding its folder: for this discussion, or
 * to the project's list, where it can be seen and taken out.
 */

import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PendingAction, PermissionScopeOption } from '@shared/types';

import { useConversationsStore } from '../../../stores/conversations';
import { useSettingsStore } from '../../../stores/settings';
import ActionApproval from '../ActionApproval.vue';

vi.mock('../../../utils/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const PROJECT = '/home/user/project';
const EDIT = 'Edit without asking in the folders Claude may change, from now on in this discussion';
const FOLDER_HERE = 'Add /tmp to the folders Claude may change in this discussion';
const FOLDER_PROJECT = 'Add /tmp to the folders Claude may change in every discussion of this project';

const OPTIONS: PermissionScopeOption[] = [
  { scope: 'session', variant: 'edit-mode', label: EDIT },
  { scope: 'session', variant: 'folder', folders: ['/tmp'], label: FOLDER_HERE },
  { scope: 'project', variant: 'folder', folders: ['/tmp'], label: FOLDER_PROJECT },
];

const WRITE: PendingAction = {
  id: 'act-1',
  type: 'file-create',
  toolName: 'Write',
  description: 'Write file: /tmp/toto.test',
  input: { file_path: '/tmp/toto.test', content: 'x' },
  status: 'pending',
  timestamp: 0,
  details: { filePath: '/tmp/toto.test', originalContent: '', newContent: 'x', diff: '' },
  permissionInfo: { scopeOptions: OPTIONS },
} as unknown as PendingAction;

let api: { setEditWithoutAsking: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
let wrapper: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  api = { setEditWithoutAsking: vi.fn().mockResolvedValue(undefined), set: vi.fn().mockResolvedValue(undefined) };
  (window as unknown as { electron: unknown }).electron = {
    platform: 'linux',
    claude: { setEditWithoutAsking: api.setEditWithoutAsking },
    config: { set: api.set },
  };
  const settings = useSettingsStore();
  settings.config.workingDirectory = PROJECT;
  settings.config.projectSandboxes = { [PROJECT]: { allowedDomains: ['a.example'], allowWrite: ['/srv/data'] } };
  useConversationsStore().currentConversationId = 'conv-1';
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = '';
});

async function openOptions(): Promise<ReturnType<typeof mount>> {
  wrapper = mount(ActionApproval, { props: { action: WRITE }, attachTo: document.body, global: { stubs: { Icon: true } } });
  await wrapper.get('[data-testid="action-more"]').trigger('click');
  return wrapper;
}

/** The menu's items: over the window, out of the card (teleported to the page's body). */
const options = () => new DOMWrapper(document.body).findAll('[role="menuitem"]');
const pick = async (label: string) => {
  await options().find((o) => o.text() === label)!.trigger('click');
  await flushPromises();
};

describe("a file write's card", () => {
  it('switches the discussion to editing without asking, in the open, then allows this write once', async () => {
    const card = await openOptions();

    await pick(EDIT);

    expect(useConversationsStore().settingsOf('conv-1').editWithoutAsking).toBe(true);
    expect(api.setEditWithoutAsking).toHaveBeenCalledWith('conv-1', true);
    expect(card.emitted('approve')).toEqual([['act-1', false]]);
  });

  it('does not offer editing without asking where the discussion does already', async () => {
    await useConversationsStore().setCurrentSettings({ editWithoutAsking: true });
    await openOptions();

    expect(options().map((o) => o.text())).toEqual([FOLDER_HERE, FOLDER_PROJECT]);
  });

  it("adds the folder for this discussion as the option it is", async () => {
    const card = await openOptions();

    await pick(FOLDER_HERE);

    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', 'folder']]);
    expect(api.set).not.toHaveBeenCalled();
  });

  it("puts the folder in the project's list, keeping what it holds, and gives it to this discussion now", async () => {
    const card = await openOptions();

    await pick(FOLDER_PROJECT);

    expect(api.set).toHaveBeenCalledWith({
      projectSandboxes: { [PROJECT]: { allowedDomains: ['a.example'], allowWrite: ['/srv/data', '/tmp'] } },
    });
    expect(card.emitted('approve')).toEqual([['act-1', true, 'session', 'folder']]);
  });
});
