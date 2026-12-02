/**
 * Settings in tabs: one page shown at a time, the keyboard moving between
 * them, a command opening the dialog at the tab it wants, About read only
 * once its tab is shown — and the archive setting, a switch and a slider
 * from a week to a year.
 *
 * The dialog is real; only the preload API is faked (support/settings-boundary).
 */

import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { DEFAULT_CONFIG } from '@shared/types';

import { useSettingsStore } from '../../../stores/settings';
import { useUiStore } from '../../../stores/ui';
import AuthForm from '../../shared/AuthForm.vue';

import { ABOUT, fakeElectron, mountSettings } from './support/settings-boundary';

const configApi = { set: vi.fn() };
const getInfo = vi.fn();


function mountPanel(open = true) {
  return mountSettings(open);
}

type Panel = ReturnType<typeof mountPanel>;

const tabs = (wrapper: Panel) => wrapper.findAll('[role="tab"]');
const selected = (wrapper: Panel) =>
  tabs(wrapper).filter((t) => t.attributes('aria-selected') === 'true').map((t) => t.text());
/** The pages shown, by the name of the tab that labels each. */
const shownPages = (wrapper: Panel) =>
  wrapper
    .findAll('[role="tabpanel"]')
    .filter((p) => p.isVisible())
    .map((p) => wrapper.find(`#${p.attributes('aria-labelledby')}`).text());

async function showTab(wrapper: Panel, name: string): Promise<void> {
  await tabs(wrapper).find((t) => t.text() === name)!.trigger('click');
  await flushPromises();
}

async function press(wrapper: Panel, label: string): Promise<void> {
  const button = wrapper.findAll('button').find((b) => b.text() === label);
  if (!button) throw new Error(`no ${label} button`);
  await button.trigger('click');
  await flushPromises();
}

