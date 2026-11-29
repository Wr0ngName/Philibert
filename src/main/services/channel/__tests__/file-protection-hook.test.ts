/**
 * Channel mode's file protection hook: what it answers Claude Code for one
 * call, given the folders the app worked out.
 */

import { describe, expect, it } from 'vitest';

import { ASK_OUTSIDE_FOLDERS } from '../../claude/file-protection';
import { answer } from '../file-protection-hook';

const ASK = JSON.stringify(ASK_OUTSIDE_FOLDERS);
const FOLDERS = JSON.stringify(['/work', '/srv/data']);
const call = (toolName: string, toolInput: object) => JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: '/work' });

describe("channel mode's file protection hook", () => {
  it('answers nothing for a write inside the folders', () => {
    expect(answer(call('Write', { file_path: '/srv/data/a.txt' }), FOLDERS)).toBe('');
    expect(answer(call('Edit', { file_path: 'src/a.ts' }), FOLDERS)).toBe('');
  });

  it('asks for a write outside them', () => {
    expect(answer(call('Write', { file_path: '/tmp/a.txt' }), FOLDERS)).toBe(ASK);
  });

  it('asks when it cannot tell: input or folders unreadable', () => {
    expect(answer('not json', FOLDERS)).toBe(ASK);
    expect(answer(call('Write', { file_path: '/work/a' }), undefined)).toBe(ASK);
    expect(answer(call('Write', { file_path: '/work/a' }), '{}')).toBe(ASK);
  });
});
