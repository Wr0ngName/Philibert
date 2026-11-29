/**
 * The folders Claude may change in a discussion: its own, the listed ones,
 * the ones added from an approval card, and those Claude Code keeps itself
 * in its settings files. Real temp folders; only the logger is faked.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { additionalFolders, allowedFolders, savedFolders } from '../allowedFolders';

let root: string;
let work: string;
let userSettings: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-allowed-folders-')));
  work = path.join(root, 'work');
  fs.mkdirSync(path.join(work, '.claude'), { recursive: true });
  userSettings = path.join(root, 'user-settings.json');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('allowedFolders', () => {
  it("takes the discussion's folder, the listed and added ones, and the ones Claude Code keeps, each once", () => {
    fs.writeFileSync(path.join(work, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { additionalDirectories: ['/srv/local'] } }));
    fs.writeFileSync(path.join(work, '.claude', 'settings.json'), JSON.stringify({ permissions: { additionalDirectories: ['/srv/shared'] } }));
    fs.writeFileSync(userSettings, JSON.stringify({ permissions: { additionalDirectories: ['/srv/user', '/srv/local'] } }));

    expect(allowedFolders({ workingDirectory: work, listed: ['/srv/listed', '~/notes'], added: ['/srv/added', work] }, userSettings)).toEqual([
      work, '/srv/listed', path.join(os.homedir(), 'notes'), '/srv/added', '/srv/local', '/srv/shared', '/srv/user',
    ]);
  });

  it("gives none of Claude Code's own when its settings cannot be read: writes there ask", () => {
    fs.writeFileSync(path.join(work, '.claude', 'settings.local.json'), '{ not json');

    expect(savedFolders(work, userSettings)).toEqual([]);
    expect(allowedFolders({ workingDirectory: work, listed: [], added: [] }, userSettings)).toEqual([work]);
  });
});

describe('additionalFolders', () => {
  it("is the listed and added ones, without the discussion's own folder", () => {
    expect(additionalFolders({ workingDirectory: work, listed: ['/srv/listed', work], added: ['/srv/added', '/srv/listed'] }))
      .toEqual(['/srv/listed', '/srv/added']);
  });
});