let wrapper: Panel | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  configApi.set.mockResolvedValue(undefined);
  getInfo.mockResolvedValue(ABOUT);
  fakeElectron({ config: configApi, about: { getInfo } });
  useSettingsStore().config = { ...DEFAULT_CONFIG };
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe('settings tabs', () => {
  // Asked for: no "Advanced" tab where everything landed by default — each
  // advanced setting in the tab it belongs to, shown once "Advanced settings"
  // is on. The execution mode is how a subscription is billed: Account.
  it('has the execution mode, for a Pro/Max sign-in, on the Account page once advanced settings are shown', async () => {
    // Signed in with a subscription: what the selector is offered for.
    fakeElectron({
      config: configApi,
      about: { getInfo },
      auth: { getStatus: vi.fn().mockResolvedValue({ method: 'oauth', isAuthenticated: true }) },
    });
    wrapper = mountPanel();
    await flushPromises();
    const selector = () => wrapper!.find('.settings-execution-mode');
    expect(selector().exists()).toBe(false);

    await wrapper.find('[data-testid="advanced-settings-toggle"]').trigger('click');
    await flushPromises();
    expect(selector().isVisible()).toBe(true);
    expect(selector().text()).toContain('Execution Mode');
    expect(wrapper.find('#settings-page-account').find('.settings-execution-mode').exists()).toBe(true);
  });

  it('has the update channel and log level on the About page once advanced settings are shown', async () => {
    wrapper = mountPanel();
    await flushPromises();
    await showTab(wrapper, 'About');
    expect(wrapper.find('.settings-about-advanced').exists()).toBe(false);

    await wrapper.find('[data-testid="advanced-settings-toggle"]').trigger('click');
    await flushPromises();
    const advanced = wrapper.find('#settings-page-about').find('.settings-about-advanced');
    expect(advanced.isVisible()).toBe(true);
    expect(advanced.text()).toContain('Update Channel');
    expect(advanced.text()).toContain('Log Level');
  });

  it('lists its tabs and shows one page at a time, the account first', async () => {
    wrapper = mountPanel();
    await flushPromises();

    // The general ones, then the projects (none here). Tools is advanced.
    expect(tabs(wrapper).map((t) => t.text())).toEqual([
      'Account', 'Appearance', 'Discussions', 'About', 'No project yet',
    ]);
    expect(selected(wrapper)).toEqual(['Account']);
    expect(shownPages(wrapper)).toEqual(['Account']);
    expect(wrapper.findComponent(AuthForm).isVisible()).toBe(true);

    await showTab(wrapper, 'Appearance');
    expect(selected(wrapper)).toEqual(['Appearance']);
    expect(shownPages(wrapper)).toEqual(['Appearance']);
    expect(wrapper.find('#font-size').isVisible()).toBe(true);
    expect(wrapper.findComponent(AuthForm).isVisible()).toBe(false);
  });

  it('moves between tabs with the arrow keys, Home and End, wrapping around', async () => {
    wrapper = mountPanel();
    await flushPromises();
    const key = async (name: string) => {
      await wrapper!.find('[role="tab"][aria-selected="true"]').trigger('keydown', { key: name });
      await flushPromises();
    };

    await key('ArrowDown');
    expect(selected(wrapper)).toEqual(['Appearance']);
    expect(document.activeElement?.textContent?.trim()).toBe('Appearance');
    await key('End');
    expect(selected(wrapper)).toEqual(['No project yet']);
    await key('ArrowUp');
    expect(selected(wrapper)).toEqual(['About']);
    await key('ArrowDown');
    await key('ArrowDown');
    expect(selected(wrapper)).toEqual(['Account']);
    await key('ArrowUp');
    expect(selected(wrapper)).toEqual(['No project yet']);
    await key('Home');
    expect(selected(wrapper)).toEqual(['Account']);
    // Only the selected tab is in the tab order.
    expect(tabs(wrapper).map((t) => t.attributes('tabindex'))).toEqual(['0', '-1', '-1', '-1', '-1']);
  });

  it('opens at the tab a command asked for, once', async () => {
    const ui = useUiStore();
    wrapper = mountPanel(false);
    await flushPromises();

    ui.openSettings('tools');
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(selected(wrapper)).toEqual(['Tools']);
    expect(ui.pendingSettingsTab).toBeNull();

    // Reopened plainly, it stays where it was left.
    await showTab(wrapper, 'About');
    await wrapper.setProps({ open: false });
    ui.openSettings();
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(selected(wrapper)).toEqual(['About']);
    // Tools, advanced, was listed while open only.
    expect(tabs(wrapper).map((t) => t.text())).not.toContain('Tools');
  });

  it('hides the advanced rows of Account and Discussions until advanced settings are shown, and keeps the rest', async () => {
    wrapper = mountPanel();
    await flushPromises();
    const advancedRows = ['#general-prompt-instructions', '#usage-limit-wait', '#auto-archive-after', '.session-retention', '[id^="sandbox-"]'];
    for (const row of advancedRows) expect(wrapper.find(row).exists(), row).toBe(false);
    // Everyone's: the switches.
    expect(wrapper.find('[aria-label="Toggle sandboxing new discussions"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="Toggle archiving inactive discussions"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="Toggle continuing automatically at usage limit"]').exists()).toBe(true);

    await wrapper.find('[data-testid="advanced-settings-toggle"]').trigger('click');
    await flushPromises();
    for (const row of advancedRows) expect(wrapper.find(row).exists(), row).toBe(true);
  });

  it('shows the Tools tab once advanced settings are shown, and says which hidden ones differ from the defaults', async () => {
    useSettingsStore().config = { ...DEFAULT_CONFIG, logLevel: 'debug', updateChannel: 'rc' };
    wrapper = mountPanel();
    await flushPromises();
    const changed = () => wrapper!.find('.advanced-settings-changed');
    // Hidden, still in force: counted, and named on hover, rather than left out of sight.
    expect(changed().text()).toBe('2');
    expect(changed().attributes('title')).toBe('Changed from the defaults, still in force: Update channel, Log level');

    await wrapper.find('[data-testid="advanced-settings-toggle"]').trigger('click');
    await flushPromises();
    expect(configApi.set).toHaveBeenCalledWith(expect.objectContaining({ advancedSettings: true }));
    expect(tabs(wrapper).map((t) => t.text())).toEqual([
      'Account', 'Appearance', 'Discussions', 'Tools', 'About', 'No project yet',
    ]);
    expect(changed().exists()).toBe(false);
  });

  it('reads the installation details only once About is shown, and again each time', async () => {
    wrapper = mountPanel();
    await flushPromises();
    expect(getInfo).not.toHaveBeenCalled();

    await showTab(wrapper, 'About');
    expect(getInfo).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('Claude Code CLI');
    expect(wrapper.text()).toContain('2.1.280');

    await showTab(wrapper, 'Account');
    await showTab(wrapper, 'About');
    expect(getInfo).toHaveBeenCalledTimes(2);
  });

  it('copies the installation details from About', async () => {
    wrapper = mountPanel();
    await flushPromises();
    await showTab(wrapper, 'About');

    await press(wrapper, 'Copy details');

    const writeText = (window as unknown as { electron: { clipboard: { writeText: ReturnType<typeof vi.fn> } } })
      .electron.clipboard.writeText;
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toContain('Claude Code CLI: 2.1.280');
    expect(writeText.mock.calls[0][0]).toContain('License: MIT');
    expect(wrapper.text()).toContain('Copied');
  });
});

