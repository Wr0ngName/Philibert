// @vitest-environment node
/**
 * The update feeds the release job writes (scripts/update-feed.mjs), as
 * electron-updater reads them: its own parser.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseUpdateInfo } from 'electron-updater/out/providers/Provider';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { updateFeed } from '../../../scripts/update-feed.mjs';

const SCRIPT = path.resolve(__dirname, '../../../scripts/update-feed.mjs');
const RELEASED = new Date('2026-12-07T10:11:12.345Z');

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-update-feed-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function packaged(name: string, content: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

function read(feed: string) {
  return parseUpdateInfo(feed, 'latest.yml', new URL('https://example.test/latest.yml'));
}

const base64 = (content: string) => createHash('sha512').update(content).digest('base64');

describe('the Windows feed', () => {
  it('names the installer as uploaded, spaces as dashes, with its base64 sha512 and size', () => {
    const exe = packaged('Philibert Setup 0.32.8.exe', 'the installer');

    expect(read(updateFeed('0.32.8', [exe], RELEASED))).toEqual({
      version: '0.32.8',
      files: [{ url: 'Philibert-Setup-0.32.8.exe', sha512: base64('the installer'), size: 13 }],
      path: 'Philibert-Setup-0.32.8.exe',
      sha512: base64('the installer'),
      releaseDate: '2026-12-07T10:11:12Z',
    });
  });
});

describe('the Linux feed', () => {
  it('lists the .deb then the .rpm, the older single-file form naming the .deb', () => {
    const deb = packaged('philibert_0.32.8_amd64.deb', 'deb');
    const rpm = packaged('philibert-0.32.8-1.x86_64.rpm', 'rpm');

    const feed = read(updateFeed('0.32.8', [deb, rpm], RELEASED));

    expect(feed.files).toEqual([
      { url: 'philibert_0.32.8_amd64.deb', sha512: base64('deb'), size: 3 },
      { url: 'philibert-0.32.8-1.x86_64.rpm', sha512: base64('rpm'), size: 3 },
    ]);
    expect(feed.path).toBe('philibert_0.32.8_amd64.deb');
    expect(feed.sha512).toBe(base64('deb'));
  });
});

describe('run by the release job', () => {
  it('writes the feed, followed by what the job appends', () => {
    const exe = packaged('Philibert Setup 0.32.8.exe', 'the installer');

    const feed = execFileSync('node', [SCRIPT, '0.32.8', exe], { encoding: 'utf8' });

    expect(read(`${feed}releaseNotes: |-\n  - A fix.\n`)).toMatchObject({
      version: '0.32.8',
      path: 'Philibert-Setup-0.32.8.exe',
      sha512: base64('the installer'),
      releaseNotes: '- A fix.',
    });
  });

  it('fails with no file, writing nothing', () => {
    expect(() => execFileSync('node', [SCRIPT, '0.32.8'], { encoding: 'utf8', stdio: 'pipe' }))
      .toThrow(/update-feed: No file to update to/);
  });
});
