/**
 * The downloaded whisper models: what they take on disk, and only the one
 * dictation uses kept.
 *
 * Asked: "if disabling dictation or switching model, previous model is
 * removed or not?" — it was not: every model downloaded stayed, 75 to 466 MB
 * each. Run against a real folder; only Electron's paths and the bundled
 * binary's place are given.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { userData } = vi.hoisted(() => ({ userData: { dir: '' } }));

vi.mock('electron', () => ({ app: { getPath: () => userData.dir } }));
vi.mock('../../utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../utils/resourcePaths', () => ({ WhisperPaths: { findBundledBinary: () => '/opt/whisper-cli' } }));

import { SpeechService } from '../SpeechService';

/** A model file as downloaded: the GGML magic, little-endian, then weights. */
function model(name: string, size = 1024): void {
  const bytes = Buffer.alloc(size);
  bytes.writeUInt32LE(0x67676d6c, 0);
  fs.writeFileSync(path.join(userData.dir, 'whisper-models', name), bytes);
}

const onDisk = () => fs.readdirSync(path.join(userData.dir, 'whisper-models')).sort();

beforeEach(() => {
  userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-speech-'));
  fs.mkdirSync(path.join(userData.dir, 'whisper-models'));
});

afterEach(() => {
  fs.rmSync(userData.dir, { recursive: true, force: true });
});

describe('the downloaded models', () => {
  it('says which are downloaded and what they take together', async () => {
    model('ggml-tiny.bin', 1000);
    model('ggml-base.en.bin', 2000);
    const availability = await new SpeechService().getAvailability();
    expect(availability.downloadedModels.sort()).toEqual(['base.en', 'tiny']);
    expect(availability.downloadedBytes).toBe(3000);
  });

  it('keeps only the one dictation uses, and what an interrupted download left goes too', async () => {
    model('ggml-tiny.bin');
    model('ggml-base.bin');
    model('ggml-small.en.bin');
    fs.writeFileSync(path.join(userData.dir, 'whisper-models', 'ggml-small.bin.4242.partial'), 'half');
    fs.writeFileSync(path.join(userData.dir, 'whisper-models', 'notes.txt'), 'not ours');

    const removed = await new SpeechService().removeModelsExcept(['base']);

    expect(removed.sort()).toEqual(['small.en', 'tiny']);
    expect(onDisk()).toEqual(['ggml-base.bin', 'notes.txt']);
  });

  it('keeps none with dictation off', async () => {
    model('ggml-base.en.bin');
    await new SpeechService().removeModelsExcept([]);
    expect(onDisk()).toEqual([]);
  });

  it('does nothing when no model was ever downloaded', async () => {
    fs.rmSync(path.join(userData.dir, 'whisper-models'), { recursive: true });
    expect(await new SpeechService().removeModelsExcept([])).toEqual([]);
  });
});
