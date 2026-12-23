/**
 * Where the model menu's submenus open, in a real browser with the app's own
 * styles: happy-dom lays nothing out, so it cannot see one leave the window.
 *
 * Seen in the app at its minimum size, 800 × 600: they always opened on the
 * menu's left, where the window had no room for them, and were cut off.
 *
 * Run with `npm run test:browser`.
 */

import '../../../assets/styles/main.css';

import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';

import { EFFORT_LEVELS } from '@shared/effort';
import { DEFAULT_CONFIG, type ModelInfo } from '@shared/types';

import { useSettingsStore } from '../../../stores/settings';
import ModelSelector from '../ModelSelector.vue';

const MODELS: ModelInfo[] = [
  { value: 'opus', displayName: 'Opus', description: 'For complex work and everyday tasks', supportedEffortLevels: [...EFFORT_LEVELS] },
  ...['5-6', '5-5', '5', '4-8', '4-7', '4-6', '4-5'].map((version) => ({
    value: `claude-opus-${version}`, displayName: `Claude Opus ${version}`, description: '1M context',
  })),
  ...['fable', 'sonnet', 'haiku'].map((value) => ({ value, displayName: value, description: 'A model' })),
];
/** The room the toolbar's other buttons take on the selector's right, in the app. */
const TOOLBAR_WIDTH = 392;
const SUBMENU_ROWS = ['Opus', 'Reasoning effort', 'Session behaviour'];

let wrapper: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  (window as unknown as { electron: unknown }).electron = {
    platform: 'linux',
    claude: { getModels: async () => MODELS, onModelsChanged: () => () => {} },
    config: { set: async () => undefined },
  };
});

afterEach(async () => {
  wrapper?.unmount();
  wrapper = null;
  await page.viewport(1280, 800);
});

/** Opens the menu, then the submenu of the row named `label`. */
async function openSubmenu(label: string, right = TOOLBAR_WIDTH) {
  useSettingsStore().config = { ...DEFAULT_CONFIG, selectedModel: 'opus', advancedSettings: true };
  wrapper = mount(ModelSelector, {
    attachTo: document.body,
    attrs: { style: `position: fixed; top: 14px; right: ${right}px` },
  });
  await flushPromises();
  await wrapper.get('button').trigger('click');
  await flushPromises();
  // The menu grows into place; measure it once it has.
  await Promise.all(document.getAnimations().map((animation) => animation.finished));

  // The first button is the selector itself, which names the model too.
  const button = wrapper.findAll('button').slice(1).find((b) => b.text().startsWith(label))!;
  const row = button.element.parentElement!;
  row.dispatchEvent(new MouseEvent('mouseenter'));
  await flushPromises();
  const submenu = row.lastElementChild as HTMLElement;
  expect(submenu).not.toBe(button.element);
  return { submenu, row: row.getBoundingClientRect(), box: submenu.getBoundingClientRect() };
}

function expectInsideWindow(box: DOMRect): void {
  expect(box.left).toBeGreaterThanOrEqual(0);
  expect(box.top).toBeGreaterThanOrEqual(0);
  expect(box.right).toBeLessThanOrEqual(window.innerWidth);
  expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
}

describe("the model menu's submenus", () => {
  it.each(SUBMENU_ROWS)('%s: opens on the left where there is room', async (label) => {
    const { row, box } = await openSubmenu(label);

    expectInsideWindow(box);
    expect(box.right).toBeLessThanOrEqual(row.left);
  });

  it.each(SUBMENU_ROWS)('%s: opens on the right, whole, at the minimum window size', async (label) => {
    await page.viewport(800, 600);
    const { row, box } = await openSubmenu(label);

    expectInsideWindow(box);
    expect(box.left).toBeGreaterThanOrEqual(row.right);
  });

  it('stays in the window when neither side has room', async () => {
    await page.viewport(500, 600);
    const { box } = await openSubmenu('Session behaviour', 100);

    expectInsideWindow(box);
  });

  it('follows the window when it is resized', async () => {
    const { submenu } = await openSubmenu('Reasoning effort');
    await page.viewport(800, 600);

    await expect.poll(() => submenu.getBoundingClientRect().bottom).toBeLessThanOrEqual(600);
    expectInsideWindow(submenu.getBoundingClientRect());
  });
});
