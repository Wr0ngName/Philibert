/**
 * The download progress dictation shows in the input: only for the model it
 * uses or its own transcription waits on, and gone once the download is
 * complete.
 *
 * Reported: "why app on :0 keep showing "downloading speech model..."?" — a
 * download not started by the input (direct calls, in testing) set the
 * progress, and nothing but the input's own dictation ever cleared it. The
 * model dictation uses, downloaded on Save in Settings, shows.
 */

import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { defineComponent } from 'vue';

import type { ModelDownloadProgress } from '@shared/speech';
import { DEFAULT_CONFIG } from '@shared/types';

import { useSettingsStore } from '../../stores/settings';
import { useSpeechInput } from '../useSpeechInput';

let progress: (p: ModelDownloadProgress) => void = () => {};

beforeEach(() => {
  setActivePinia(createPinia());
  useSettingsStore().config = { ...DEFAULT_CONFIG, speechEnabled: true, speechModel: 'base', speechLanguage: 'fr' };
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
  it('ignores the download of a model dictation does not use', () => {
    const speech = speechInput();
    progress({ model: 'tiny', receivedBytes: 10 * MB, totalBytes: 75 * MB });
    expect(speech.downloadProgress.value).toBeNull();
  });

  it('shows the model dictation uses downloading, started on Save in Settings, until it is complete', () => {
    const speech = speechInput();
    progress({ model: 'base', receivedBytes: 10 * MB, totalBytes: 142 * MB });
    expect(speech.downloadProgress.value?.receivedBytes).toBe(10 * MB);
    progress({ model: 'base', receivedBytes: 142 * MB, totalBytes: 142 * MB });
    expect(speech.downloadProgress.value).toBeNull();
  });

  it('shows the download its transcription waits on, until it is complete', () => {
    const speech = speechInput();
    speech.phase.value = 'transcribing';
    useSettingsStore().config = { ...useSettingsStore().config, speechModel: 'small' };

    progress({ model: 'base', receivedBytes: 10 * MB, totalBytes: 142 * MB });
    expect(speech.downloadProgress.value?.receivedBytes).toBe(10 * MB);

    progress({ model: 'base', receivedBytes: 142 * MB, totalBytes: 142 * MB });
    expect(speech.downloadProgress.value).toBeNull();
  });
});
