// @vitest-environment node

/**
 * Which listed folders Claude Code keeps read-only for sandboxed commands,
 * on a real file system.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { foldersKeptReadOnly } from '../protectedFolders';

vi.mock('../../../utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

let home: string;
let config: string;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-protected-')));
  config = path.join(home, '.claude');
  fs.mkdirSync(path.join(config, 'projects', '-work', 'memory'), { recursive: true });
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const kept = (folders: string[], configDir = config) => foldersKeptReadOnly(folders, configDir, home);

describe('the listed folders Claude Code keeps read-only', () => {
  it('are its own ones and what is inside them, as they were typed', () => {
    const memory = path.join(config, 'projects', '-work', 'memory');
    expect(kept([memory, '~/.claude/projects', '~/.claude/skills/', '~/.npm'])).toEqual([memory, '~/.claude/projects', '~/.claude/skills/']);
  });

  it('are not the others in its config folder, nor names that only start the same', () => {
    expect(kept(['~/.claude', '~/.claude/plans', '~/.claude/projects-old', '~/projects', '~'])).toEqual([]);
  });

  it('are found through a symbolic link', () => {
    fs.symlinkSync(path.join(config, 'projects'), path.join(home, 'link'));
    expect(kept(['~/link/-work/memory'])).toEqual(['~/link/-work/memory']);
  });

  it('are looked for in the config folder in use', () => {
    const elsewhere = path.join(home, 'claude-config');
    expect(kept([path.join(elsewhere, 'projects'), '~/.claude/projects'], elsewhere)).toEqual([path.join(elsewhere, 'projects')]);
  });

  it('are none among lines that are not paths, or what is not a list', () => {
    expect(kept(['.claude/projects', 'projects'])).toEqual([]);
    expect(foldersKeptReadOnly('~/.claude/projects', config, home)).toEqual([]);
    expect(foldersKeptReadOnly([3, null], config, home)).toEqual([]);
  });
});