describe('archiving inactive discussions', () => {
  // The delay is advanced; the switch is everyone's.
  beforeEach(() => {
    useSettingsStore().config = { ...useSettingsStore().config, advancedSettings: true };
  });

  it('offers only the switch while advanced settings are hidden', async () => {
    useSettingsStore().config = { ...useSettingsStore().config, advancedSettings: false };
    wrapper = mountPanel();
    await flushPromises();
    expect(archiveSwitch(wrapper).exists()).toBe(true);
    expect(slider(wrapper).exists()).toBe(false);
  });

  const archiveSwitch = (wrapper: Panel) =>
    wrapper.find('[role="switch"][aria-label="Toggle archiving inactive discussions"]');
  const slider = (wrapper: Panel) => wrapper.find<HTMLInputElement>('#auto-archive-after');

  async function slideTo(wrapper: Panel, stop: number): Promise<void> {
    await slider(wrapper).setValue(String(stop));
    await flushPromises();
  }

  // Two weeks: inside Claude Code's default session retention, a month, so an
  // archived discussion can still be brought back. At a month, the defaults
  // warned that none could.
  it('is on at two weeks by default, the slider running from a week to a year', async () => {
    wrapper = mountPanel();
    await flushPromises();
    await showTab(wrapper, 'Discussions');

    expect(archiveSwitch(wrapper).attributes('aria-checked')).toBe('true');
    expect(slider(wrapper).attributes('aria-valuetext')).toBe('2 weeks');
    expect(slider(wrapper).attributes('min')).toBe('0');
    expect(slider(wrapper).attributes('max')).toBe('6');
    expect(wrapper.text()).toContain('After 2 weeks without a message');
    expect(wrapper.find('.archive-outlives-sessions').exists()).toBe(false);
    const ends = slider(wrapper).element.parentElement!.querySelectorAll('.justify-between span');
    expect([...ends].map((e) => e.textContent)).toEqual(['1 week', '1 year']);
  });

  it('saves the delay the slider is set to', async () => {
    wrapper = mountPanel();
    await flushPromises();
    await showTab(wrapper, 'Discussions');

    await slideTo(wrapper, 6);
    expect(wrapper.text()).toContain('After 1 year without a message');
    await press(wrapper, 'Save Changes');

    expect(configApi.set).toHaveBeenCalledWith({ autoArchiveDays: 365 });
    expect(useSettingsStore().config.autoArchiveDays).toBe(365);
  });

  it('saves never when switched off, and comes back to the delay set before when switched on', async () => {
    useSettingsStore().config.autoArchiveDays = 14;
    wrapper = mountPanel();
    await flushPromises();
    await showTab(wrapper, 'Discussions');
    expect(slider(wrapper).attributes('aria-valuetext')).toBe('2 weeks');

    await archiveSwitch(wrapper).trigger('click');
    expect(archiveSwitch(wrapper).attributes('aria-checked')).toBe('false');
    expect(slider(wrapper).exists()).toBe(false);

    await archiveSwitch(wrapper).trigger('click');
    expect(slider(wrapper).attributes('aria-valuetext')).toBe('2 weeks');

    await archiveSwitch(wrapper).trigger('click');
    await press(wrapper, 'Save Changes');
    expect(configApi.set).toHaveBeenCalledWith({ autoArchiveDays: 0 });
  });

  it('turned on from never, starts at two weeks', async () => {
    useSettingsStore().config.autoArchiveDays = 0;
    wrapper = mountPanel();
    await flushPromises();
    await showTab(wrapper, 'Discussions');
    expect(archiveSwitch(wrapper).attributes('aria-checked')).toBe('false');

    await archiveSwitch(wrapper).trigger('click');
    expect(slider(wrapper).attributes('aria-valuetext')).toBe('2 weeks');
  });

  it('leaves the setting as it was on Cancel', async () => {
    wrapper = mountPanel();
    await flushPromises();
    await showTab(wrapper, 'Discussions');

    await slideTo(wrapper, 0);
    expect(slider(wrapper).attributes('aria-valuetext')).toBe('1 week');
    await press(wrapper, 'Cancel');

    expect(configApi.set).not.toHaveBeenCalledWith({ autoArchiveDays: 7 });
    expect(useSettingsStore().config.autoArchiveDays).toBe(14);
    expect(slider(wrapper).attributes('aria-valuetext')).toBe('2 weeks');
  });
});
