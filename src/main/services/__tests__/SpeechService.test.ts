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

describe('downloading a model', () => {
  /** A response streaming `chunks` pieces of a model, the GGML magic first. */
  function modelResponse(chunks: number, size = 64, withLength = true): Response {
    const pieces = Array.from({ length: chunks }, (_, i) => {
      const piece = new Uint8Array(size);
      if (i === 0) new DataView(piece.buffer).setUint32(0, 0x67676d6c, true);
      return piece;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const piece of pieces) controller.enqueue(piece);
        controller.close();
      },
    });
    return new Response(body, { headers: withLength ? { 'content-length': String(chunks * size) } : {} });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Asked: "what happens if the user press dictate button while the model is
  // downloading? it's downloaded twice?" Measured in the app too: one
  // download, the transcription waiting for it.
  it('is downloaded once when asked for again while it downloads', async () => {
    const fetchModel = vi.fn(async () => modelResponse(10));
    vi.stubGlobal('fetch', fetchModel);
    const service = new SpeechService();

    const [prepared, dictated] = await Promise.all([service.ensureModel('base'), service.ensureModel('base')]);

    expect(fetchModel).toHaveBeenCalledTimes(1);
    expect(dictated).toBe(prepared);
    expect(onDisk()).toEqual(['ggml-base.bin']);
  });

  // One report a chunk was 24,473 messages for the 466 MB model. The clock
  // is the test's: 40 ms a chunk, whatever the machine's speed.
  it('reports its progress at most every tenth of a second, and always the last, complete', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => modelResponse(100)));
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 40));
    const reports: { receivedBytes: number; totalBytes: number | null }[] = [];
    try {
      await new SpeechService((progress) => reports.push(progress)).ensureModel('tiny');
    } finally {
      clock.mockRestore();
    }

    // 100 chunks 40 ms apart: one in three reported (at 120 ms), then the last.
    expect(reports).toHaveLength(Math.ceil(100 / 3) + 1);
    expect(reports.at(-1)).toEqual({ model: 'tiny', receivedBytes: 100 * 64, totalBytes: 100 * 64 });
  });

  it('reports the last as complete when the server gave no size', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => modelResponse(3, 64, false)));
    const reports: { receivedBytes: number; totalBytes: number | null }[] = [];
    await new SpeechService((progress) => reports.push(progress)).ensureModel('tiny');
    expect(reports.at(-1)).toEqual({ model: 'tiny', receivedBytes: 192, totalBytes: 192 });
  });
});
