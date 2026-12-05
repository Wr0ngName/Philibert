/**
 * Dictation in Settings: the language picked by its name, and the model
 * picked for it — every model offered once the advanced settings are shown.
 *
 * Asked for: "dictation should not show all models, but only a subset that
 * fit well with the user's settings (and also be more user friendly for
 * selecting a language, instead of asking every user to know the accepted
 * code for the input)"; then "the cards to select model should be hidden in
 * simple mode!! the best choice for standard user be made by default, with a
 * single line" pointing to the advanced settings.
 *
 * The dialog is real; only the preload API is faked (support/settings-boundary).
 */

import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { DEFAULT_CONFIG } from '@shared/types';

import { useSettingsStore } from '../../../stores/settings';
import { logger } from '../../../utils/logger';

import { fakeElectron, mountSettings } from './support/settings-boundary';

const configApi = { set: vi.fn() };
const removeModels = vi.fn().mockResolvedValue([]);
const prepareModel = vi.fn().mockResolvedValue(undefined);
let modelProgress: (p: { model: string; receivedBytes: number; totalBytes: number | null }) => void = () => {};

type Panel = ReturnType<typeof mountSettings>;
let wrapper: Panel | null = null;

const language = (panel: Panel) => panel.find<HTMLSelectElement>('#speech-language');
const models = (panel: Panel) => panel.findAll('.speech-model').map((b) => b.find('.font-medium').text().replace(/\s*·.*$/, ''));
const chosenModel = (panel: Panel) => panel.findAll('.speech-model').find((b) => b.classes().some((c) => c.includes('primary')))?.find('.font-medium').text().replace(/\s*·.*$/, '');
const microphone = (panel: Panel) => panel.find('[role="switch"][aria-label="Toggle microphone input"]');

async function open(): Promise<Panel> {
  wrapper = mountSettings();
  await flushPromises();
  const tab = wrapper.findAll('[role="tab"]').find((t) => t.text() === 'Discussions')!;
  await tab.trigger('click');
  await flushPromises();
  return wrapper;
}

async function save(panel: Panel): Promise<void> {
  await panel.findAll('button').find((b) => b.text() === 'Save Changes')!.trigger('click');
  await flushPromises();
}

