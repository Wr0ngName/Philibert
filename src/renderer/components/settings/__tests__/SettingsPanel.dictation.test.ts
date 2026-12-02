/**
 * Dictation in Settings: the language picked by its name, and only the
 * models that fit it — every model once the advanced settings are shown.
 *
 * Asked for: "dictation should not show all models, but only a subset that
 * fit well with the user's settings (and also be more user friendly for
 * selecting a language, instead of asking every user to know the accepted
 * code for the input)".
 *
 * The dialog is real; only the preload API is faked (support/settings-boundary).
 */

import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { DEFAULT_CONFIG } from '@shared/types';

import { useSettingsStore } from '../../../stores/settings';

import { fakeElectron, mountSettings } from './support/settings-boundary';

const configApi = { set: vi.fn() };

type Panel = ReturnType<typeof mountSettings>;
let wrapper: Panel | null = null;

const language = (panel: Panel) => panel.find<HTMLSelectElement>('#speech-language');
const models = (panel: Panel) => panel.findAll('.speech-model').map((b) => b.find('.font-medium').text());
const chosenModel = (panel: Panel) => panel.findAll('.speech-model').find((b) => b.classes().some((c) => c.includes('primary')))?.find('.font-medium').text();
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
  configApi.set.mockResolvedValue(undefined);
  fakeElectron({ config: configApi, speech: { getAvailability: vi.fn().mockResolvedValue({ available: true, downloadedModels: [] }) } });
  useSettingsStore().config = { ...DEFAULT_CONFIG, speechEnabled: true, speechLanguage: 'fr', speechModel: 'base' };
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.unstubAllGlobals();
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

  it('offers only the models that fit the language, one per size', async () => {
    const panel = await open();
    expect(models(panel)).toEqual(['Tiny', 'Base', 'Small']);
    expect(chosenModel(panel)).toBe('Base');

    // English: the English-only models, more accurate at the same size —
    // the one chosen follows, at its size.
    await language(panel).setValue('en');
    await flushPromises();
    expect(models(panel)).toEqual(['Tiny', 'Base', 'Small']);
    await save(panel);
    expect(saved()).toMatchObject({ speechLanguage: 'en', speechModel: 'base.en' });
  });

  it('offers every model once the advanced settings are shown, and leaves the pick alone', async () => {
    useSettingsStore().config = { ...useSettingsStore().config, advancedSettings: true };
    const panel = await open();
    expect(models(panel)).toEqual([
      'Tiny (English)', 'Tiny (multilingual)', 'Base (English)', 'Base (multilingual)', 'Small (English)', 'Small (multilingual)',
    ]);
    await language(panel).setValue('de');
    await save(panel);
    expect(saved()).toMatchObject({ speechLanguage: 'de', speechModel: 'base' });
  });

  it("starts in the computer's language, with the model that fits it, when turned on for the first time", async () => {
    vi.stubGlobal('navigator', { ...navigator, language: 'pt-BR' });
    useSettingsStore().config = { ...DEFAULT_CONFIG };
    const panel = await open();

    await microphone(panel).trigger('click');
    await flushPromises();
    expect(language(panel).element.value).toBe('pt');
    expect(models(panel)).toEqual(['Tiny', 'Base', 'Small']);
    await save(panel);
    expect(saved()).toMatchObject({ speechEnabled: true, speechLanguage: 'pt', speechModel: 'base' });
  });

  it('keeps a language set by hand before this list, as typed', async () => {
    useSettingsStore().config = { ...useSettingsStore().config, speechLanguage: 'xx' };
    const panel = await open();
    expect(language(panel).element.value).toBe('xx');
  });
});
