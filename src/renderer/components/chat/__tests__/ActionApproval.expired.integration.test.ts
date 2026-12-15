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
import { useSettingsStore } from '../../../stores/settings';
import ToolUseMessage from '../ToolUseMessage.vue';

import '../../../../preload/preload';

function emitIpc(channel: string, ...args: unknown[]) {
  for (const handler of [...(ipcListeners.get(channel) ?? [])]) handler({}, ...args);
}

const CONV = 'conv-network';

let chatApi: ReturnType<typeof useClaudeChat> | null = null;

const Host = defineComponent({
  setup() {
    chatApi = useClaudeChat();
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

describe('asks withdrawn with their turn (Stop) or session', () => {
  it('has their cards go at once, and their calls read Not allowed, never Done', async () => {
    // The turn's end saves the discussion, into its folder.
    useSettingsStore().config.workingDirectory = '/tmp/project';
    const chat = useChatStore();
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_CAPTURE, CONV, { toolUseBlockId: 'toolu_stopped', toolName: 'Bash', description: 'Run touch x', input: { command: 'touch x' } });
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_USE, CONV, {
      id: 'act-stopped', toolUseBlockId: 'toolu_stopped', type: 'bash-command', toolName: 'Bash', description: 'Run command: touch x',
      input: { command: 'touch x' }, status: 'pending', timestamp: 0, details: { command: 'touch x', workingDirectory: '' },
    });
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_USE, CONV, ask('act-other', 'pypi.org'));
    await nextTick();

    emitIpc(IPC_CHANNELS.CLAUDE_ASKS_WITHDRAWN, CONV, ['act-stopped']);
    // The stop's own result, then the turn's end, as they follow.
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_RESULT, CONV, { toolUseBlockId: 'toolu_stopped', outputFile: '/out/stopped' });
    emitIpc(IPC_CHANNELS.CLAUDE_DONE, CONV);
    await nextTick();

    expect(chat.pendingActions.map((a) => a.id)).toEqual(['act-other']);
    const row = chat.messages.find((m) => m.toolUse?.toolUseBlockId === 'toolu_stopped')!;
    const shown = mount(ToolUseMessage, { props: { toolUse: row.toolUse!, timestamp: row.timestamp } }).text();
    expect(shown).toContain('Not allowed');
    expect(shown).not.toContain('Done');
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

describe('a call denied after an earlier call of the same tool ran unasked', () => {
  const capture = (id: string, command: string) => ({
    toolUseBlockId: id, toolName: 'Bash', description: `Run ${command}`, input: { command },
  });
  const bashAsk = (id: string, toolUseBlockId: string, command: string) => ({
    id, toolUseBlockId, type: 'bash-command', toolName: 'Bash', description: `Run command: ${command}`,
    input: { command }, status: 'pending', timestamp: 0, details: { command, workingDirectory: '' },
  });
  /** What the call's row says, as the discussion draws it. */
  const shownStatus = (toolUseBlockId: string): string => {
    const row = useChatStore().messages.find((m) => m.toolUse?.toolUseBlockId === toolUseBlockId);
    if (!row?.toolUse) throw new Error(`no row for ${toolUseBlockId}`);
    return mount(ToolUseMessage, { props: { toolUse: row.toolUse, timestamp: row.timestamp } }).text();
  };

  it('has the denied call read Rejected once its result is in, and leaves the earlier one Done', async () => {
    // The sequence the app was seen to get wrong: `echo hi` ran without an
    // ask, then `touch` was asked about and denied. The ask went to the
    // echo row — the oldest Bash row with no ask of its own — so Deny
    // marked echo "Rejected", and touch's result then showed it "Done".
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_CAPTURE, CONV, capture('toolu_echo', 'echo hi'));
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_RESULT, CONV, { toolUseBlockId: 'toolu_echo', outputFile: '/out/echo' });
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_CAPTURE, CONV, capture('toolu_touch', 'touch denied-file'));
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_USE, CONV, bashAsk('act-touch', 'toolu_touch', 'touch denied-file'));
    await nextTick();

    await chatApi!.rejectAction('act-touch');
    // Claude Code answers a denied call with a result, as for any other.
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_RESULT, CONV, { toolUseBlockId: 'toolu_touch', outputFile: '/out/touch' });
    await nextTick();

    expect(shownStatus('toolu_touch')).toContain('Rejected');
    expect(shownStatus('toolu_touch')).not.toContain('Done');
    expect(shownStatus('toolu_echo')).toContain('Done');
    expect(useChatStore().messages.filter((m) => m.toolUse)).toHaveLength(2);
  });

  it("sends the user's reason to the main process, and keeps it on the call's row", async () => {
    const { ipcRenderer } = await import('electron');
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_CAPTURE, CONV, capture('toolu_touch', 'touch denied-file'));
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_USE, CONV, bashAsk('act-touch', 'toolu_touch', 'touch denied-file'));
    await nextTick();

    await chatApi!.rejectAction('act-touch', '  use the staging folder ');

    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_REJECT, CONV, 'act-touch', 'use the staging folder');
    const row = useChatStore().messages.find((m) => m.toolUse?.toolUseBlockId === 'toolu_touch');
    expect(row?.toolUse).toMatchObject({ status: 'rejected', denyReason: 'use the staging folder' });
  });

  it('gives an ask that arrives before its call is captured one row, not two', async () => {
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_USE, CONV, bashAsk('act-early', 'toolu_early', 'touch x'));
    emitIpc(IPC_CHANNELS.CLAUDE_TOOL_CAPTURE, CONV, capture('toolu_early', 'touch x'));
    await nextTick();

    const rows = useChatStore().messages.filter((m) => m.toolUse);
    expect(rows.map((m) => [m.toolUse!.actionId, m.toolUse!.toolUseBlockId, m.toolUse!.status]))
      .toEqual([['act-early', 'toolu_early', 'pending']]);
  });
});