const saved = () => Object.assign({}, ...configApi.set.mock.calls.map(([partial]) => partial as object));

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  removeModels.mockResolvedValue([]);
  prepareModel.mockResolvedValue(undefined);
  configApi.set.mockResolvedValue(undefined);
  fakeElectron({
    config: configApi,
    speech: {
      getAvailability: vi.fn().mockResolvedValue({ available: true, downloadedModels: ['base', 'tiny.en'], downloadedBytes: 220 * 1024 * 1024 }),
      removeModelsExcept: removeModels,
      prepareModel,
      onModelProgress: vi.fn((callback: typeof modelProgress) => { modelProgress = callback; return () => {}; }),
    },
  });
  useSettingsStore().config = { ...DEFAULT_CONFIG, speechEnabled: true, speechLanguage: 'fr', speechModel: 'base' };
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('dictation in Settings', () => {
  it('names the languages rather than asking for a code, detection first', async () => {
    const panel = await open();
    const options = language(panel).findAll('option');
    expect(options[0].text()).toBe('Detect automatically');
    expect(options.map((o) => o.text())).toContain('French');
    expect(options.map((o) => o.text())).toContain('Cantonese');
    // Every language whisper takes, and detection.
    expect(options).toHaveLength(101);
    expect(language(panel).element.value).toBe('fr');
  });

  it('picks the model for the language, offering none to choose, and says where to change it', async () => {
    const panel = await open();
    expect(models(panel)).toEqual([]);
    expect(panel.find('.speech-model-hint').text()).toContain('advanced settings');

    // English: the English-only model, more accurate at the same size.
    await language(panel).setValue('en');
    await flushPromises();
    await save(panel);
    expect(saved()).toMatchObject({ speechLanguage: 'en', speechModel: 'base.en' });
  });

  // Reported: "WHY THE FUCK SHOW MULTILINGUAL IF USER SELECTS ENGLISH, AND
  // BACKWARDS?!!!" — every model was offered, the variant that can never be
  // the right one for the language included.
  it('offers the sizes of the models that fit the language once the advanced settings are shown, never the other variant', async () => {
    useSettingsStore().config = { ...useSettingsStore().config, advancedSettings: true };
    const panel = await open();
    expect(panel.find('.speech-model-hint').exists()).toBe(false);
    expect(models(panel)).toEqual(['Tiny', 'Base', 'Small']);
    expect(chosenModel(panel)).toBe('Base');
    await panel.findAll('.speech-model').find((b) => b.text().startsWith('Small'))!.trigger('click');

    // English: the English-only ones, the size kept.
    await language(panel).setValue('en');
    await flushPromises();
    expect(models(panel)).toEqual(['Tiny', 'Base', 'Small']);
    expect(chosenModel(panel)).toBe('Small');
    await save(panel);
    expect(saved()).toMatchObject({ speechLanguage: 'en', speechModel: 'small.en' });
  });

  it("starts in the computer's language, with the model that fits it, when turned on for the first time", async () => {
    vi.stubGlobal('navigator', { ...navigator, language: 'pt-BR' });
    useSettingsStore().config = { ...DEFAULT_CONFIG };
    const panel = await open();

    await microphone(panel).trigger('click');
    await flushPromises();
    expect(language(panel).element.value).toBe('pt');
    await save(panel);
    expect(saved()).toMatchObject({ speechEnabled: true, speechLanguage: 'pt', speechModel: 'base' });
  });

  // Asked: "if disabling dictation or switching model, previous model is
  // removed or not?" It was not; each one stayed, 75 to 466 MB.
  describe('the downloaded models', () => {
    // In the app it said nothing: read once, at start, before any was downloaded.
    it('reads what they take again at each opening', async () => {
      const availability = (window as unknown as { electron: { speech: { getAvailability: ReturnType<typeof vi.fn> } } }).electron.speech.getAvailability;
      availability.mockResolvedValue({ available: true, downloadedModels: [], downloadedBytes: 0 });
      const panel = mountSettings(false);
      wrapper = panel;
      await flushPromises();
      availability.mockResolvedValue({ available: true, downloadedModels: ['base'], downloadedBytes: 142 * 1024 * 1024 });
      await panel.setProps({ open: true });
      await flushPromises();
      await panel.findAll('[role="tab"]').find((t) => t.text() === 'Discussions')!.trigger('click');
      await flushPromises();
      expect(panel.find('.speech-downloaded').text()).toBe('Downloaded now: 142 MB.');
    });

    it('says what they take, and that a change deletes them', async () => {
      const panel = await open();
      expect(panel.find('.speech-downloaded').text()).toBe('Downloaded now: 220 MB.');
      expect(panel.text()).toContain('turning dictation off or changing the model deletes it');
    });

    it('keeps only the model dictation uses when saved', async () => {
      const panel = await open();
      await language(panel).setValue('en');
      await save(panel);
      expect(removeModels).toHaveBeenCalledWith(['base.en']);
    });

    it('keeps none when dictation is turned off', async () => {
      const panel = await open();
      await microphone(panel).trigger('click');
      await flushPromises();
      await save(panel);
      expect(removeModels).toHaveBeenCalledWith([]);
    });

    it('keeps the multilingual one for a dictation set up before the language picker, as transcribing uses it', async () => {
      useSettingsStore().config = { ...DEFAULT_CONFIG, speechEnabled: true, speechModel: 'base.en', speechLanguage: 'auto' };
      const panel = await open();
      await save(panel);
      expect(removeModels).toHaveBeenCalledWith(['base']);
    });
  });

  // Asked for: the model downloaded when it is picked, not at the first
  // dictation, which had to wait for it.
  describe('the model dictation uses, downloaded on Save', () => {
    it('is downloaded when it is not yet, its progress shown, then what is downloaded', async () => {
      const panel = await open();
      await language(panel).setValue('en');
      await save(panel);
      expect(prepareModel).toHaveBeenCalledWith('base.en');

      modelProgress({ model: 'base.en', receivedBytes: 40 * 1024 * 1024, totalBytes: 142 * 1024 * 1024 });
      await flushPromises();
      expect(panel.find('.speech-downloading').text()).toBe('Downloading the model: 40 MB of 142 MB…');
      // Another model's download is not this one's.
      modelProgress({ model: 'tiny', receivedBytes: 1, totalBytes: 2 });
      await flushPromises();
      expect(panel.find('.speech-downloading').text()).toContain('40 MB');
    });

    it('is not downloaded again when it is already', async () => {
      const panel = await open();
      await save(panel);
      expect(prepareModel).not.toHaveBeenCalled();
    });

    it('is not downloaded with dictation off', async () => {
      const panel = await open();
      await microphone(panel).trigger('click');
      await save(panel);
      expect(prepareModel).not.toHaveBeenCalled();
    });

    it('says why when it could not be, and that dictating tries again', async () => {
      prepareModel.mockRejectedValue(new Error('Downloading the speech model failed: HTTP 503'));
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const panel = await open();
      await language(panel).setValue('en');
      await save(panel);
      await flushPromises();
      expect(panel.find('.speech-download-error').text()).toBe('Downloading the speech model failed: HTTP 503. Dictating will try again.');
      expect(warn).toHaveBeenCalledExactlyOnceWith('Could not download the speech model ahead of use', {
        model: 'base.en',
        error: new Error('Downloading the speech model failed: HTTP 503'),
      });
    });
  });

  it('keeps a language set by hand before this list, as typed', async () => {
    useSettingsStore().config = { ...useSettingsStore().config, speechLanguage: 'xx' };
    const panel = await open();
    expect(language(panel).element.value).toBe('xx');
  });
});
