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

import { DEFAULT_CONFIG, type AppConfig, type ModelInfo } from '@shared/types';

import { useSettingsStore } from '../../../stores/settings';
import ModelSelector from '../ModelSelector.vue';

const MODELS: ModelInfo[] = [
  { value: 'opus', displayName: 'Opus', description: 'Most capable', supportedEffortLevels: ['low', 'medium', 'high'] } as ModelInfo,
  { value: 'claude-opus-5-6', displayName: 'Claude Opus 5.6', supportsThinkingOff: false },
  { value: 'claude-opus-5', displayName: 'Claude Opus 5', supportsThinkingOff: true },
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

async function openMenu(advancedSettings: boolean, config: Partial<AppConfig> = {}) {
  useSettingsStore().config = { ...DEFAULT_CONFIG, ...config, advancedSettings };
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

  const thinkingSwitch = (menu: Awaited<ReturnType<typeof openMenu>>) =>
    menu.findAll('button').find((button) => button.text().includes('Extended Thinking'))!;

  it('locks the thinking switch, and says why, on a model that always thinks', async () => {
    const menu = await openMenu(true, { selectedModel: 'claude-opus-5-6', thinkingMode: 'disabled' });
    const toggle = thinkingSwitch(menu);

    expect(toggle.attributes('disabled')).toBeDefined();
    expect(toggle.text()).toContain("Always on — this model can't turn it off");
    expect(toggle.text()).not.toContain('saves tokens');

    await toggle.trigger('click');
    expect(useSettingsStore().thinkingMode).toBe('disabled');
  });

  it('leaves the thinking switch to the user on a model that can go without', async () => {
    const menu = await openMenu(true, { selectedModel: 'claude-opus-5', thinkingMode: 'disabled' });
    const toggle = thinkingSwitch(menu);

    expect(toggle.attributes('disabled')).toBeUndefined();
    expect(toggle.text()).toContain('Disabled — saves tokens');

    await toggle.trigger('click');
    await flushPromises();
    expect(useSettingsStore().thinkingMode).toBe('auto');
  });
});
