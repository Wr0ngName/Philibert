/**
 * The model menu offers the model to everyone; its thinking, effort and
 * session-behaviour rows only once "Advanced settings" is on
 * (@shared/advanced-settings).
 *
 * The menu and its stores are real; only the preload API is faked.
 */

import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { DEFAULT_CONFIG, type ModelInfo } from '@shared/types';

import { useSettingsStore } from '../../../stores/settings';
import ModelSelector from '../ModelSelector.vue';

const MODELS: ModelInfo[] = [
  { value: 'opus', displayName: 'Opus', description: 'Most capable', supportedEffortLevels: ['low', 'medium', 'high'] } as ModelInfo,
];

let wrapper: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  (window as unknown as { electron: unknown }).electron = {
    platform: 'linux',
    claude: {
      getModels: vi.fn().mockResolvedValue(MODELS),
      onModelsChanged: vi.fn(() => () => {}),
    },
    config: { set: vi.fn().mockResolvedValue(undefined) },
  };
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

async function openMenu(advancedSettings: boolean) {
  useSettingsStore().config = { ...DEFAULT_CONFIG, advancedSettings };
  wrapper = mount(ModelSelector, { attachTo: document.body });
  await flushPromises();
  await wrapper.find('button').trigger('click');
  await flushPromises();
  return wrapper;
}

describe('the model menu', () => {
  it('offers the models, and no thinking, effort or session rows, while advanced settings are hidden', async () => {
    const menu = await openMenu(false);
    expect(menu.text()).toContain('Opus');
    expect(menu.text()).not.toContain('Extended Thinking');
    expect(menu.text()).not.toContain('Reasoning effort');
    expect(menu.text()).not.toContain('Session behaviour');
  });

  it('adds the thinking, effort and session rows once they are shown', async () => {
    const menu = await openMenu(true);
    expect(menu.text()).toContain('Opus');
    expect(menu.text()).toContain('Extended Thinking');
    expect(menu.text()).toContain('Reasoning effort');
    expect(menu.text()).toContain('Session behaviour');
  });
});
