/**
 * A network ask's card goes once the main process says no command is left
 * waiting on it (CLAUDE_ACTION_EXPIRED) — through the real preload and the
 * real useClaudeChat, only Electron mocked (see MessageList.spinner's
 * integration test for why the bridge is not faked).
 */

import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';

type IpcHandler = (event: unknown, ...args: unknown[]) => void;
const { ipcListeners, exposed } = vi.hoisted(() => ({
  ipcListeners: new Map<string, ((event: unknown, ...args: unknown[]) => void)[]>(),
  exposed: { api: null as Record<string, unknown> | null },
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_key: string, api: Record<string, unknown>) => {
      exposed.api = api;
    },
  },
  ipcRenderer: {
    // Stands in for the main process. Returning undefined for everything is
    // not a realistic boundary — several call sites expect a list.
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      // Electron copies every argument across, and throws on what it cannot.
      structuredClone(args);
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

import { IPC_CHANNELS } from '../../../../shared/types';
import { TIMED_OUT_CARD_MS, useClaudeChat } from '../../../composables/useClaudeChat';
import { useChatStore } from '../../../stores/chat';
import { useConversationsStore } from '../../../stores/conversations';

import '../../../../preload/preload';

function emitIpc(channel: string, ...args: unknown[]) {
  for (const handler of [...(ipcListeners.get(channel) ?? [])]) handler({}, ...args);
}

const CONV = 'conv-network';

const Host = defineComponent({
  setup() {
    useClaudeChat();
    return () => h('div');
  },
});

let mounted: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  ipcListeners.clear();
  if (!exposed.api) throw new Error('preload did not expose its API');
  (globalThis as unknown as { window: Record<string, unknown> }).window.electron = exposed.api;
  useConversationsStore().currentConversationId = CONV;
  useChatStore().currentConversationId = CONV;
  mounted = mount(Host);
  if (!ipcListeners.has(IPC_CHANNELS.CLAUDE_ACTION_EXPIRED)) throw new Error('useClaudeChat did not subscribe to expired asks');
});

afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

const ask = (id: string, host: string) => ({
  id, type: 'generic-tool', toolName: 'SandboxNetworkAccess', description: `Network access: ${host}`,
  input: { host }, status: 'pending', timestamp: 0, networkHost: host,
});

describe('a network ask no command waits on any more', () => {
  it('has its card say it timed out, then taken away, and only its own', async () => {
    const chat = useChatStore();
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_USE, CONV, ask('act-pypi', 'pypi.org'));
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_USE, CONV, ask('act-github', 'github.com'));
    await nextTick();
    expect(chat.pendingActions.map((a) => a.id)).toEqual(['act-pypi', 'act-github']);

    vi.useFakeTimers();
    try {
      emitIpc(IPC_CHANNELS.CLAUDE_ACTION_EXPIRED, CONV, 'act-pypi');
      await nextTick();

      // Its card stays a moment, timed out, for the user to see what happened.
      expect(chat.pendingActions.map((a) => [a.id, a.status])).toEqual([['act-pypi', 'expired'], ['act-github', 'pending']]);
      // Its row says it was not answered — not "Done" once the turn ends, nor rejected.
      const rows = chat.messages.filter((m) => m.toolUse).map((m) => [m.toolUse!.actionId, m.toolUse!.status]);
      expect(rows).toEqual([['act-pypi', 'expired'], ['act-github', 'pending']]);

      vi.advanceTimersByTime(TIMED_OUT_CARD_MS - 1);
      expect(chat.pendingActions).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(chat.pendingActions.map((a) => a.id)).toEqual(['act-github']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a permissions change waiting to be applied to the session', () => {
  it('is held for its discussion while it waits, and let go once applied', async () => {
    const chat = useChatStore();

    emitIpc(IPC_CHANNELS.CLAUDE_PERMISSIONS_PENDING, CONV, '1 background task still running');
    expect(chat.permissionsPending).toBe('1 background task still running');

    emitIpc(IPC_CHANNELS.CLAUDE_PERMISSIONS_PENDING, CONV, null);
    expect(chat.permissionsPending).toBeNull();
  });
});
