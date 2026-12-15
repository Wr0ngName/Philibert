/**
 * The settings dialog's two columns, in a real browser with the app's own
 * styles, with more projects than the list has room for: the list scrolls on
 * its own — never the page beside it, nor the dialog as a whole — and the
 * "Advanced" switch stays in sight under it, however far the list is
 * scrolled. Asked for: from a dozen projects, the switch was pushed to the
 * bottom of a scroll, and scrolling the list scrolled everything with it.
 *
 * Run with `npm run test:browser`.
 */

import '../../../assets/styles/main.css';

import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_CONFIG } from '@shared/types';

import { useSettingsStore } from '../../../stores/settings';

import { fakeElectron, mountSettings } from './support/settings-boundary';

const PROJECTS = Array.from({ length: 20 }, (_, i) => `/home/user/projects/project-${i + 1}`);

let wrapper: ReturnType<typeof mountSettings> | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  fakeElectron({ conversation: { projectFolders: vi.fn().mockResolvedValue({ active: PROJECTS, archived: [] }) } });
  useSettingsStore().config = { ...DEFAULT_CONFIG };
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

/** Whether `inner` is shown whole inside `outer`'s visible box. */
function inSight(inner: Element, outer: Element): boolean {
  const a = inner.getBoundingClientRect();
  const b = outer.getBoundingClientRect();
  return a.top >= b.top && a.bottom <= b.bottom && a.height > 0;
}

describe('the settings columns, with many projects', () => {
  it('scroll each on its own, the Advanced switch staying in sight under the list', async () => {
    wrapper = mountSettings();
    await flushPromises();

    const list = document.querySelector<HTMLElement>('[data-testid="settings-nav-list"]')!;
    const page = document.querySelector<HTMLElement>('.settings-nav')!.nextElementSibling as HTMLElement;
    const body = list.closest('.settings-nav')!.parentElement!.parentElement!;
    const toggle = document.querySelector('[data-testid="advanced-settings-toggle"]')!;
    expect(document.querySelectorAll('.settings-project-entry')).toHaveLength(PROJECTS.length);

    // The list is longer than its room: it scrolls, the dialog's body does not.
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    expect(body.scrollHeight).toBe(body.clientHeight);
    expect(inSight(toggle, body)).toBe(true);

    list.scrollTop = list.scrollHeight;
    list.dispatchEvent(new Event('scroll'));
    await flushPromises();

    expect(list.scrollTop).toBeGreaterThan(0);
    expect(page.scrollTop).toBe(0);
    expect(body.scrollTop).toBe(0);
    expect(inSight(toggle, body)).toBe(true);
    expect(inSight(document.querySelectorAll('.settings-project-entry')[PROJECTS.length - 1]!, list)).toBe(true);
  });

  it('keep the list where it was when the page scrolls', async () => {
    useSettingsStore().config = { ...DEFAULT_CONFIG, advancedSettings: true };
    wrapper = mountSettings();
    await flushPromises();
    const tab = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent?.trim() === 'Discussions')!;
    tab.click();
    await flushPromises();

    const list = document.querySelector<HTMLElement>('[data-testid="settings-nav-list"]')!;
    const page = document.querySelector<HTMLElement>('.settings-nav')!.nextElementSibling as HTMLElement;
    expect(page.scrollHeight).toBeGreaterThan(page.clientHeight);

    page.scrollTop = page.scrollHeight;
    await flushPromises();

    expect(page.scrollTop).toBeGreaterThan(0);
    expect(list.scrollTop).toBe(0);
  });
});
