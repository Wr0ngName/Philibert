/**
 * A card in a channel discussion is announced as one in a regular
 * discussion is: a desktop notification, for whoever is in another window.
 *
 * Reported: channel mode put its cards on screen and announced none — a
 * permission ask, the same ask through the terminal fallback, a question —
 * so a channel discussion could wait on the user unnoticed.
 *
 * Real ChannelService, ChannelBridge and NotificationService; only Electron
 * (its Notification, and the window), the logger, the filesystem and
 * node-pty are faked.
 */

import * as http from 'node:http';

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const { shown } = vi.hoisted(() => ({ shown: [] as Array<{ title: string; body: string }> }));

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp/test'), getName: vi.fn(() => 'test') },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((v: string) => Buffer.from(v)),
    decryptString: vi.fn((b: Buffer) => b.toString()),
  },
  Notification: Object.assign(
    function Notification(this: unknown, options: { title: string; body: string }) {
      return { on: vi.fn(), close: vi.fn(), show: () => shown.push(options) };
    },
    { isSupported: () => true },
  ),
}));

vi.mock('electron-store', () => ({
  default: class {
    get() { return undefined; }
    set() {}
    delete() {}
    has() { return false; }
    clear() {}
    get store() { return {}; }
  },
}));

vi.mock('../../../utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../../utils/resourcePaths', () => ({
  ClaudeCliPaths: { findBundledCli: vi.fn(() => '/usr/bin/claude') },
  ChannelPaths: { getChannelServerScript: vi.fn(() => '/tmp/channel-server.cjs') },
}));

vi.mock('node-pty', () => ({ spawn: vi.fn() }));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    readFileSync: vi.fn(() => ''),
    readdirSync: vi.fn(() => []),
    rmSync: vi.fn(),
  };
});

import { IPC_CHANNELS } from '../../../../shared/types';
import type ConfigService from '../../ConfigService';
import { NotificationService } from '../../NotificationService';
import { ChannelService } from '../ChannelService';

const CONV = 'channel-conv';

const configService = {
  getConfig: vi.fn().mockResolvedValue({ enableNotifications: true }),
} as unknown as ConfigService;

/** The user is in another window. */
const window = { isFocused: () => false, isMinimized: () => false, restore: vi.fn(), focus: vi.fn() };

function post(port: number, token: string, path: string, payload: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: `${path}/${encodeURIComponent(CONV)}`,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve());
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('a card in a channel discussion', () => {
  let service: ChannelService;
  let send: ReturnType<typeof vi.fn>;
  let port: number;
  let token: string;

  const cards = () => send.mock.calls.filter((args: unknown[]) => args[0] === IPC_CHANNELS.CLAUDE_TOOL_USE);

  beforeEach(async () => {
    shown.length = 0;
    send = vi.fn().mockReturnValue(true);
    const notifications = new NotificationService(configService, () => window as never);
    service = new ChannelService(
      configService, send as never, notifications, async () => 'high', async () => ({ claudeCodePrompt: true, instructions: '' }),
    );
    const bridge = await service.ensureBridge();
    port = bridge.getPort();
    token = bridge.token;
  });

  afterEach(async () => {
    await service.shutdown();
  });

  it('is announced when it asks for a permission', async () => {
    await post(port, token, '/api/channel/permission/request', {
      requestId: 'req-1', toolName: 'Write', description: 'Write(/home/user/out.txt)', inputPreview: '{}',
    });
    await flush();

    expect(cards()).toHaveLength(1);
    expect(shown).toEqual([{ title: 'Action Requires Approval', body: 'Write: Write(/home/user/out.txt)' }]);
  });

  it('is announced once when the terminal brings it after the forwarding failed', async () => {
    await post(port, token, '/api/channel/permission/failed', { toolName: 'Read' });
    (service as unknown as {
      handlePermissionRequestFromPty: (c: string, r: string, t: string, d: string, p: string) => void;
    }).handlePermissionRequestFromPty(CONV, 'pty-1', 'Read', 'Read(/etc/hostname)', '{}');
    await flush();

    expect(cards()).toHaveLength(1);
    expect(shown).toEqual([{ title: 'Action Requires Approval', body: 'Read: Read(/etc/hostname)' }]);
  });

  it('is announced when Claude asks a question', async () => {
    await post(port, token, '/api/channel/question/request', {
      requestId: 'q-1',
      description: 'Which one?',
      truncated: false,
      questions: [{ question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'Postgres', description: '' }, { label: 'SQLite', description: '' }] }],
    });
    await flush();

    expect(cards()).toHaveLength(1);
    expect(shown).toEqual([{ title: 'Action Requires Approval', body: 'AskUserQuestion: Which database?' }]);
  });
});
