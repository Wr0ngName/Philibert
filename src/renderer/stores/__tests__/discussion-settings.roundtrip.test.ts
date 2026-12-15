/**
 * Each discussion keeps its own model, reasoning effort and thinking mode:
 * what is picked in a discussion is what its messages are sent with, and
 * picking otherwise in a different discussion changes nothing here —
 * reported: changing the model in one discussion switched another, ongoing
 * one at its next message; effort and thinking were app-wide the same way.
 *
 * Real ChatWindow, real stores, real preload, real conversation IPC handlers
 * and the real ConversationService; only Electron and the filesystem are
 * faked.
 */

import type { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { Conversation, DiscussionSettings } from '@shared/types';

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
import { resetWindowsSandboxState, useWindowsSandbox } from '../../composables/useWindowsSandbox';
import { useConversationsStore } from '../conversations';
import { useSettingsStore } from '../settings';

import {
  emitIpc, files, mainHandlers, mountApp, onDisk, send, sessionOnDisk, settle, startRealStack, unmountApp,
} from './support/real-stack';

const DIR = '/home/user/project';
const HAIKU = 'claude-haiku-4-5-20251001';
const OPUS = 'claude-opus-4-7';

let store: ReturnType<typeof useConversationsStore>;
let settings: ReturnType<typeof useSettingsStore>;
let app: ReturnType<typeof mount>;
/** What reached the main process's send handler: [conversationId, prompt, settings]. */
let sends: [string, string, unknown][];

beforeEach(async () => {
  await startRealStack({
    ConversationService: ConversationService as unknown as new () => never,
    setupConversationIPC: setupConversationIPC as unknown as (service: never) => void,
    workingDirectory: DIR,
  });
  sends = [];
  mainHandlers.set('claude:send', (_event, conversationId, prompt, _cwd, _resume, _images, sent) => {
    sends.push([conversationId as string, prompt as string, sent]);
    return null;
  });
  mainHandlers.set('claude:session-exists', () => true);
  store = useConversationsStore();
  settings = useSettingsStore();
  settings.config.workingDirectory = DIR;
  settings.config.apiKey = 'test-key';
  await store.loadConversationList();
  await settle();
  app = mountApp(ChatWindow);
  await settle();
});

afterEach(() => {
  unmountApp();
  document.body.innerHTML = '';
});

/** A turn in the discussion on screen, answered as Claude Code does. */
async function turn(prompt: string): Promise<string> {
  const id = store.currentConversationId!;
  await send(app, prompt);
  sessionOnDisk(`session-${id}`);
  emitIpc('claude:session-id', id, `session-${id}`);
  emitIpc('claude:chunk', id, `answer to ${prompt}`);
  emitIpc('claude:done', id);
  await settle(20);
  return id;
}

const run = (
  model: string,
  effortLevel: DiscussionSettings['effortLevel'],
  thinkingMode: DiscussionSettings['thinkingMode'],
  sandboxed = true,
  editWithoutAsking = false,
  readAnywhere = false,
): DiscussionSettings => ({ model, effortLevel, thinkingMode, sandboxed, editWithoutAsking, readAnywhere });

describe("a discussion's model, effort and thinking", () => {
  it('are not changed by what is picked in another discussion', async () => {
    await store.setCurrentSettings({ model: HAIKU, effortLevel: 'low', thinkingMode: 'auto' });
    store.createNewConversation();
    const a = await turn('in a');

    store.createNewConversation();
    const b = await turn('in b');
    await store.setCurrentSettings({ model: OPUS });
    await store.setCurrentSettings({ effortLevel: 'max' });
    await store.setCurrentSettings({ thinkingMode: 'disabled' });

    await store.switchConversation(a);
    await settle(20);
    await turn('a again');

    expect(sends).toEqual([
      [a, 'in a', run(HAIKU, 'low', 'auto')],
      [b, 'in b', run(HAIKU, 'low', 'auto')],
      [a, 'a again', run(HAIKU, 'low', 'auto')],
    ]);
    expect(store.currentSettings).toEqual(run(HAIKU, 'low', 'auto'));
    // What the next new discussion starts on: the last ones picked.
    expect([settings.selectedModel, settings.effortLevel, settings.thinkingMode]).toEqual([OPUS, 'max', 'disabled']);

    await store.switchConversation(b);
    await settle(20);
    await turn('b again');
    expect(sends.at(-1)).toEqual([b, 'b again', run(OPUS, 'max', 'disabled')]);
  });

  it('are saved with the discussion, and kept after a restart', async () => {
    await store.setCurrentSettings({ model: OPUS });
    store.createNewConversation();
    const id = await turn('hello');
    await store.setCurrentSettings({ model: HAIKU, effortLevel: 'medium', thinkingMode: 'disabled' });
    await settle(20);

    expect(onDisk(id)).toMatchObject(run(HAIKU, 'medium', 'disabled'));
    store.createNewConversation();
    await store.setCurrentSettings({ model: OPUS, effortLevel: 'high', thinkingMode: 'auto' });
    await settle();

    // A restart: fresh stores, nothing held — read from disk.
    unmountApp();
    setActivePinia(createPinia());
    const fresh = useConversationsStore();
    useSettingsStore().config.workingDirectory = DIR;
    await fresh.loadConversationList();
    await fresh.loadConversation(id);
    await settle(20);

    expect(fresh.currentSettings).toEqual(run(HAIKU, 'medium', 'disabled'));
    expect(fresh.settingsOf(id)).toEqual(run(HAIKU, 'medium', 'disabled'));
  });

  it('are given to one saved before discussions had their own, once, when it is opened', async () => {
    const at = Date.now() - 1000;
    const legacy: Conversation = {
      id: 'legacy', title: 'Old', workingDirectory: DIR, createdAt: at, updatedAt: at, sdkSessionId: 'session-legacy',
      messages: [
        { id: 'q', role: 'user', content: 'q', timestamp: at },
        { id: 'a', role: 'assistant', content: 'a', timestamp: at },
      ],
    };
    files.set('/conversations/legacy.json', JSON.stringify(legacy));
    sessionOnDisk('session-legacy');
    await settings.setSelectedModel(HAIKU);
    await settings.setEffortLevel('low');
    await settings.setThinkingMode('disabled');
    await store.loadConversation('legacy');
    await settle();

    // Picked elsewhere afterwards: the old one keeps what it was given.
    store.createNewConversation();
    await store.setCurrentSettings({ model: OPUS, effortLevel: 'max', thinkingMode: 'auto' });
    await store.switchConversation('legacy');
    await settle(20);

    expect(store.currentSettings).toEqual(run(HAIKU, 'low', 'disabled'));
    await turn('still there?');
    expect(sends.at(-1)).toEqual(['legacy', 'still there?', run(HAIKU, 'low', 'disabled')]);
    expect(onDisk('legacy')).toMatchObject(run(HAIKU, 'low', 'disabled'));
  });
});

describe("a discussion's edit mode", () => {
  let switched: [string, boolean][];

  beforeEach(() => {
    switched = [];
    mainHandlers.set('claude:set-edit-without-asking', (_event, conversationId, on) => {
      switched.push([conversationId as string, on as boolean]);
    });
  });

  it('starts a new discussion on the default set in Settings, and is sent with each message', async () => {
    await settings.setSandbox({ enabledByDefault: true, editWithoutAskingByDefault: true, readAnywhereByDefault: false, allowedDomains: [], allowWrite: [] });
    store.createNewConversation();
    const id = await turn('hello');

    expect(sends).toEqual([[id, 'hello', expect.objectContaining({ editWithoutAsking: true })]]);
  });

  it('reaches the running session at once when switched, is saved with the discussion, and leaves the default as it is', async () => {
    store.createNewConversation();
    const id = await turn('hello');

    await store.setCurrentSettings({ editWithoutAsking: true });
    await settle(20);

    expect(switched).toEqual([[id, true]]);
    expect(onDisk(id)).toMatchObject({ editWithoutAsking: true });
    expect(settings.sandbox.editWithoutAskingByDefault).toBe(false);
  });

  it("follows the mode Claude Code reports, so the switch shows what is in force — but not a mode it has no position for", async () => {
    store.createNewConversation();
    const id = await turn('hello');

    emitIpc('claude:permission-mode', id, 'acceptEdits');
    await settle(20);
    expect(store.settingsOf(id).editWithoutAsking).toBe(true);
    expect(onDisk(id)).toMatchObject({ editWithoutAsking: true });

    emitIpc('claude:permission-mode', id, 'plan');
    await settle(20);
    expect(store.settingsOf(id).editWithoutAsking).toBe(true);
    expect(store.reportedModes.get(id)).toBe('plan');
    // Followed, never pushed back: the report is what is in force already.
    expect(switched).toEqual([]);
  });
});

describe("a discussion's reading anywhere", () => {
  let switched: [string, boolean][];

  beforeEach(() => {
    switched = [];
    mainHandlers.set('claude:set-read-anywhere', (_event, conversationId, on) => {
      switched.push([conversationId as string, on as boolean]);
    });
  });

  it('starts a new discussion on the default set in Settings — off unless set — and is sent with each message', async () => {
    store.createNewConversation();
    const off = await turn('hello');
    await settings.setSandbox({ enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: true, allowedDomains: [], allowWrite: [] });
    store.createNewConversation();
    const on = await turn('again');

    expect(sends).toEqual([
      [off, 'hello', expect.objectContaining({ readAnywhere: false })],
      [on, 'again', expect.objectContaining({ readAnywhere: true })],
    ]);
  });

  it('reaches the running session at once when switched, is saved with the discussion, and leaves the default as it is', async () => {
    store.createNewConversation();
    const id = await turn('hello');

    await store.setCurrentSettings({ readAnywhere: true });
    await settle(20);

    expect(switched).toEqual([[id, true]]);
    expect(onDisk(id)).toMatchObject({ readAnywhere: true });
    expect(settings.sandbox.readAnywhereByDefault).toBe(false);
  });
});

describe("a discussion's sandbox", () => {
  it('is its own: taking one out of it leaves the others, and the default for new ones, in it', async () => {
    await store.setCurrentSettings({ model: HAIKU, effortLevel: 'low', thinkingMode: 'auto' });
    store.createNewConversation();
    const a = await turn('in a');
    await store.setCurrentSettings({ sandboxed: false });

    store.createNewConversation();
    const b = await turn('in b');

    await store.switchConversation(a);
    await settle(20);
    await turn('a again');

    expect(sends).toEqual([
      [a, 'in a', run(HAIKU, 'low', 'auto')],
      [b, 'in b', run(HAIKU, 'low', 'auto')],
      [a, 'a again', run(HAIKU, 'low', 'auto', false)],
    ]);
    expect(settings.sandbox.enabledByDefault).toBe(true);
  });

  it('is saved with the discussion, and kept after a restart', async () => {
    store.createNewConversation();
    const id = await turn('hello');
    await store.setCurrentSettings({ sandboxed: false });
    await settle(20);

    expect(onDisk(id)).toMatchObject({ sandboxed: false });

    unmountApp();
    setActivePinia(createPinia());
    const fresh = useConversationsStore();
    useSettingsStore().config.workingDirectory = DIR;
    await fresh.loadConversationList();
    await fresh.loadConversation(id);
    await settle(20);

    expect(fresh.settingsOf(id).sandboxed).toBe(false);
  });

  it('starts a new discussion on the default, as it is set in Settings', async () => {
    await settings.setSandbox({ enabledByDefault: false, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: [], allowWrite: [] });
    store.createNewConversation();
    const id = await turn('hello');

    expect(sends).toEqual([[id, 'hello', expect.objectContaining({ sandboxed: false })]]);
  });

  describe('on Windows', () => {
    /** On Windows, Claude Code's `sandbox status` answering through the real IPC as given. */
    async function onWindows(available: boolean, installed = false): Promise<void> {
      Object.assign(window.electron, { platform: 'win32' });
      mainHandlers.set('sandbox:windows-status', () => ({ available, installed, policyLocked: false, reasons: [] }));
      await useWindowsSandbox().refresh();
    }

    afterEach(() => {
      Object.assign(window.electron, { platform: process.platform });
      resetWindowsSandboxState();
    });

    it('starts a new discussion unsandboxed where Claude Code does not offer its sandbox, the default left as set', async () => {
      await onWindows(false);
      store.createNewConversation();
      const id = await turn('hello');

      expect(sends).toEqual([[id, 'hello', expect.objectContaining({ sandboxed: false })]]);
      expect(settings.sandbox.enabledByDefault).toBe(true);
    });

    it('runs a discussion saved sandboxed unsandboxed where Claude Code does not offer its sandbox, its choice kept', async () => {
      store.createNewConversation();
      const id = await turn('hello');
      await onWindows(false);

      await turn('again');

      expect(sends.at(-1)).toEqual([id, 'again', expect.objectContaining({ sandboxed: false })]);
      expect(store.settingsOf(id).sandboxed).toBe(true);
    });

    it('waits, on Windows, to know whether the sandbox can be used before a message goes', async () => {
      Object.assign(window.electron, { platform: 'win32' });
      mainHandlers.set('sandbox:windows-status', () => ({ available: false, installed: false, policyLocked: false, reasons: [] }));
      store.createNewConversation();
      const id = await turn('hello');

      expect(sends).toEqual([[id, 'hello', expect.objectContaining({ sandboxed: false })]]);
    });

    it('starts it unsandboxed where the sandbox is offered but not set up, and sandboxed once it is', async () => {
      await onWindows(true, false);
      store.createNewConversation();
      const id = await turn('hello');
      expect(sends.at(-1)).toEqual([id, 'hello', expect.objectContaining({ sandboxed: false })]);

      await onWindows(true, true);
      await turn('again');
      expect(sends.at(-1)).toEqual([id, 'again', expect.objectContaining({ sandboxed: true })]);
    });
  });
});
