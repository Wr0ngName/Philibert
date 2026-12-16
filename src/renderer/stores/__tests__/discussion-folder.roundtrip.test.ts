/**
 * A discussion keeps the folder it runs in, whatever is open on screen when
 * it saves.
 *
 * Reported: a discussion that had always run in its own project restarted in
 * another one, with nobody having changed its folder. Its background turns
 * had ended while a discussion of that other project was open from the
 * Archived tab; reading that tab took the discussion out of the list held in
 * memory, and its save then wrote the folder on screen into it.
 *
 * Real ChatWindow, real stores, real preload, real conversation IPC handlers
 * and the real ConversationService; only Electron and the filesystem are
 * faked.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { Conversation } from '@shared/types';

vi.mock('node:fs', async () => (await import('./support/real-stack')).fakeFsModule());
vi.mock('electron', async () => (await import('./support/real-stack')).fakeElectronModule());
vi.mock('../../../main/utils/paths', () => ({
  getConversationsPath: () => '/conversations',
  isPathWithin: (target: string, root: string) => target.startsWith(root),
}));
vi.mock('../../../main/utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  setLogLevel: vi.fn(),
}));
vi.mock('../../utils/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { setupConversationIPC } from '../../../main/ipc/conversations';
import { ConversationService } from '../../../main/services/ConversationService';
import '../../../preload/preload';
import ChatWindow from '../../components/chat/ChatWindow.vue';
import { useConversationsStore } from '../conversations';
import { useSettingsStore } from '../settings';

import {
  diskContents, emitIpc, files, mainHandlers, mountApp, onDisk, sessionOnDisk, settle, startRealStack, unmountApp,
} from './support/real-stack';

const OWN = '/home/user/tofu';
const OTHER = '/home/user/cluster';
const THIRD = '/home/user/unity';

let store: ReturnType<typeof useConversationsStore>;
let settings: ReturnType<typeof useSettingsStore>;

function seed(id: string, workingDirectory: string, overrides: Partial<Conversation> = {}): void {
  const at = Date.now() - 1000;
  const conversation: Conversation = {
    id,
    title: `Discussion ${id}`,
    workingDirectory,
    createdAt: at,
    updatedAt: at,
    messages: [{ id: `${id}-m`, role: 'user', content: 'the question', timestamp: at }],
    sdkSessionId: `session-${id}`,
    ...overrides,
  };
  files.set(`/conversations/${id}.json`, JSON.stringify(conversation));
  sessionOnDisk(`session-${id}`);
}

/** A turn Claude Code starts on its own, as when a background command ends. */
async function unpromptedTurn(id: string, text: string): Promise<void> {
  emitIpc('claude:turn-started', id);
  emitIpc('claude:chunk', id, text);
  emitIpc('claude:done', id);
  await settle(20);
}

beforeEach(async () => {
  await startRealStack({
    ConversationService: ConversationService as unknown as new () => never,
    setupConversationIPC: setupConversationIPC as unknown as (service: never) => void,
    workingDirectory: OWN,
  });
  mainHandlers.set('claude:session-exists', () => true);
  seed('tofu', OWN);
  seed('unity', THIRD);
  seed('cluster', OTHER, { archivedAt: Date.now() });
  store = useConversationsStore();
  settings = useSettingsStore();
  settings.config.workingDirectory = OWN;
  settings.config.apiKey = 'test-key';
  await store.loadConversationList();
  await settle();
  // The real chat, whose listeners take the turns in and save them.
  mountApp(ChatWindow);
  await settle();
});

afterEach(() => {
  unmountApp();
  document.body.innerHTML = '';
});

describe("a discussion's folder", () => {
  it('is kept by a turn that ends while another project is open from the Archived tab', async () => {
    await store.switchConversation('tofu');
    await settle(20);
    await store.switchConversation('unity');
    await settle(20);
    await store.showListView('archived');
    await store.switchConversation('cluster');
    await settle(20);
    expect(settings.workingDirectory).toBe(OTHER);

    await unpromptedTurn('tofu', 'the background command ended');

    expect(diskContents('tofu')).toContain('the background command ended');
    expect(onDisk('tofu')?.workingDirectory).toBe(OWN);
  });
});
