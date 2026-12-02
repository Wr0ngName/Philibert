/**
 * Each discussion keeps what is being written in it, as in other chat apps.
 *
 * Reported: text typed in one discussion stayed in the input after opening
 * another, and was gone from the first. The input now shows the open
 * discussion's own draft (stores/drafts): kept on leaving it, shown again on
 * coming back, never seen from another — its images too, which are stored
 * under the discussion they were attached in.
 *
 * The real ChatWindow, stores and preload; only Electron is mocked, as in
 * InputBox.queue.integration.test.ts.
 */

import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { nextTick } from 'vue';

type IpcHandler = (event: unknown, ...args: unknown[]) => void;
const { ipcListeners, exposed, invoked } = vi.hoisted(() => ({
  ipcListeners: new Map<string, ((event: unknown, ...args: unknown[]) => void)[]>(),
  exposed: { api: null as Record<string, unknown> | null },
  /** Every invoke the renderer made, so sends can be asserted on. */
  invoked: [] as { channel: string; args: unknown[] }[],
}));

// git:status is answered by the real GitService (support/main-git), whose
// logger is the main process's: it writes through Electron, which is not here.
vi.mock('../../../../main/utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  setLogLevel: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_key: string, api: Record<string, unknown>) => {
      exposed.api = api;
    },
  },
  ipcRenderer: {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      // Copied as Electron copies them, which throws on what it cannot copy.
      invoked.push({ channel, args: structuredClone(args) });
      if (channel === 'git:status') {
        return (await import('../../../stores/__tests__/support/main-git')).gitStatus(args[0] as string);
      }
      if (typeof channel === 'string' && /availability/i.test(channel)) {
        // The input asks whether dictation is available during setup and
        // reads `.available` off the answer, so undefined throws.
        return { available: false };
      }
      if (typeof channel === 'string' && /commands|models|list|queries|permissions/i.test(channel)) {
        return [];
      }
      return undefined;
    }),
    send: vi.fn(),
    on: (channel: string, handler: IpcHandler) => {
      const list = ipcListeners.get(channel) ?? [];
      list.push(handler);
      ipcListeners.set(channel, list);
    },
    removeListener: (channel: string, handler: IpcHandler) => {
      const list = ipcListeners.get(channel) ?? [];
      const i = list.indexOf(handler);
      if (i >= 0) list.splice(i, 1);
    },
  },
}));

import { IPC_CHANNELS, type MessageImage } from '../../../../shared/types';
import { useChatStore } from '../../../stores/chat';
import { useConversationsStore } from '../../../stores/conversations';
import { useDraftsStore } from '../../../stores/drafts';
import { useFilesStore } from '../../../stores/files';
import { useSettingsStore } from '../../../stores/settings';
import ChatWindow from '../ChatWindow.vue';

// Importing the real preload runs exposeInMainWorld and populates `exposed`.
import '../../../../preload/preload';

const A = 'conv-drafts-a';
const B = 'conv-drafts-b';

function installBridge() {
  ipcListeners.clear();
  invoked.length = 0;
  if (!exposed.api) throw new Error('preload did not expose its API');
  (globalThis as unknown as { window: Record<string, unknown> }).window.electron = exposed.api;
}

/** Prompts actually sent to Claude, in order. */
function sentPrompts(): string[] {
  return invoked
    .filter((call) => call.channel === IPC_CHANNELS.CLAUDE_SEND)
    .map((call) => String(call.args[1]));
}

let mounted: ReturnType<typeof mount> | null = null;

/**
 * Mount the real ChatWindow, with nothing internal stubbed.
 *
 * The whole seam is the point: the input decides whether Enter sends or
 * queues, ChatWindow binds that to the composable, the store holds the queue,
 * and an IPC event releases it. A purpose-built host that rendered the input
 * without binding its events passed every "nothing was sent" assertion for the
 * wrong reason — which is what the first version of this file did.
 *
 * Only Electron is mocked. Nothing of ours is.
 */
function mountHost() {
  const wrapper = mount(ChatWindow);
  // A silent mount failure looks like a passing test here: no listeners, no
  // sends, and every "nothing was sent" assertion holds for the wrong reason.
  if (!ipcListeners.has(IPC_CHANNELS.CLAUDE_DONE)) {
    throw new Error('useClaudeChat did not subscribe — mount failed silently');
  }
  mounted = wrapper;
  return wrapper;
}

async function settle() {
  for (let i = 0; i < 6; i += 1) await nextTick();
}

/**
 * Type a prompt and press Ctrl+Enter, as the user does to queue: it sends
 * when no turn is running and queues during one. (Enter during a turn sends
 * into it instead — see InputBox.send-during-turn.integration.test.ts.)
 */
async function submit(wrapper: ReturnType<typeof mount>, text: string) {
  const textarea = wrapper.find('textarea');
  await textarea.setValue(text);
  await textarea.trigger('keydown', { key: 'Enter', ctrlKey: true });
  await settle();
}


describe('a draft per discussion', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    installBridge();
    open(A);
    const settings = useSettingsStore();
    settings.config.apiKey = 'test-key';
    settings.config.workingDirectory = '/tmp/project';
    if (!useFilesStore().hasWorkingDirectory) {
      throw new Error('test setup did not establish a working directory');
    }
  });

  afterEach(() => {
    mounted?.unmount();
    mounted = null;
  });

  /** Open a discussion, as selecting it in the list does. */
  function open(id: string) {
    useChatStore().currentConversationId = id;
    useConversationsStore().currentConversationId = id;
  }

  async function switchTo(id: string) {
    open(id);
    await settle();
  }

  const input = (wrapper: ReturnType<typeof mount>) => (wrapper.find('textarea').element as HTMLTextAreaElement).value;

  it('keeps what was typed in each discussion, and shows only the open one\'s', async () => {
    const wrapper = mountHost();
    await wrapper.find('textarea').setValue('half a thought for A');

    await switchTo(B);
    expect(input(wrapper)).toBe('');
    await wrapper.find('textarea').setValue('something for B');

    await switchTo(A);
    expect(input(wrapper)).toBe('half a thought for A');
    await switchTo(B);
    expect(input(wrapper)).toBe('something for B');
  });

  it('sends only the open discussion\'s draft, and leaves the other\'s', async () => {
    const wrapper = mountHost();
    await wrapper.find('textarea').setValue('for A, later');
    await switchTo(B);

    await submit(wrapper, 'for B, now');

    expect(sentPrompts()).toEqual(['for B, now']);
    expect(input(wrapper)).toBe('');
    await switchTo(A);
    expect(input(wrapper)).toBe('for A, later');
  });

  it("keeps an image attached in one discussion out of another's prompt", async () => {
    const wrapper = mountHost();
    useDraftsStore().setImages(A, [{ id: 'img-of-a', mediaType: 'image/png', label: 'shot-of-a.png' } as MessageImage]);
    await settle();
    expect(wrapper.html()).toContain('shot-of-a.png');

    await switchTo(B);
    expect(wrapper.html()).not.toContain('shot-of-a.png');
    await submit(wrapper, 'for B');

    const send = invoked.find((call) => call.channel === IPC_CHANNELS.CLAUDE_SEND)!;
    expect(JSON.stringify(send.args)).not.toContain('img-of-a');
    await switchTo(A);
    expect(wrapper.html()).toContain('shot-of-a.png');
  });
});
