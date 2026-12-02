/**
 * The download progress dictation shows in the input: only for the model its
 * own transcription waits on, and gone once the download is complete.
 *
 * Reported: "why app on :0 keep showing "downloading speech model..."?" — a
 * download not started by the input (direct calls, in testing) set the
 * progress, and nothing but the input's own dictation ever cleared it.
 */

import { mount } from '@vue/test-utils';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { defineComponent } from 'vue';

import type { ModelDownloadProgress } from '@shared/speech';

import { useSpeechInput } from '../useSpeechInput';

let progress: (p: ModelDownloadProgress) => void = () => {};

beforeEach(() => {
  (window as unknown as { electron: unknown }).electron = {
    speech: {
      onModelProgress: vi.fn((callback: (p: ModelDownloadProgress) => void) => {
        progress = callback;
        return () => {};
      }),
    },
  };
});

function speechInput() {
  let speech!: ReturnType<typeof useSpeechInput>;
  mount(defineComponent({ setup: () => { speech = useSpeechInput(); return () => null; } }));
  return speech;
}

const MB = 1024 * 1024;

describe('the download progress dictation shows', () => {
  it('ignores a download its own transcription is not waiting on', () => {
    const speech = speechInput();
    progress({ model: 'base', receivedBytes: 10 * MB, totalBytes: 142 * MB });
    expect(speech.downloadProgress.value).toBeNull();
  });

  it('shows the download its transcription waits on, until it is complete', () => {
    const speech = speechInput();
    speech.phase.value = 'transcribing';

    progress({ model: 'base', receivedBytes: 10 * MB, totalBytes: 142 * MB });
    expect(speech.downloadProgress.value?.receivedBytes).toBe(10 * MB);

    progress({ model: 'base', receivedBytes: 142 * MB, totalBytes: 142 * MB });
    expect(speech.downloadProgress.value).toBeNull();
  });
});
