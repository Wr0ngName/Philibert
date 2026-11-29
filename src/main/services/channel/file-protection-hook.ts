/**
 * Channel mode's file protection: Claude Code's PreToolUse command hook for
 * its file-writing tools, run as a script of its own (out/file-protection-hook.cjs,
 * shipped beside channel-server.cjs). The SDK sessions run the same check
 * in the main process (allowedFolders.fileProtectionHook).
 *
 * Claude Code hands the call on stdin, as JSON; the folders Claude may
 * change come in PHILIBERT_ALLOWED_FOLDERS, a JSON list of canonical paths
 * the app worked out when it started the session. A write outside them, or
 * one that cannot be looked at, answers "ask": Claude Code asks the user
 * (measured on CLI 2.1.332, a command hook in the flag settings with an
 * allow rule for Write in force). Inside, it answers nothing.
 *
 * Run as: node file-protection-hook.cjs
 */

import { ASK_OUTSIDE_FOLDERS, protectionVerdict } from '../claude/file-protection';

/** The hook's answer for one call, as Claude Code reads it on stdout: '' for none. */
export function answer(stdin: string, foldersJson: string | undefined): string {
  try {
    const call = JSON.parse(stdin) as { tool_name?: string; tool_input?: unknown; cwd?: string };
    const folders = JSON.parse(foldersJson ?? '[]') as unknown;
    if (!Array.isArray(folders) || typeof call.cwd !== 'string') return JSON.stringify(ASK_OUTSIDE_FOLDERS);
    const verdict = protectionVerdict(call.tool_name ?? '', call.tool_input, call.cwd, folders.filter((f): f is string => typeof f === 'string'));
    return verdict === 'ask' ? JSON.stringify(ASK_OUTSIDE_FOLDERS) : '';
  } catch {
    // Not knowing, it lets nothing through unasked.
    return JSON.stringify(ASK_OUTSIDE_FOLDERS);
  }
}

if (require.main === module) {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (stdin += chunk));
  process.stdin.on('end', () => process.stdout.write(answer(stdin, process.env.PHILIBERT_ALLOWED_FOLDERS)));
}
