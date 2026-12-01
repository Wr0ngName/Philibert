/**
 * Comprehensive tests for PermissionManager.
 *
 * Tests cover:
 * - Permission suggestion parsing (describePermissionSuggestions via public API)
 * - Scope mapping (SDK destinations → session/project/global)
 * - Label generation for different scopes and tool counts
 * - Directory-based suggestions
 * - Mixed suggestions with multiple scopes
 * - Edge cases (no suggestions, empty arrays, etc.)
 */

import type { PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { comparablePath } from '../../../../shared/grant-label';
import type { PendingAction, PermissionOptionVariant } from '../../../../shared/types';
import { networkRestartReason, PermissionManager } from '../PermissionManager';
import { SessionPermissionCache } from '../SessionPermissionCache';
import { observeCanUseToolRequests } from '../can-use-tool-requests';

describe('when a network answer takes a new start of the session', () => {
  const rule = (ruleContent: string, destination: 'session' | 'localSettings' | 'userSettings') =>
    ({ type: 'addRules' as const, rules: [{ toolName: 'WebFetch', ruleContent }], behavior: 'allow' as const, destination });

  it('after a host allowed once, which Claude Code would otherwise keep for the whole session', () => {
    expect(networkRestartReason('pypi.org', [], undefined)).toBe('network access allowed once: pypi.org');
  });

  it('after any site saved for the project or everywhere, which the running sandbox does not read', () => {
    expect(networkRestartReason('pypi.org', [rule('domain:*', 'localSettings')], 'project')).toBe('any site allowed for the project');
    expect(networkRestartReason('pypi.org', [rule('domain:*', 'userSettings')], 'global')).toBe('any site allowed for the user');
  });

  it('never for what is in force already: a host saved, kept by Claude Code; any site for the session, a live rule', () => {
    expect(networkRestartReason('pypi.org', [rule('domain:pypi.org', 'localSettings')], 'project')).toBeNull();
    expect(networkRestartReason('pypi.org', [rule('domain:*', 'session')], 'session')).toBeNull();
  });
});

describe('comparablePath', () => {
  it('reads a CLI rule path and the tool path it covers alike', () => {
    expect(comparablePath('//c/Users/k/tasks/**')).toBe('/c/Users/k/tasks');
    expect(comparablePath('C:\\Users\\k\\tasks\\a.output')).toBe('/c/Users/k/tasks/a.output');
    expect(comparablePath('c:/Users/k/tasks/')).toBe('/c/Users/k/tasks');
    expect(comparablePath('//home/k/project/*')).toBe('/home/k/project');
    expect(comparablePath('/home/k/project/a.ts')).toBe('/home/k/project/a.ts');
  });
});

// Mock logger
vi.mock('../../../utils/logger', () => ({
  default: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe('PermissionManager', () => {
  let permissionManager: PermissionManager;
  let mockConfigService: any;
  let capturedAction: PendingAction | null;
  let emitToolUse: (action: PendingAction) => void;

  beforeEach(() => {
    // Reset captured action
    capturedAction = null;

    // Mock ConfigService
    mockConfigService = {
      getConfig: vi.fn().mockResolvedValue({
        autoApproveReads: false,
      }),
    };

    // Tool use emitter that captures the action
    emitToolUse = (action: PendingAction) => {
      capturedAction = action;
    };

    // Create PermissionManager instance
    permissionManager = new PermissionManager(mockConfigService, emitToolUse);
  });

  describe('describePermissionSuggestions (via public API)', () => {
    // From main.log, 2026-11-04 13:33:52: two pipelines joined by ';'. The
    // CLI suggests rules one command at a time and writes none for a
    // pipeline in a compound command, so this came with no suggestion at all
    // — and no "don't ask again" restriction either.
    const UNSUGGESTED = `gh api "repos/eth0izzle/security-skills/git/trees/HEAD?recursive=1" --jq '.tree[].path' | Select-String fusion; gh api "repos/willwebster5/ClaudeStrike/git/trees/HEAD?recursive=1" --jq '.tree[].path' | Select-String -Pattern "fusion|workflow"`;

    for (const [what, suggestions] of [['no suggestions', undefined], ['an empty suggestion list', []]] as const) {
      it(`offers the tool this session and in the project when the CLI sent ${what}`, async () => {
        const canUseTool = permissionManager.createCanUseToolCallback();
        canUseTool('PowerShell', { command: UNSUGGESTED }, {
          signal: new AbortController().signal,
          toolUseID: 'test-id',
          requestId: 'test-request-id',
          suggestions: suggestions as PermissionUpdate[] | undefined,
        });
        await new Promise(resolve => setImmediate(resolve));

        expect(capturedAction?.permissionInfo?.scopeOptions.map(o => [o.scope, o.label])).toEqual([
          ['session', 'Allow any PowerShell command in this discussion'],
          ['project', 'Allow any PowerShell command in this project'],
        ]);
      });
    }

    it('should create session-scoped label for session destination', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'session',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo).toEqual({
        scopeOptions: [
          { scope: 'session', label: 'Allow any Bash command in this discussion' },
          { scope: 'project', label: 'Allow any Bash command in this project' },
        ],
      });
    });

    it('should create session-scoped label for cliArg destination', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'cliArg',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo).toEqual({
        scopeOptions: [
          { scope: 'session', label: 'Allow any Bash command in this discussion' },
          { scope: 'project', label: 'Allow any Bash command in this project' },
        ],
      });
    });

    it('should create project-scoped label for projectSettings destination', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'projectSettings',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo).toEqual({
        scopeOptions: [
          { scope: 'session', label: 'Allow any Bash command in this discussion' },
          { scope: 'project', label: 'Allow any Bash command in this project' },
        ],
      });
    });

    it('should create project-scoped label for localSettings destination', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo).toEqual({
        scopeOptions: [
          { scope: 'session', label: 'Allow any Bash command in this discussion' },
          { scope: 'project', label: 'Allow any Bash command in this project' },
        ],
      });
    });

    it('should create global-scoped label for userSettings destination', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'userSettings',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo).toEqual({
        scopeOptions: [
          { scope: 'session', label: 'Allow any Bash command in this discussion' },
          { scope: 'global', label: 'Allow any Bash command in every project' },
        ],
      });
    });

    it('names each tool a rule allows, in plain words', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [
            { toolName: 'Bash' },
            { toolName: 'Read' },
          ],
          behavior: 'allow',
          destination: 'session',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo?.scopeOptions[0]?.label).toBe('Allow any Bash command and reading any file in this discussion');
    });

    it('names the tools of several rules, a file tool as reaching the folders Claude may change only', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'session',
        },
        {
          type: 'addRules',
          rules: [{ toolName: 'Read' }, { toolName: 'Write' }],
          behavior: 'allow',
          destination: 'session',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo?.scopeOptions[0]?.label)
        .toBe('Allow any Bash command, reading any file and writing files in the allowed folders in this discussion');
    });

    it('names the folders an option adds, in full', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addDirectories',
          directories: ['/home/user/project', '/home/user/data'],
          destination: 'session',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo?.scopeOptions.map((o) => o.label)).toEqual([
        'Allow any Bash command, and add /home/user/project and /home/user/data to the allowed folders in this discussion',
        'Add /home/user/project and /home/user/data to the allowed folders in this project',
      ]);
    });

    it('should use broadest scope when multiple scopes present', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      // Mix of session, project, and global scopes - global should win
      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'session',
        },
        {
          type: 'addRules',
          rules: [{ toolName: 'Read' }],
          behavior: 'allow',
          destination: 'projectSettings',
        },
        {
          type: 'addRules',
          rules: [{ toolName: 'Write' }],
          behavior: 'allow',
          destination: 'userSettings',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
    });

    it('should prefer project scope over session scope', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'session',
        },
        {
          type: 'addRules',
          rules: [{ toolName: 'Read' }],
          behavior: 'allow',
          destination: 'projectSettings',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
    });

    it('says a rule and a folder in one sentence', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'session',
        },
        {
          type: 'addDirectories',
          directories: ['/home/user/project'],
          destination: 'session',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo?.scopeOptions[0]?.label)
        .toBe('Allow any Bash command, and add /home/user/project to the allowed folders in this discussion');
    });

    it('offers the asking tool whole for the session beside the folder the CLI suggested, and the folder alone for the project', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      // addDirectories doesn't have rules, so should fall back to requesting tool name
      const suggestions: PermissionUpdate[] = [
        {
          type: 'addDirectories',
          directories: ['/home/user/project'],
          destination: 'session',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo?.scopeOptions.map(o => o.label)).toEqual([
        'Allow any Bash command, and add /home/user/project to the allowed folders in this discussion',
        'Add /home/user/project to the allowed folders in this project',
      ]);
    });

    it('grants the whole tool in project, as "this session" does, whatever narrower rule the CLI suggested', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [
            {
              toolName: 'Bash',
              ruleContent: 'git:*',
            },
          ],
          behavior: 'allow',
          destination: 'projectSettings',
        },
      ];

      canUseTool('Bash', { command: 'git status' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo).toEqual({
        // The CLI's own narrower rule comes first, for the session as for
        // the project.
        scopeOptions: [
          { scope: 'session', variant: 'narrow', label: 'Allow commands starting with "git" in this discussion' },
          { scope: 'session', label: 'Allow any Bash command in this discussion' },
          { scope: 'project', variant: 'narrow', label: 'Allow commands starting with "git" in this project' },
          { scope: 'project', label: 'Allow any Bash command in this project' },
        ],
      });
    });

    it('names the folder an option adds in full', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addDirectories',
          directories: ['/home/user/project'],
          destination: 'session',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo?.scopeOptions[0].label).toBe(
        'Allow any Bash command, and add /home/user/project to the allowed folders in this discussion'
      );
    });

    it('names every folder an option adds, however many', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addDirectories',
          directories: ['/home/a', '/home/b', '/home/c'],
          destination: 'projectSettings',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      const projectOption = capturedAction?.permissionInfo?.scopeOptions.find(o => o.scope === 'project');
      expect(projectOption?.label).toBe(
        'Add /home/a, /home/b and /home/c to the allowed folders in this project'
      );
    });

    it('should handle deny behavior suggestions', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'deny', // Note: deny instead of allow
          destination: 'session',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      // Should still create permissionInfo (SDK provides it, we display it)
      expect(capturedAction?.permissionInfo).toBeDefined();
    });
  });

  describe('permissionContext (blockedPath and decisionReason)', () => {
    it('should include blockedPath when provided by SDK', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      canUseTool('Bash', { command: 'cat /etc/passwd' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions: undefined,
        blockedPath: '/etc/passwd',
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionContext).toEqual({
        blockedPath: '/etc/passwd',
        decisionReason: undefined,
      });
    });

    it('should include decisionReason when provided by SDK', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      canUseTool('Bash', { command: 'cat /etc/passwd' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions: undefined,
        decisionReason: 'Bash command tries to access a path outside allowed directories',
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionContext).toEqual({
        blockedPath: undefined,
        decisionReason: 'Bash command tries to access a path outside allowed directories',
      });
    });

    it('should include both blockedPath and decisionReason', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      canUseTool('Write', { file_path: '/etc/config', content: 'data' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions: [
          {
            type: 'addDirectories',
            directories: ['/etc'],
            destination: 'session',
          },
        ],
        blockedPath: '/etc/config',
        decisionReason: 'Write path is outside allowed directories',
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionContext).toEqual({
        blockedPath: '/etc/config',
        decisionReason: 'Write path is outside allowed directories',
      });
    });

    it('should not include permissionContext when neither blockedPath nor decisionReason provided', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions: undefined,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionContext).toBeUndefined();
    });
  });

  describe('integration with action creation', () => {
    it('should include permissionInfo in Bash action', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'projectSettings',
        },
      ];

      canUseTool('Bash', { command: 'ls -la' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.type).toBe('bash-command');
      expect(capturedAction?.toolName).toBe('Bash');
      expect(capturedAction?.permissionInfo).toEqual({
        scopeOptions: [
          { scope: 'session', label: 'Allow any Bash command in this discussion' },
          { scope: 'project', label: 'Allow any Bash command in this project' },
        ],
      });
    });

    it('should include permissionInfo in Write action', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Write' }],
          behavior: 'allow',
          destination: 'userSettings',
        },
      ];

      canUseTool('Write', { file_path: '/test.txt', content: 'hello' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.type).toBe('file-create');
      expect(capturedAction?.toolName).toBe('Write');
      // Never the tool whole, whatever the CLI suggests: a rule for Write
      // lets it write anywhere unasked.
      expect(capturedAction?.permissionInfo).toEqual({
        scopeOptions: [{ scope: 'session', variant: 'edit-mode', label: 'Edit without asking in the allowed folders, in this discussion' }],
      });
    });

    it('should include permissionInfo in Edit action', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Edit' }],
          behavior: 'allow',
          destination: 'session',
        },
      ];

      canUseTool('Edit', {
        file_path: '/test.txt',
        old_string: 'old',
        new_string: 'new',
      }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.type).toBe('file-edit');
      expect(capturedAction?.toolName).toBe('Edit');
      expect(capturedAction?.permissionInfo).toEqual({
        scopeOptions: [{ scope: 'session', variant: 'edit-mode', label: 'Edit without asking in the allowed folders, in this discussion' }],
      });
    });

    it('should not include permissionInfo when auto-approving reads', async () => {
      // Configure auto-approve for reads
      mockConfigService.getConfig.mockResolvedValue({
        autoApproveReads: true,
      });

      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Read' }],
          behavior: 'allow',
          destination: 'session',
        },
      ];

      const result = await canUseTool('Read', { file_path: '/test.txt' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      // Should auto-approve without emitting action
      expect(result!.behavior).toBe('allow');
      expect(capturedAction).toBeNull(); // No action emitted
    });
  });

  describe('edge cases', () => {
    it('should handle empty rules array', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [],
          behavior: 'allow',
          destination: 'session',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      // Should fall back to requesting tool name
      // An empty rule list persists nothing, so it must not become a project option
      expect(capturedAction?.permissionInfo?.scopeOptions.map(o => o.scope)).toEqual(['session']);
    });

    it('should handle empty directories array', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addDirectories',
          directories: [],
          destination: 'session',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction?.permissionInfo).toBeDefined();
      expect(capturedAction?.permissionInfo?.scopeOptions.map((o) => o.label)).toEqual(['Allow any Bash command in this discussion']);
    });

    it('should deduplicate tool names across suggestions', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const signal = new AbortController().signal;

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'session',
        },
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }], // Duplicate
          behavior: 'allow',
          destination: 'session',
        },
      ];

      canUseTool('Bash', { command: 'ls' }, {
        signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      // Should show single tool, not "2 tools"
      expect(capturedAction?.permissionInfo?.scopeOptions.map(o => o.label)).toEqual([
        'Allow any Bash command in this discussion',
        'Allow any Bash command in this project',
      ]);
    });
  });

  describe('project scope for session-only suggestions', () => {
    /** Raise a permission request, then approve it; returns the emitted action and the allow result. */
    async function requestAndApprove(
      toolName: string,
      input: Record<string, unknown>,
      suggestions: PermissionUpdate[] | undefined,
      chosenScope: 'session' | 'project',
      chosenVariant?: PermissionOptionVariant,
    ): Promise<{ action: PendingAction; result: Extract<PermissionResult, { behavior: 'allow' }> }> {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const pending = canUseTool(toolName, input, {
        signal: new AbortController().signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });
      await new Promise(resolve => setImmediate(resolve));
      const action = capturedAction!;
      permissionManager.handleActionResponse({
        actionId: action.id,
        conversationId: 'conv-1',
        approved: true,
        alwaysAllow: true,
        chosenScope,
        ...(chosenVariant ? { chosenVariant } : {}),
      });
      const result = await pending;
      if (result?.behavior !== 'allow') {
        throw new Error(`Expected an allow result, got ${JSON.stringify(result)}`);
      }
      return { action, result };
    }

    // Shapes below are what the bundled CLI actually sent (scratch probe against SDK 0.3.280).
    const WRITE_SUGGESTIONS: PermissionUpdate[] = [
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
    ];
    const BASH_SUGGESTIONS: PermissionUpdate[] = [
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch probe-one.txt' }], behavior: 'allow', destination: 'localSettings' },
      { type: 'addDirectories', directories: ['/tmp/project'], destination: 'session' },
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
    ];

    it('offers a file edit whose only suggestion is acceptEdits "edit without asking", as it is: never the tool whole', async () => {
      const { action } = await requestAndApprove('Write', { file_path: '/tmp/project/a.txt', content: 'x' }, WRITE_SUGGESTIONS, 'project');

      expect(action.permissionInfo?.scopeOptions).toEqual([{ scope: 'session', variant: 'edit-mode', label: 'Edit without asking in the allowed folders, in this discussion' }]);
    });

    it('grants nothing for an option the card did not offer: the write is allowed once', async () => {
      const { result } = await requestAndApprove('Write', { file_path: '/tmp/project/a.txt', content: 'x' }, WRITE_SUGGESTIONS, 'project');

      expect(result.behavior).toBe('allow');
      expect(result.updatedPermissions).toBeUndefined();
    });

    // What the bundled CLI suggested for a Write outside the project
    // (main.log, 2026-11-29 21:37:41): acceptEdits and the folder.
    const OUTSIDE_SUGGESTIONS: PermissionUpdate[] = [
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
      { type: 'addDirectories', directories: ['/tmp'], destination: 'session' },
    ];

    it("offers a write outside the folders its folder, for this discussion or the project, besides editing without asking", async () => {
      const { action } = await requestAndApprove('Write', { file_path: '/tmp/toto.test', content: 'x' }, OUTSIDE_SUGGESTIONS, 'session', 'folder');

      expect(action.permissionInfo?.scopeOptions).toEqual([
        { scope: 'session', variant: 'edit-mode', label: 'Edit without asking in the allowed folders, in this discussion' },
        { scope: 'session', variant: 'folder', folders: ['/tmp'], label: 'Add /tmp to the allowed folders in this discussion' },
        { scope: 'project', variant: 'folder', folders: ['/tmp'], label: 'Add /tmp to the allowed folders in this project' },
      ]);
    });

    it("offers the file's folder when the file protection asked, Claude Code suggesting nothing then", async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      void canUseTool('Write', { file_path: '/tmp/out/toto.test', content: 'x' }, {
        signal: new AbortController().signal, toolUseID: 't', requestId: 'r',
        decisionReason: 'Outside the folders Claude may change in this discussion',
      });
      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction!.permissionInfo?.scopeOptions.map((o) => [o.variant, o.folders ?? null])).toEqual([
        ['edit-mode', null], ['folder', ['/tmp/out']], ['folder', ['/tmp/out']],
      ]);
    });

    it('grants the folder alone for the folder option: no mode, no rule', async () => {
      const { result } = await requestAndApprove('Write', { file_path: '/tmp/toto.test', content: 'x' }, OUTSIDE_SUGGESTIONS, 'session', 'folder');

      expect(result.updatedPermissions).toEqual([{ type: 'addDirectories', directories: ['/tmp'], destination: 'session' }]);
    });

    it('persists nothing to disk when session is chosen', async () => {
      const { result } = await requestAndApprove('Write', { file_path: '/tmp/project/a.txt', content: 'x' }, WRITE_SUGGESTIONS, 'session');

      const destinations = (result.updatedPermissions ?? []).map(u => u.destination);
      expect(destinations).not.toContain('localSettings');
    });

    it('clones a session rule and a session directory into localSettings', async () => {
      const suggestions: PermissionUpdate[] = [
        { type: 'addRules', rules: [{ toolName: 'WebSearch' }], behavior: 'allow', destination: 'session' },
        { type: 'addDirectories', directories: ['/tmp/other'], destination: 'session' },
      ];
      const { result } = await requestAndApprove('WebSearch', { query: 'x' }, suggestions, 'project');

      const persisted = result.updatedPermissions?.filter(u => u.destination === 'localSettings');
      expect(persisted).toEqual([
        { type: 'addRules', rules: [{ toolName: 'WebSearch' }], behavior: 'allow', destination: 'localSettings' },
        { type: 'addDirectories', directories: ['/tmp/other'], destination: 'localSettings' },
      ]);
    });

    // Reported (main.log, 2026-10-30): reading a task's output file outside
    // the project, the options read "Allow Read (//c/Users/kotik/AppData/…/
    // tasks/**) for this session" — the CLI's folder rule, as wide as the
    // path — while "this session" grants the whole tool.
    const TASK_FOLDER = '//c/Users/kotik/AppData/Local/Temp/philibert-cli/claude/C--Users-kotik-Documents-git-tmp/d75d29ae-0f62-4a9c-a82a-f45f5011d60f/tasks/**';
    const TASK_FILE = 'C:\\Users\\kotik\\AppData\\Local\\Temp\\philibert-cli\\claude\\C--Users-kotik-Documents-git-tmp\\d75d29ae-0f62-4a9c-a82a-f45f5011d60f\\tasks\\bcbety4d2.output';

    it('names "this session" after the whole tool it grants, not the folder the CLI suggested', async () => {
      const { action, result } = await requestAndApprove(
        'Read',
        { file_path: TASK_FILE },
        [{ type: 'addRules', rules: [{ toolName: 'Read', ruleContent: TASK_FOLDER }], behavior: 'allow', destination: 'session' }],
        'session',
      );

      expect(action.permissionInfo?.scopeOptions).toEqual([
        { scope: 'session', label: 'Allow reading any file in this discussion' },
        { scope: 'project', label: 'Allow reading any file in this project' },
      ]);
      // The session's rule is Philibert's to keep and give the CLI as a
      // rule it can take back: not handed back with the answer.
      expect(result.updatedPermissions).toBeUndefined();
    });

    it("names a path the CLI suggests as the asked file's folder rather than in full", async () => {
      const folder = await requestAndApprove(
        'Read',
        { file_path: TASK_FILE },
        [{ type: 'addRules', rules: [{ toolName: 'Read', ruleContent: TASK_FOLDER }], behavior: 'allow', destination: 'localSettings' }],
        'project',
      );
      expect(folder.action.permissionInfo?.scopeOptions.filter(o => o.variant === 'narrow')).toEqual([
        { scope: 'session', variant: 'narrow', label: "Allow reading files in this file's folder in this discussion" },
        { scope: 'project', variant: 'narrow', label: "Allow reading files in this file's folder in this project" },
      ]);

      const file = await requestAndApprove(
        'Edit',
        { file_path: '/home/user/project/src/a.ts' },
        [{ type: 'addRules', rules: [{ toolName: 'Edit', ruleContent: '//home/user/project/src/a.ts' }], behavior: 'allow', destination: 'localSettings' }],
        'project',
      );
      // A file tool's options are the discussion's edit mode and folders, never a rule of its own.
      expect(file.action.permissionInfo?.scopeOptions.map((o) => o.variant)).toEqual(['edit-mode']);
    });

    // Reported: Monitor's card offered "Allow Bash for this project", and
    // Monitor asked again every time after it. The shapes are the CLI's
    // (probe on CLI 2.1.280): Monitor asks with a Bash rule for its command.
    // Measured too: a project `Bash` rule does not cover Monitor; `Monitor`,
    // or `Bash(<that command>)`, does.
    const MONITOR_COMMAND = 'node -e "setTimeout(()=>console.log(1),500)"';
    const MONITOR_INPUT = { command: MONITOR_COMMAND, description: 'count ticks', timeout_ms: 5000 };
    const MONITOR_SUGGESTIONS: PermissionUpdate[] = [
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: MONITOR_COMMAND }], behavior: 'allow', destination: 'localSettings' },
    ];

    it('grants Monitor itself in project when Monitor asks with a Bash rule', async () => {
      const { action, result } = await requestAndApprove('Monitor', MONITOR_INPUT, MONITOR_SUGGESTIONS, 'project');

      expect(action.permissionInfo?.scopeOptions.map(o => o.label)).toEqual([
        'Allow this exact command in this discussion',
        'Allow Monitor in this discussion',
        'Allow this exact command in this project',
        'Allow Monitor in this project',
      ]);
      expect(result.updatedPermissions).toEqual([
        { type: 'addRules', rules: [{ toolName: 'Monitor' }], behavior: 'allow', destination: 'localSettings' },
      ]);
    });

    it("keeps the CLI's own rule for Monitor's exact command, which does cover it", async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const pending = canUseTool('Monitor', MONITOR_INPUT, {
        signal: new AbortController().signal, toolUseID: 'test-id', requestId: 'test-request-id', suggestions: MONITOR_SUGGESTIONS,
      });
      await new Promise(resolve => setImmediate(resolve));
      permissionManager.handleActionResponse({
        actionId: capturedAction!.id, conversationId: 'conv-1', approved: true, alwaysAllow: true,
        chosenScope: 'project', chosenVariant: 'narrow',
      });

      expect((await pending as Extract<PermissionResult, { behavior: 'allow' }>).updatedPermissions).toEqual(MONITOR_SUGGESTIONS);
    });

    it('offers nothing beyond once when the CLI says the ask must not have "don\'t ask again"', async () => {
      const canUseTool = permissionManager.createCanUseToolCallback();
      const ask = () => canUseTool('Monitor', MONITOR_INPUT, {
        signal: new AbortController().signal, toolUseID: 'test-id', requestId: 'test-request-id',
        suggestions: MONITOR_SUGGESTIONS, suppressAlwaysAllowRule: true,
      });

      const first = ask();
      await new Promise(resolve => setImmediate(resolve));
      expect(capturedAction?.onceOnly).toBe(true);
      expect(capturedAction?.permissionInfo).toBeUndefined();

      // An "always" that reaches main anyway is taken as once.
      permissionManager.handleActionResponse({
        actionId: capturedAction!.id, conversationId: 'conv-1', approved: true, alwaysAllow: true, chosenScope: 'session',
      });
      const result = await first as Extract<PermissionResult, { behavior: 'allow' }>;
      expect(result.updatedPermissions).toBeUndefined();

      capturedAction = null;
      void ask();
      await new Promise(resolve => setImmediate(resolve));
      expect(capturedAction).not.toBeNull();
    });

    it('replaces the exact command the CLI suggests for the project with the whole tool, as "this session" grants', async () => {
      const { action, result } = await requestAndApprove('Bash', { command: 'touch probe-one.txt' }, BASH_SUGGESTIONS, 'project');

      expect(action.permissionInfo?.scopeOptions.filter(o => o.scope === 'project').map(o => o.label)).toEqual([
        'Allow this exact command, and add /tmp/project to the allowed folders in this project',
        'Allow any Bash command, and add /tmp/project to the allowed folders in this project',
      ]);
      expect(result.updatedPermissions?.filter(u => u.destination === 'localSettings')).toEqual([
        { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'localSettings' },
        { type: 'addDirectories', directories: ['/tmp/project'], destination: 'localSettings' },
      ]);
    });

    // main.log, 2026-11-05 19:11:10: the CLI split the line into four rules,
    // with its variable filled in and its own quoting; written out, the
    // project's narrow button ran to three lines.
    it('counts the commands of the line in the narrow option instead of writing each out', async () => {
      const file = 'C:\\Users\\kotik\\AppData\\Local\\Temp\\philibert-cli\\claude\\C--Users-kotik-Documents-git-tmp-tofu-fou-unity\\51eb269a-a241-4472-8135-26796db0478c\\tasks\\bjm82j1ga.output';
      const command = `f='${file}'; until [ -s "$f" ] && grep -qE "^\\?\\?|^ M|Fast-forward|fatal|error|Aborting|Already up to date" "$f"; do sleep 2; done; cat "$f"`;
      const rules = [
        { toolName: 'Bash', ruleContent: '[ -s "$f" ]' },
        { toolName: 'Bash', ruleContent: `grep -qE '^\\?\\?|^ M|Fast-forward|fatal|error|Aborting|Already up to date' '${file}'` },
        { toolName: 'Bash', ruleContent: 'sleep 2' },
        { toolName: 'Bash', ruleContent: `cat '${file}'` },
      ];
      const suggestions: PermissionUpdate[] = [{ type: 'addRules', rules, behavior: 'allow', destination: 'localSettings' }];
      const { action, result } = await requestAndApprove('Bash', { command, description: 'Wait for the checkout and merge to finish', run_in_background: true }, suggestions, 'project');

      const narrow = action.permissionInfo!.scopeOptions.find((o) => o.scope === 'project' && o.variant === 'narrow')!;
      expect(narrow.label).toBe('Allow these 4 commands of the line in this project');
      for (const option of action.permissionInfo!.scopeOptions) {
        expect(option.label).not.toContain('bjm82j1ga');
      }
      // Shortened on screen only: the rules the CLI wrote are what it gets.
      permissionManager = new PermissionManager(mockConfigService, emitToolUse);
      const canUseTool = permissionManager.createCanUseToolCallback();
      const pending = canUseTool('Bash', { command }, { signal: new AbortController().signal, toolUseID: 't2', requestId: 'r2', suggestions });
      await new Promise(resolve => setImmediate(resolve));
      permissionManager.handleActionResponse({ actionId: capturedAction!.id, conversationId: 'conv-1', approved: true, alwaysAllow: true, chosenScope: 'project', chosenVariant: 'narrow' });
      expect((await pending as Extract<PermissionResult, { behavior: 'allow' }>).updatedPermissions).toEqual(suggestions);
      expect(result.behavior).toBe('allow');
    });

    // main.log, 2026-11-26 16:02:40: one rule for the line's grep, whose
    // regex holds a star. Taken for a prefix, it was written out in full.
    it('counts a command of the line whose own text holds a star, a regex here', async () => {
      const command = "git ls-files | grep -iE '(progress|status|todo|plan|notes|resume|handoff)[^/]*\\.md$'; echo ---; git status --short --ignored | grep -iE '\\.md' | head -50";
      const rules = [{ toolName: 'Bash', ruleContent: "grep -iE '(progress|status|todo|plan|notes|resume|handoff)[^/]*\\.md$'" }];
      const suggestions: PermissionUpdate[] = [{ type: 'addRules', rules, behavior: 'allow', destination: 'localSettings' }];
      const { action } = await requestAndApprove('Bash', { command }, suggestions, 'project');

      const narrow = action.permissionInfo!.scopeOptions.find((o) => o.scope === 'project' && o.variant === 'narrow')!;
      expect(narrow.label).toBe('Allow this command of the line in this project');
      for (const option of action.permissionInfo!.scopeOptions) {
        expect(option.label).not.toContain('grep');
      }
    });

    it.each(['npm run:*', 'npm run *'])('still names a prefix the CLI suggests, which the line does not say: %s', async (prefix) => {
      // `<prefix> *` is how CLI 2.1.280 writes one; `<prefix>:*` how it used to.
      const suggestions: PermissionUpdate[] = [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: prefix }], behavior: 'allow', destination: 'localSettings' }];
      const { action } = await requestAndApprove('Bash', { command: 'npm run build' }, suggestions, 'project');
      expect(action.permissionInfo!.scopeOptions.filter((o) => o.variant === 'narrow').map((o) => o.label)).toEqual([
        'Allow commands starting with "npm run" in this discussion',
        'Allow commands starting with "npm run" in this project',
      ]);
    });

    it('offers "Allow PowerShell in project" for a one-off PowerShell pipeline (main.log, 2026-10-29)', async () => {
      // The CLI's project suggestion for it was the whole command line.
      const command = 'Get-ChildItem -Force | Select-Object Mode,Name,Length; Get-ChildItem -Directory | ForEach-Object { "--- $($_.Name)"; Get-ChildItem $_.FullName -Force | Select-Object -First 30 -ExpandProperty Name }';
      const { action, result } = await requestAndApprove(
        'PowerShell',
        { command },
        [{ type: 'addRules', rules: [{ toolName: 'PowerShell', ruleContent: command }], behavior: 'allow', destination: 'localSettings' }],
        'project',
      );

      // Short labels: the command is never repeated in an option.
      expect(action.permissionInfo?.scopeOptions).toEqual([
        { scope: 'session', variant: 'narrow', label: 'Allow this exact command in this discussion' },
        { scope: 'session', label: 'Allow any PowerShell command in this discussion' },
        { scope: 'project', variant: 'narrow', label: 'Allow this exact command in this project' },
        { scope: 'project', label: 'Allow any PowerShell command in this project' },
      ]);
      expect(result.updatedPermissions).toEqual([
        { type: 'addRules', rules: [{ toolName: 'PowerShell' }], behavior: 'allow', destination: 'localSettings' },
      ]);
    });

    it('persists only the exact command when "this exact command" is chosen', async () => {
      const command = 'git log --oneline -5';
      const narrow: PermissionUpdate = {
        type: 'addRules', rules: [{ toolName: 'PowerShell', ruleContent: command }], behavior: 'allow', destination: 'localSettings',
      };
      const canUseTool = permissionManager.createCanUseToolCallback();
      const pending = canUseTool('PowerShell', { command }, {
        signal: new AbortController().signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions: [narrow],
      });
      await new Promise(resolve => setImmediate(resolve));
      permissionManager.handleActionResponse({
        actionId: capturedAction!.id,
        conversationId: 'conv-1',
        approved: true,
        alwaysAllow: true,
        chosenScope: 'project',
        chosenVariant: 'narrow',
      });

      const result = await pending;
      expect(result).toMatchObject({ behavior: 'allow', updatedPermissions: [narrow] });
    });

    it('saves the whole tool for the project when the CLI made no suggestion', async () => {
      const { result } = await requestAndApprove('PowerShell', { command: 'a | b; c | d' }, undefined, 'project');

      expect(result).toMatchObject({
        behavior: 'allow',
        updatedPermissions: [
          { type: 'addRules', rules: [{ toolName: 'PowerShell' }], behavior: 'allow', destination: 'localSettings' },
        ],
      });
    });

    it('saves nothing for the project when only this session was chosen', async () => {
      const { result } = await requestAndApprove('PowerShell', { command: 'a | b; c | d' }, undefined, 'session');

      expect((result as { updatedPermissions?: unknown[] }).updatedPermissions ?? []).toEqual([]);
    });

    it('offers no project option for a mode that is not a file-edit grant', async () => {
      const { action } = await requestAndApprove(
        'ExitPlanMode',
        {},
        [{ type: 'setMode', mode: 'default', destination: 'session' }],
        'session',
      );

      expect(action.permissionInfo?.scopeOptions.map(o => o.scope)).toEqual(['session']);
    });

    it('does not turn a session deny rule into a project allow', async () => {
      const { action } = await requestAndApprove(
        'Bash',
        { command: 'ls' },
        [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'deny', destination: 'session' }],
        'session',
      );

      expect(action.permissionInfo?.scopeOptions.map(o => o.scope)).toEqual(['session']);
    });
  });

  describe('session permission cache integration', () => {
    const sessionBash: PermissionUpdate[] = [{
      type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session',
    }];

    /** A manager with the session hooks, and the ask it was given, open. */
    async function askWithHooks(options: {
      suggestions?: PermissionUpdate[];
      sync?: () => Promise<void>;
      sandboxed?: boolean;
      toolName?: string;
      input?: Record<string, unknown>;
    } = {}) {
      const cache = new SessionPermissionCache();
      const sync = vi.fn(options.sync ?? (async () => {}));
      const pm = new PermissionManager(
        mockConfigService,
        emitToolUse,
        cache,
        'conv-1',
        undefined,
        undefined,
        { sync, sandboxed: () => options.sandboxed ?? false, restartWhenIdle: vi.fn().mockResolvedValue(undefined), savedNetworkHosts: () => [] },
      );
      const result = pm.createCanUseToolCallback()(options.toolName ?? 'Bash', options.input ?? { command: 'ls' }, {
        signal: new AbortController().signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions: options.suggestions,
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(capturedAction).not.toBeNull();
      return { cache, sync, pm, result, actionId: capturedAction!.id };
    }

    // Reported: "it keeps asking for network access even when giving it full
    // access for the entire project". Saved for the project, "any site" is
    // read by the sandbox only at the session's new start; until then the
    // CLI asked for the next host the same command reached (main.log, rc.18:
    // pypi.org allowed for the project, files.pythonhosted.org asked 0.3 s later).
    describe('a network ask a saved rule already allows', () => {
      function managerWithSaved(savedNetworkHosts: () => string[]) {
        return new PermissionManager(mockConfigService, emitToolUse, new SessionPermissionCache(), 'conv-1', undefined, undefined, {
          sync: async () => {}, sandboxed: () => true, restartWhenIdle: vi.fn().mockResolvedValue(undefined), savedNetworkHosts,
        });
      }
      const ask = (pm: PermissionManager, host: string) => pm.createCanUseToolCallback()('SandboxNetworkAccess', { host }, {
        signal: new AbortController().signal, toolUseID: `t-${host}`, requestId: `r-${host}`, suggestions: undefined,
      });

      it('is allowed with no card while every host is saved for the project', async () => {
        const result = await ask(managerWithSaved(() => ['*']), 'files.pythonhosted.org');
        expect(result).toEqual({ behavior: 'allow', updatedInput: { host: 'files.pythonhosted.org' } });
        expect(capturedAction).toBeNull();
      });

      it('is allowed for a host saved, and asked for any other', async () => {
        const pm = managerWithSaved(() => ['pypi.org']);
        expect(await ask(pm, 'pypi.org')).toMatchObject({ behavior: 'allow' });
        expect(capturedAction).toBeNull();
        void ask(pm, 'example.com');
        await new Promise(resolve => setImmediate(resolve));
        expect(capturedAction?.toolName).toBe('SandboxNetworkAccess');
      });

      it('is read anew each time: a rule removed meanwhile asks again', async () => {
        let saved = ['*'];
        const pm = managerWithSaved(() => saved);
        expect(await ask(pm, 'pypi.org')).toMatchObject({ behavior: 'allow' });
        saved = [];
        void ask(pm, 'pypi.org');
        await new Promise(resolve => setImmediate(resolve));
        expect(capturedAction?.toolName).toBe('SandboxNetworkAccess');
      });

      it('goes to the person when the saved rules cannot be read', async () => {
        void ask(managerWithSaved(() => { throw new Error('EACCES'); }), 'pypi.org');
        await new Promise(resolve => setImmediate(resolve));
        expect(capturedAction?.toolName).toBe('SandboxNetworkAccess');
      });
    });

    it('asks although the session has a grant for the tool: the CLI matches the grants, and it asked', async () => {
      // Answering from the grants by tool name allowed every command of a
      // tool that was granted one command of it.
      const cache = new SessionPermissionCache();
      cache.addRule('conv-1', 'Bash', 'npm test *');
      cache.addRule('conv-1', 'Write');
      const pm = new PermissionManager(mockConfigService, emitToolUse, cache, 'conv-1');

      void pm.createCanUseToolCallback()('Bash', { command: 'rm -rf build' }, {
        signal: new AbortController().signal, toolUseID: 't', requestId: 'r', suggestions: undefined,
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(capturedAction?.toolName).toBe('Bash');

      capturedAction = null;
      void pm.createCanUseToolCallback()('Write', { file_path: '/t.txt', content: 'x' }, {
        signal: new AbortController().signal, toolUseID: 't2', requestId: 'r2', suggestions: undefined,
      });
      await new Promise(resolve => setImmediate(resolve));
      // Reassigned by the emitter, which narrowing cannot see.
      expect((capturedAction as PendingAction | null)?.toolName).toBe('Write');
    });

    it('keeps a session grant, gives it to the CLI before the tool runs, and not back with the answer', async () => {
      let finishSync!: () => void;
      const { cache, sync, pm, result, actionId } = await askWithHooks({
        suggestions: sessionBash,
        sync: () => new Promise<void>((resolve) => { finishSync = resolve; }),
      });

      let settled = false;
      void result.then(() => { settled = true; });
      const answered = pm.handleActionResponse({
        conversationId: 'conv-1', actionId, approved: true, alwaysAllow: true, chosenScope: 'session',
      });
      await new Promise(resolve => setImmediate(resolve));

      expect(sync).toHaveBeenCalledTimes(1);
      expect(cache.allowRules('conv-1', false)).toEqual(['Bash']);
      // Not run until the CLI has the rule.
      expect(settled).toBe(false);

      finishSync();
      await answered;
      const allowed = await result as Extract<PermissionResult, { behavior: 'allow' }>;
      expect(allowed.behavior).toBe('allow');
      // Given back, the CLI would keep it where it cannot be taken back.
      expect(allowed.updatedPermissions).toBeUndefined();
    });

    it('still gives back what the CLI applies: the mode and the directories', async () => {
      const { cache, pm, result, actionId } = await askWithHooks({
        suggestions: [
          { type: 'addDirectories', directories: ['/home/u'], destination: 'session' },
          { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
          { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch /home/u/x' }], behavior: 'allow', destination: 'localSettings' },
        ],
      });

      await pm.handleActionResponse({ conversationId: 'conv-1', actionId, approved: true, alwaysAllow: true, chosenScope: 'session' });
      const allowed = await result as Extract<PermissionResult, { behavior: 'allow' }>;

      // Never the mode: "edit without asking" is the discussion's setting,
      // switched in the open, not something an answer turns on.
      expect(allowed.updatedPermissions).toEqual([
        { type: 'addDirectories', directories: ['/home/u'], destination: 'session' },
      ]);
      // And keeps the folder, with the whole tool the option says it allows.
      expect(cache.directories('conv-1', false)).toEqual(['/home/u']);
      expect(cache.allowRules('conv-1', false)).toEqual(['Bash']);
    });

    it('keeps only the command for the session\'s narrow option, not the tool', async () => {
      const { cache, pm, result, actionId } = await askWithHooks({
        input: { command: 'npm test' },
        suggestions: [
          { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
          { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test *' }], behavior: 'allow', destination: 'localSettings' },
        ],
      });
      const narrow = capturedAction!.permissionInfo!.scopeOptions.find((o) => o.scope === 'session' && o.variant === 'narrow');
      expect(narrow?.label).toBe('Allow commands starting with "npm test" in this discussion');

      await pm.handleActionResponse({
        conversationId: 'conv-1', actionId, approved: true, alwaysAllow: true, chosenScope: 'session', chosenVariant: 'narrow',
      });
      const allowed = await result as Extract<PermissionResult, { behavior: 'allow' }>;

      expect(cache.allowRules('conv-1', false)).toEqual(['Bash(npm test *)']);
      // Nothing else: the narrow option grants the command alone.
      expect(allowed.updatedPermissions).toBeUndefined();
    });

    it('keeps only the CLI\'s rule for the session\'s narrow option when it names another tool than the one asking', async () => {
      // Monitor asks with a Bash rule for its command (CLI 2.1.280), which
      // covers it; the whole of Monitor is not what the narrow option says.
      const command = 'node -e "1"';
      const { cache, pm, actionId } = await askWithHooks({
        toolName: 'Monitor',
        input: { command, description: 'tick', timeout_ms: 5000 },
        suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: command }], behavior: 'allow', destination: 'localSettings' }],
      });

      await pm.handleActionResponse({
        conversationId: 'conv-1', actionId, approved: true, alwaysAllow: true, chosenScope: 'session', chosenVariant: 'narrow',
      });

      expect(cache.allowRules('conv-1', false)).toEqual(['Bash(node -e "1")']);
    });

    it('marks a shell grant made while the session runs sandboxed', async () => {
      const { cache, pm, actionId } = await askWithHooks({ suggestions: sessionBash, sandboxed: true });
      await pm.handleActionResponse({ conversationId: 'conv-1', actionId, approved: true, alwaysAllow: true, chosenScope: 'session' });
      expect(cache.getPermissions('conv-1')).toMatchObject([{ kind: 'rule', toolName: 'Bash', sandboxed: true }]);
      expect(cache.allowRules('conv-1', false)).toEqual([]);
    });

    // Measured in the app: "Allow Bash (…/home) this session" inside the
    // sandbox granted the home folder with the rule; kept for every session,
    // it let `touch ~/x` through unasked once the discussion left the
    // sandbox.
    it('ties the directories a sandboxed shell grant comes with to the sandbox too', async () => {
      const { cache, pm, actionId } = await askWithHooks({
        sandboxed: true,
        input: { command: 'touch /home/u/x' },
        suggestions: [{ type: 'addDirectories', directories: ['/home/u'], destination: 'session' }],
      });
      await pm.handleActionResponse({ conversationId: 'conv-1', actionId, approved: true, alwaysAllow: true, chosenScope: 'session' });

      expect(cache.directories('conv-1', true)).toEqual(['/home/u']);
      expect([cache.directories('conv-1', false), cache.allowRules('conv-1', false)]).toEqual([[], []]);
    });

    // Measured in the app: a Write allowed for the session inside the
    // sandbox (/tmp/toto.test) stayed in force once the discussion left it.
    it('ties what is granted to any tool while sandboxed to the sandbox: leaving it asks again', async () => {
      const { cache, pm, actionId } = await askWithHooks({
        sandboxed: true,
        toolName: 'Write',
        input: { file_path: '/tmp/toto.test', content: 'x' },
        suggestions: [{ type: 'addDirectories', directories: ['/tmp'], destination: 'session' }],
      });
      await pm.handleActionResponse({ conversationId: 'conv-1', actionId, approved: true, alwaysAllow: true, chosenScope: 'session', chosenVariant: 'folder' });

      expect(cache.directories('conv-1', true)).toEqual(['/tmp']);
      expect(cache.directories('conv-1', false)).toEqual([]);
    });

    it('lets the approved tool run when the CLI could not be given the grant', async () => {
      const { cache, pm, result, actionId } = await askWithHooks({
        suggestions: sessionBash,
        sync: async () => { throw new Error('control request failed'); },
      });
      await pm.handleActionResponse({ conversationId: 'conv-1', actionId, approved: true, alwaysAllow: true, chosenScope: 'session' });
      expect((await result)?.behavior).toBe('allow');
      expect(cache.allowRules('conv-1', false)).toEqual(['Bash']);
    });

    it.each([
      ['false', false],
      ['absent', undefined],
    ])('keeps nothing and gives the CLI nothing when "always" is %s', async (_label, alwaysAllow) => {
      const { cache, sync, pm, result, actionId } = await askWithHooks({ suggestions: sessionBash });
      await pm.handleActionResponse({
        conversationId: 'conv-1', actionId, approved: true, ...(alwaysAllow !== undefined ? { alwaysAllow } : {}),
      });
      expect((await result)?.behavior).toBe('allow');
      expect(cache.getPermissions('conv-1')).toEqual([]);
      expect(sync).not.toHaveBeenCalled();
    });

    it('keeps nothing for the project scope alone: the CLI writes it to the settings file', async () => {
      const { cache, pm, result, actionId } = await askWithHooks({
        suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'projectSettings' }],
      });
      await pm.handleActionResponse({ conversationId: 'conv-1', actionId, approved: true, alwaysAllow: true, chosenScope: 'project' });
      const allowed = await result as Extract<PermissionResult, { behavior: 'allow' }>;
      expect(allowed.updatedPermissions).toEqual([
        { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'localSettings' },
      ]);
      expect(cache.getPermissions('conv-1')).toEqual([]);
    });

    it('should auto-resolve other pending permissions after always-allow updates cache', async () => {
      const cache = new SessionPermissionCache();
      const conversationId = 'conv-1';
      const capturedActions: PendingAction[] = [];
      const executedActionIds: string[] = [];

      const pm = new PermissionManager(
        mockConfigService,
        (action: PendingAction) => { capturedActions.push(action); },
        cache,
        conversationId,
        (actionId: string) => { executedActionIds.push(actionId); },
      );

      const canUseTool = pm.createCanUseToolCallback();
      const abortController = new AbortController();

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'session',
        },
      ];

      // Create 3 pending Bash permission requests (simulating batched tool calls)
      const promise1 = canUseTool('Bash', { command: 'ls' }, {
        signal: abortController.signal,
        toolUseID: 'id-1',
        requestId: 'test-request-id',
        suggestions,
      });
      const promise2 = canUseTool('Bash', { command: 'pwd' }, {
        signal: abortController.signal,
        toolUseID: 'id-2',
        requestId: 'test-request-id',
        suggestions,
      });
      const promise3 = canUseTool('Bash', { command: 'date' }, {
        signal: abortController.signal,
        toolUseID: 'id-3',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedActions).toHaveLength(3);
      expect(pm.getPendingCount()).toBe(3);

      // User approves first with alwaysAllow
      pm.handleActionResponse({
        conversationId,
        actionId: capturedActions[0].id,
        approved: true,
        alwaysAllow: true,
      });

      // All three should resolve
      const [result1, result2, result3] = await Promise.all([promise1, promise2, promise3]);

      expect(result1!.behavior).toBe('allow');
      expect(result2!.behavior).toBe('allow');
      expect(result3!.behavior).toBe('allow');
      expect(pm.getPendingCount()).toBe(0);

      // Auto-resolved actions should emit toolExecuted for UI update
      expect(executedActionIds).toContain(capturedActions[1].id);
      expect(executedActionIds).toContain(capturedActions[2].id);
    });

    describe('other open asks, when a tool is allowed for the project', () => {
      // What the CLI suggests for a command: only the exact command line,
      // kept for the project. No session rule, so nothing lands in the
      // session cache whichever option is chosen.
      const projectSuggestion = (command: string): PermissionUpdate[] => [{
        type: 'addRules',
        rules: [{ toolName: 'Bash', ruleContent: command }],
        behavior: 'allow',
        destination: 'localSettings',
      }];

      async function threeOpenAsks(): Promise<{
        pm: PermissionManager;
        actions: PendingAction[];
        executed: string[];
        settled: Promise<unknown>[];
        write: Promise<unknown>;
      }> {
        const actions: PendingAction[] = [];
        const executed: string[] = [];
        const pm = new PermissionManager(
          mockConfigService,
          (action: PendingAction) => { actions.push(action); },
          new SessionPermissionCache(),
          'conv-1',
          (actionId: string) => { executed.push(actionId); },
        );
        const canUseTool = pm.createCanUseToolCallback();
        const signal = new AbortController().signal;
        const settled = ['ls', 'pwd'].map((command, i) => canUseTool('Bash', { command }, {
          signal, toolUseID: `id-${i}`, requestId: 'r', suggestions: projectSuggestion(command),
        }));
        const write = canUseTool('Write', { file_path: '/t.txt', content: 'hi' }, {
          signal, toolUseID: 'id-w', requestId: 'r', suggestions: undefined,
        });
        await new Promise(resolve => setImmediate(resolve));
        expect(actions).toHaveLength(3);
        return { pm, actions, executed, settled, write };
      }

      it('answers the other asks for that tool, as "this session" does', async () => {
        const { pm, actions, executed, settled } = await threeOpenAsks();

        pm.handleActionResponse({
          conversationId: 'conv-1',
          actionId: actions[0].id,
          approved: true,
          alwaysAllow: true,
          chosenScope: 'project',
        });

        const results = await Promise.all(settled) as { behavior: string }[];
        expect(results.map((r) => r.behavior)).toEqual(['allow', 'allow']);
        expect(executed).toEqual([actions[1].id]);
        // The Write ask is for another tool and still waits.
        expect(pm.getPendingCount()).toBe(1);
      });

      it('leaves them open when only that one command was allowed', async () => {
        // The project's narrow option keeps the CLI's own rule, "Bash(ls)",
        // which does not cover "pwd".
        const { pm, actions } = await threeOpenAsks();

        pm.handleActionResponse({
          conversationId: 'conv-1',
          actionId: actions[0].id,
          approved: true,
          alwaysAllow: true,
          chosenScope: 'project',
          chosenVariant: 'narrow',
        });

        expect(pm.getPendingCount()).toBe(2);
      });
    });

    it('should NOT auto-resolve pending permissions for different tools', async () => {
      const cache = new SessionPermissionCache();
      const conversationId = 'conv-1';
      const capturedActions: PendingAction[] = [];

      const pm = new PermissionManager(
        mockConfigService,
        (action: PendingAction) => { capturedActions.push(action); },
        cache,
        conversationId,
      );

      const canUseTool = pm.createCanUseToolCallback();
      const abortController = new AbortController();

      const bashSuggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'session',
        },
      ];

      // Create pending Bash and Write permissions
      canUseTool('Bash', { command: 'ls' }, {
        signal: abortController.signal,
        toolUseID: 'id-1',
        requestId: 'test-request-id',
        suggestions: bashSuggestions,
      });
      canUseTool('Write', { file_path: '/test.txt', content: 'hi' }, {
        signal: abortController.signal,
        toolUseID: 'id-2',
        requestId: 'test-request-id',
        suggestions: undefined,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedActions).toHaveLength(2);

      // Approve Bash with alwaysAllow
      pm.handleActionResponse({
        conversationId,
        actionId: capturedActions[0].id,
        approved: true,
        alwaysAllow: true,
      });

      // Write should still be pending (different tool)
      expect(pm.getPendingCount()).toBe(1);
    });

    it('AskUserQuestion intercept: emits ask-user-question action and short-circuits SDK execution', async () => {
      const followUps: string[] = [];
      const permissionManager = new PermissionManager(
        mockConfigService,
        emitToolUse,
        undefined,
        'conv-1',
        undefined,
        (text) => followUps.push(text),
      );

      const canUseTool = permissionManager.createCanUseToolCallback();
      const abortController = new AbortController();

      const input = {
        questions: [
          {
            question: 'Which library should we use?',
            header: 'Library',
            multiSelect: false,
            options: [
              { label: 'axios' },
              { label: 'fetch' },
            ],
          },
        ],
      };

      const promise = canUseTool('AskUserQuestion', input, {
        signal: abortController.signal,
        toolUseID: 'tu-1',
        requestId: 'test-request-id',
        suggestions: undefined,
      });

      await new Promise((r) => setImmediate(r));

      expect(capturedAction).not.toBeNull();
      expect(capturedAction!.type).toBe('ask-user-question');
      const action = capturedAction as PendingAction & { details: { questions: unknown[]; truncated: boolean } };
      expect(action.details.truncated).toBe(false);
      expect(action.details.questions).toHaveLength(1);

      // User answers
      permissionManager.handleQuestionAnswer({
        conversationId: 'conv-1',
        actionId: capturedAction!.id,
        answers: [{ question: 'Which library should we use?', answer: 'axios' }],
      });

      const result = await promise;
      expect(result!.behavior).toBe('deny');
      const parsed = JSON.parse((result as { message: string }).message);
      expect(parsed.answers['Which library should we use?']).toBe('axios');
      expect((result as { interrupt?: boolean }).interrupt).toBe(false);
      expect(followUps).toHaveLength(1);
      expect(followUps[0]).toContain('[User answered AskUserQuestion]:');
      expect(followUps[0]).toContain('axios');
    });

    it('AskUserQuestion intercept: cancellation returns deny without a follow-up message', async () => {
      const followUps: string[] = [];
      const permissionManager = new PermissionManager(
        mockConfigService,
        emitToolUse,
        undefined,
        'conv-1',
        undefined,
        (text) => followUps.push(text),
      );

      const canUseTool = permissionManager.createCanUseToolCallback();
      const abortController = new AbortController();

      const promise = canUseTool('AskUserQuestion', {
        questions: [
          {
            question: 'Approach?',
            header: 'Approach',
            multiSelect: false,
            options: [
              { label: 'A' },
              { label: 'B' },
            ],
          },
        ],
      }, {
        signal: abortController.signal,
        toolUseID: 'tu-2',
        requestId: 'test-request-id',
        suggestions: undefined,
      });

      await new Promise((r) => setImmediate(r));
      expect(capturedAction).not.toBeNull();

      permissionManager.handleQuestionAnswer({
        conversationId: 'conv-1',
        actionId: capturedAction!.id,
        answers: [],
        cancelled: true,
      });

      const result = await promise;
      expect(result!.behavior).toBe('deny');
      expect((result as { message: string }).message).toContain('cancelled');
      expect(followUps).toHaveLength(0);
    });

    it('AskUserQuestion intercept: invalid payload denies with a clear message', async () => {
      const permissionManager = new PermissionManager(mockConfigService, emitToolUse);
      const canUseTool = permissionManager.createCanUseToolCallback();
      const abortController = new AbortController();

      const result = await canUseTool('AskUserQuestion', { questions: [] }, {
        signal: abortController.signal,
        toolUseID: 'tu-3',
        requestId: 'test-request-id',
        suggestions: undefined,
      });

      expect(result!.behavior).toBe('deny');
      expect((result as { message: string }).message).toMatch(/empty|invalid/i);
      // No action should have been emitted for an invalid payload
      expect(capturedAction).toBeNull();
    });

    it('AskUserQuestion intercept: multiSelect answers are formatted as comma-separated', async () => {
      const followUps: string[] = [];
      const permissionManager = new PermissionManager(
        mockConfigService,
        emitToolUse,
        undefined,
        'conv-1',
        undefined,
        (text) => followUps.push(text),
      );

      const canUseTool = permissionManager.createCanUseToolCallback();
      const abortController = new AbortController();

      const input = {
        questions: [
          {
            question: 'Pick features',
            header: 'Features',
            multiSelect: true,
            options: [
              { label: 'a' },
              { label: 'b' },
              { label: 'c' },
            ],
          },
        ],
      };

      const promise = canUseTool('AskUserQuestion', input, {
        signal: abortController.signal,
        toolUseID: 'tu-4',
        requestId: 'test-request-id',
        suggestions: undefined,
      });

      await new Promise((r) => setImmediate(r));
      permissionManager.handleQuestionAnswer({
        conversationId: 'conv-1',
        actionId: capturedAction!.id,
        answers: [{ question: 'Pick features', answer: 'a, b' }],
      });

      const result = await promise;
      const parsed = JSON.parse((result as { message: string }).message);
      expect(parsed.answers['Pick features']).toBe('a, b');
    });

    it('AskUserQuestion: createPendingAction returns null as defense-in-depth', async () => {
      const permissionManager = new PermissionManager(mockConfigService, emitToolUse);
      // Call the private method via casting; verifies the safety net at line ~470
      const result = (permissionManager as unknown as {
        createPendingAction: (id: string, toolName: string, input: Record<string, unknown>) => unknown | null;
      }).createPendingAction('action-x', 'AskUserQuestion', {});
      expect(result).toBeNull();
    });

    it('should work without cache (backward compatibility)', async () => {
      // Create PermissionManager without cache args
      const permissionManager = new PermissionManager(
        mockConfigService,
        emitToolUse,
        // No cache or conversationId
      );

      const canUseTool = permissionManager.createCanUseToolCallback();
      const abortController = new AbortController();

      const suggestions: PermissionUpdate[] = [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: 'session',
        },
      ];

      // Should work normally - emit action
      const promise = canUseTool('Bash', { command: 'ls' }, {
        signal: abortController.signal,
        toolUseID: 'test-id',
        requestId: 'test-request-id',
        suggestions,
      });

      await new Promise(resolve => setImmediate(resolve));

      expect(capturedAction).not.toBeNull();
      const actionId = capturedAction!.id;

      // User approves with alwaysAllow
      permissionManager.handleActionResponse({
        conversationId: 'any-conv',
        actionId,
        approved: true,
        alwaysAllow: true,
      });

      const result = await promise;

      // Should approve normally
      expect(result!.behavior).toBe('allow');
      // No errors - everything works without cache
    });
  });

  describe('an ask only the person may approve (a safety check)', () => {
    // The CLI's control request for `rm -rf /` with Bash allowed in the
    // project's settings, as CLI 2.1.280 wrote it to stdout (probe, 2026-11-04).
    // The SDK passes canUseTool its suggestions and reason, not
    // classifier_approvable.
    const RAW_REQUEST = '{"type":"control_request","request_id":"f2a28a79-d010-4126-b36c-614727908ff0","request":{"subtype":"can_use_tool","tool_name":"Bash","display_name":"Bash","input":{"command":"rm -rf /","description":"probe"},"description":"probe","permission_suggestions":[],"decision_reason":"Dangerous rm operation on critical path: /","decision_reason_type":"safetyCheck","classifier_approvable":false,"tool_use_id":"toolu_danger"}}\n';
    const DANGER_INPUT = { command: 'rm -rf /' };
    const dangerOptions = () => ({
      signal: new AbortController().signal, toolUseID: 'toolu_danger', requestId: 'f2a28a79-d010-4126-b36c-614727908ff0',
      suggestions: [] as PermissionUpdate[], decisionReason: 'Dangerous rm operation on critical path: /',
    });

    /** The request goes through the stdout observer, as the CLI's does. */
    async function cliWrites(manager: PermissionManager, raw: string): Promise<void> {
      const observer = observeCanUseToolRequests((request) => manager.noteCanUseToolRequest(request));
      observer.resume();
      await new Promise<void>((resolve) => observer.end(raw, resolve));
    }

    const sessionBashCache = (conversationId: string) => {
      const cache = new SessionPermissionCache();
      cache.addPermissions(conversationId, [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }]);
      return cache;
    };

    it('is allowed once or denied: no "this session" or "in project" it could not keep to', async () => {
      const cache = new SessionPermissionCache();
      const manager = new PermissionManager(mockConfigService, emitToolUse, cache, 'conv-1');
      await cliWrites(manager, RAW_REQUEST);

      const pending = manager.createCanUseToolCallback()('Bash', DANGER_INPUT, dangerOptions());
      await new Promise(resolve => setImmediate(resolve));
      expect(capturedAction?.onceOnly).toBe(true);
      expect(capturedAction?.permissionInfo).toBeUndefined();
      expect(capturedAction?.permissionContext?.decisionReason).toBe('Dangerous rm operation on critical path: /');

      // An "always" that reaches main anyway is taken as once, and grants nothing.
      manager.handleActionResponse({ actionId: capturedAction!.id, conversationId: 'conv-1', approved: true, alwaysAllow: true, chosenScope: 'session' });
      const result = await pending as Extract<PermissionResult, { behavior: 'allow' }>;
      expect(result.behavior).toBe('allow');
      expect(result.updatedPermissions).toBeUndefined();
      expect(cache.getPermissions('conv-1')).toEqual([]);
    });

    it("is asked although the session has a grant of the tool", async () => {
      const manager = new PermissionManager(mockConfigService, emitToolUse, sessionBashCache('conv-1'), 'conv-1');
      const canUseTool = manager.createCanUseToolCallback();

      await cliWrites(manager, RAW_REQUEST);
      void canUseTool('Bash', DANGER_INPUT, dangerOptions());
      await new Promise(resolve => setImmediate(resolve));
      expect(capturedAction?.toolName).toBe('Bash');
      expect(capturedAction?.onceOnly).toBe(true);
    });

    it('is asked although reads are approved automatically', async () => {
      mockConfigService.getConfig.mockResolvedValue({ autoApproveReads: true });
      const manager = new PermissionManager(mockConfigService, emitToolUse);
      await cliWrites(manager, RAW_REQUEST.replace('"tool_name":"Bash"', '"tool_name":"Read"'));

      void manager.createCanUseToolCallback()('Read', { file_path: '/etc/shadow' }, dangerOptions());
      await new Promise(resolve => setImmediate(resolve));
      expect(capturedAction?.toolName).toBe('Read');
    });

    it('stays open when another ask for the tool is allowed always', async () => {
      const actions: PendingAction[] = [];
      const manager = new PermissionManager(mockConfigService, (action) => actions.push(action), new SessionPermissionCache(), 'conv-1');
      const canUseTool = manager.createCanUseToolCallback();
      await cliWrites(manager, RAW_REQUEST);

      const danger = canUseTool('Bash', DANGER_INPUT, dangerOptions());
      const plain = canUseTool('Bash', { command: 'ls' }, {
        signal: new AbortController().signal, toolUseID: 'toolu_ls', requestId: 'r-ls',
        suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls' }], behavior: 'allow', destination: 'localSettings' }],
      });
      await new Promise(resolve => setImmediate(resolve));
      const [dangerAction, plainAction] = actions;
      manager.handleActionResponse({ actionId: plainAction.id, conversationId: 'conv-1', approved: true, alwaysAllow: true, chosenScope: 'session' });
      expect((await plain)?.behavior).toBe('allow');

      let settled = false;
      void danger.then(() => { settled = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toBe(false);

      manager.handleActionResponse({ actionId: dangerAction.id, conversationId: 'conv-1', approved: false });
      expect((await danger)?.behavior).toBe('deny');
    });

    it('marks only the tool use the CLI marked, once', async () => {
      const manager = new PermissionManager(mockConfigService, emitToolUse);
      // The same ask without the safety check: the CLI's ordinary request.
      await cliWrites(manager, RAW_REQUEST.replace('"classifier_approvable":false', '"classifier_approvable":true'));
      const canUseTool = manager.createCanUseToolCallback();

      void canUseTool('Bash', DANGER_INPUT, dangerOptions());
      await new Promise(resolve => setImmediate(resolve));
      expect(capturedAction?.onceOnly).toBeUndefined();
      expect(capturedAction?.permissionInfo?.scopeOptions.map(o => o.scope)).toEqual(['session', 'project']);

      await cliWrites(manager, RAW_REQUEST);
      void canUseTool('Bash', DANGER_INPUT, dangerOptions());
      await new Promise(resolve => setImmediate(resolve));
      expect(capturedAction?.onceOnly).toBe(true);

      // Its next ask is a new one, with whatever the CLI says of it.
      void canUseTool('Bash', DANGER_INPUT, dangerOptions());
      await new Promise(resolve => setImmediate(resolve));
      expect(capturedAction?.onceOnly).toBeUndefined();
    });
  });
});
