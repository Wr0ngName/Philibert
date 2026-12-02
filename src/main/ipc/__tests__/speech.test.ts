/**
 * Dictation's transcription handler: it transcribes with the model variant
 * that fits the language, whatever was saved.
 *
 * Asked: "IT SELECTS, DOWNLOADS AND USE THE RELEVANT MODEL??? BEHIND THE
 * SCENES, PROPERLY MAPPED???" Settings hides the model with the advanced
 * settings off, so a dictation set up before it — the English-only default
 * with the language detected — could not be put right by hand. Measured in
 * the app: French with `tiny.en` saved downloaded and ran `ggml-tiny.bin`.
 *
 * The handler is real; SpeechService.transcribe, which downloads a model
 * and runs the whisper binary, is observed and answered here.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => unknown>() }));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
  BrowserWindow: vi.fn(),
  app: { getPath: () => '/user-data', getAppPath: () => '/app', getVersion: () => '0.0.0' },
}));

vi.mock('../../utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { IPC_CHANNELS } from '../../../shared/types';
import { setupSpeechIPC } from '../speech';

const WAV = new ArrayBuffer(64);

function transcribeWith() {
  const service = setupSpeechIPC(() => null);
  const transcribe = vi.spyOn(service, 'transcribe').mockResolvedValue({ text: 'ok', durationMs: 1 });
  const ask = (model: string, language: string) => handlers.get(IPC_CHANNELS.SPEECH_TRANSCRIBE)!({}, WAV, model, language);
  return { transcribe, ask };
}

beforeEach(() => {
  handlers.clear();
});

describe('transcribing a dictation', () => {
  it('uses the multilingual model of the size saved for a language other than English', async () => {
    const { transcribe, ask } = transcribeWith();
    await ask('base.en', 'fr');
    expect(transcribe).toHaveBeenCalledWith(expect.any(Buffer), { model: 'base', language: 'fr' });
  });

  it('uses the multilingual model when the language is detected', async () => {
    const { transcribe, ask } = transcribeWith();
    await ask('base.en', 'auto');
    expect(transcribe).toHaveBeenCalledWith(expect.any(Buffer), { model: 'base', language: 'auto' });
  });

  it('uses the English-only model of the size saved for English', async () => {
    const { transcribe, ask } = transcribeWith();
    await ask('small', 'en');
    expect(transcribe).toHaveBeenCalledWith(expect.any(Buffer), { model: 'small.en', language: 'en' });
  });

  it('keeps a model that already fits', async () => {
    const { transcribe, ask } = transcribeWith();
    await ask('tiny', 'de');
    expect(transcribe).toHaveBeenCalledWith(expect.any(Buffer), { model: 'tiny', language: 'de' });
  });
});
