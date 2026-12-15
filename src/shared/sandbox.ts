/**
 * The sandbox Claude Code runs shell commands in, as this app sets it up.
 *
 * Sandboxed, a command (Bash, PowerShell) can write only inside the working
 * folder and the paths listed here, and reach only the hosts listed here or
 * allowed when it asks — enforced by the operating system (bubblewrap on
 * Linux, Seatbelt on macOS), not by matching command lines. Measured on CLI
 * 2.1.280: a sandboxed `touch` outside the folder fails with "Read-only file
 * system", whatever was approved.
 *
 * Not sandboxed, a command runs as the user and can change anything the
 * user's account can, anywhere on the computer.
 */

import type { ToolGrant } from './types';

/**
 * The app's protection settings: what new discussions start with — sandboxed
 * or not, editing without asking or not — the hosts sandboxed commands may
 * reach, and the folders Claude may change besides a discussion's own.
 */
export interface SandboxPreferences {
  /**
   * Whether a new discussion runs its shell commands sandboxed. Changing one
   * discussion's sandbox does not change this.
   */
  enabledByDefault: boolean;
  /**
   * Whether a new discussion edits files without asking, in the folders
   * Claude may change (DiscussionSettings.editWithoutAsking). Changing one
   * discussion's does not change this.
   */
  editWithoutAskingByDefault: boolean;
  /**
   * Whether a new discussion reads any file on this computer without asking
   * (DiscussionSettings.readAnywhere). Changing one discussion's does not
   * change this.
   */
  readAnywhereByDefault: boolean;
  /** Hosts sandboxed commands may reach without asking (`example.com`, `*.npmjs.org`). */
  allowedDomains: string[];
  /**
   * Folders besides a discussion's own Claude may change (`~/.npm`): its
   * sandboxed commands may write there, and its file tools edit there
   * without asking when it edits without asking (claude/allowedFolders).
   */
  allowWrite: string[];
}

/**
 * What new discussions start with: sandboxed, on every platform. A sandbox
 * that cannot start holds its discussion back and says why — bubblewrap and
 * socat missing on Linux, the one-time setup not done on Windows — it never
 * runs the commands unsandboxed in its place (failIfUnavailable).
 */
export function defaultSandboxPreferences(): SandboxPreferences {
  return { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: [], allowWrite: [] };
}

/**
 * Whether the Windows sandbox is set up on this computer, as Claude Code's
 * `claude sandbox status` reports it (one JSON line, statusVersion 3 on CLI
 * 2.1.280). `installed` is null when the report could not be read.
 */
export interface WindowsSandboxStatus {
  /**
   * Whether Claude Code offers its sandbox on this computer at all. In CLI
   * 2.1.280 (and 2.1.332) the Windows sandbox is experimental: behind a
   * feature flag of Anthropic's (`tengu_nankeen_kestrel`), off by default,
   * without which Claude Code reports the platform unsupported and will not
   * install it ("The Windows sandbox is not enabled on this build"). An
   * administrator's policy can turn it off too. null when the report could
   * not be read.
   */
  available: boolean | null;
  installed: boolean | null;
  /** Set up by an administrator's policy: the app cannot set it up. */
  policyLocked: boolean;
  /** Why it is not offered or not set up, in Claude Code's words. */
  reasons: string[];
}

/** How a `claude sandbox install` ended, as its JSON result's `status` says. */
export const WINDOWS_SANDBOX_INSTALL_OUTCOMES = ['ok', 'cancelled', 'partial', 'error', 'unavailable'] as const;
export type WindowsSandboxInstallOutcome = typeof WINDOWS_SANDBOX_INSTALL_OUTCOMES[number];

/** A `claude sandbox install` result: how it ended, and Claude Code's message about it. */
export interface WindowsSandboxInstallResult {
  status: WindowsSandboxInstallOutcome;
  message: string;
}

/**
 * A host as the sandbox's network allow list takes it: a name, optionally
 * starting with `*.` for its subdomains, or `*` alone for every host
 * (ALL_HOSTS). No scheme, path or port.
 */
export function isSandboxDomain(value: string): boolean {
  if (value === ALL_HOSTS) return true;
  return /^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i.test(value) && value.length <= 253;
}

/** A path the sandbox's write list takes: absolute, or from the home folder (`~/`). */
export function isSandboxPath(value: string): boolean {
  return /^(\/|~\/|~$|[a-zA-Z]:[\\/])/.test(value);
}

/** The preferences with every list entry trimmed, deduplicated and valid. */
/** A list as the sandbox takes it: trimmed, once each, only the entries `valid` takes. */
function cleanList(values: unknown, valid: (v: string) => boolean): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter((v) => v.length > 0 && valid(v)))];
}

export function cleanSandboxPreferences(preferences: SandboxPreferences): SandboxPreferences {
  return {
    enabledByDefault: preferences.enabledByDefault === true,
    editWithoutAskingByDefault: preferences.editWithoutAskingByDefault === true,
    readAnywhereByDefault: preferences.readAnywhereByDefault === true,
    ...cleanSandboxLists(preferences),
  };
}

/**
 * A project's own additions to the sandbox, on top of the app's
 * (SandboxPreferences): hosts its discussions' sandboxed commands may reach
 * without asking, and folders outside its own they may write. Kept by project
 * folder (AppConfig.projectSandboxes); a discussion in another project gets
 * none of them.
 */
export interface ProjectSandboxLists {
  allowedDomains: string[];
  allowWrite: string[];
}

/** The lists as the sandbox takes them, whatever was sent or stored. */
export function cleanSandboxLists(lists: Partial<Record<keyof ProjectSandboxLists, unknown>>): ProjectSandboxLists {
  return {
    allowedDomains: cleanList(lists.allowedDomains, isSandboxDomain),
    allowWrite: cleanList(lists.allowWrite, isSandboxPath),
  };
}

/** A list as typed in a box, one entry a line, blank lines left out. */
export function sandboxListLines(text: string): string[] {
  return text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

/** What a sandboxed Bash or PowerShell command may do, as the approval card and the permissions menu say it. */
export const SANDBOXED_SHELL_SUMMARY = 'Sandboxed: only the allowed folders and sites.';

/** What to be careful about where the sandbox is not available, said after that fact. */
export const SANDBOX_NOT_AVAILABLE_CAUTION = 'Bash/PowerShell run unconfined.';

/** What an unsandboxed Bash or PowerShell command may do, as the approval card and the permissions menu say it. */
export const UNSANDBOXED_SHELL_SUMMARY = 'Not sandboxed: can change any file.';

/** "Bash", "Bash or PowerShell": the shell tools named, each once. */
function shellNames(grants: readonly ToolGrant[]): string {
  return [...new Set(grants.map((g) => g.toolName))].join(' or ');
}

/** What any command of a shell can do, run unasked out of the sandbox: its risk, as plainly as it can be said. */
const UNASKED_RISK = 'change or delete any of your files, anywhere on this computer';

/**
 * What leaving the sandbox lets through, for its confirming: the shells
 * allowed whole (ToolGrant) whose commands would then run unasked and
 * unconfined, and where they were allowed. Null with none: leaving needs no
 * confirming. Inside the sandbox those grants reach only its folder, so they
 * are said here, when the discussion leaves it, and not when granted there.
 */
export function leavingSandboxWarning(grants: readonly ToolGrant[]): string | null {
  if (grants.length === 0) return null;
  const where = [...new Set(grants.map((g) => g.scope))]
    .map((scope) => ({ session: 'in this discussion', project: 'for this project', global: 'everywhere' })[scope])
    .join(', ');
  return `Out of the sandbox, Claude will run any ${shellNames(grants)} command without asking (you allowed it ${where}): it can ${UNASKED_RISK}.`;
}

/**
 * What allowing a shell whole from an unsandboxed discussion lets through,
 * for its confirming: for this discussion ('session'), or saved for its
 * project or everywhere.
 */
export function unsandboxedWholeShellWarning(grant: ToolGrant): string {
  const where = { session: 'in this discussion', project: 'in every discussion of this project', global: 'in every discussion' }[grant.scope];
  return `Claude will run any ${grant.toolName} command ${where} without asking. This discussion is not sandboxed: a command can ${UNASKED_RISK}.`;
}

/**
 * What saving a shell allowed whole from inside the sandbox lets through,
 * for its confirming: the discussions it reaches that are not sandboxed —
 * `unsandboxed` of them now, and new ones where they start unsandboxed.
 * Null with neither, or for this session only: the sandbox holds every
 * command it lets through.
 */
export function sandboxedWholeShellWarning(grant: ToolGrant, unsandboxed: number, newOnesUnsandboxed: boolean): string | null {
  if (grant.scope === 'session' || (unsandboxed === 0 && !newOnesUnsandboxed)) return null;
  const where = grant.scope === 'project' ? 'in every discussion of this project' : 'in every discussion';
  const which = [
    ...(unsandboxed > 0 ? [`${unsandboxed} of them ${unsandboxed === 1 ? 'is' : 'are'} not sandboxed`] : []),
    ...(newOnesUnsandboxed ? ['new ones start unsandboxed'] : []),
  ].join(', and ');
  return `Claude will run any ${grant.toolName} command without asking ${where}. ${which.charAt(0).toUpperCase()}${which.slice(1)}: there, a command can ${UNASKED_RISK}.`;
}

/**
 * What starting new discussions unsandboxed lets through, for its
 * confirming: the shells allowed whole (ToolGrant: 'global', or
 * 'project' in `projects` of them) whose commands would run there unasked
 * and unconfined. Null with none.
 */
export function unsandboxedByDefaultWarning(grants: readonly ToolGrant[], projects: number): string | null {
  if (grants.length === 0) return null;
  const where = [
    ...(grants.some((g) => g.scope === 'global') ? ['everywhere'] : []),
    ...(projects > 0 ? [`in ${projects} project${projects === 1 ? '' : 's'}`] : []),
  ].join(', and ');
  return `New discussions will start unsandboxed, and Claude will run any ${shellNames(grants)} command in them without asking (you allowed it ${where}): a command can ${UNASKED_RISK}.`;
}

/**
 * The `sandbox` settings a discussion's Claude Code process starts with, in
 * the CLI's settings shape (the SDK's `sandbox` option, or `sandbox` in a
 * settings file).
 *
 * Sandboxed, measured on CLI 2.1.280:
 * - `allowUnsandboxedCommands: false`: a command the model asks to run
 *   outside the sandbox (`dangerouslyDisableSandbox`) runs inside it all the
 *   same, even under an allow rule for the whole tool (probes P12, P19).
 *   With it true, such a rule let the command out without asking (P7).
 * - `autoAllowBashIfSandboxed: false`: a sandboxed command is still asked
 *   for, as it is unsandboxed; true, every command runs unasked (P5b).
 * - `failIfUnavailable: true`: a sandbox that cannot start stops the
 *   discussion with an error; it never runs the commands unsandboxed (P11b).
 *
 * The hosts and folders are the app's and the discussion's project's
 * (ProjectSandboxLists) together. Writable besides them: the discussion's
 * folder and the folders granted to its session (additionalDirectories) —
 * measured on CLI 2.1.280, a sandboxed `touch` in a granted folder succeeds,
 * and fails with "Read-only file system" in one not granted.
 *
 * Not sandboxed, `enabled: false` is given all the same, so a sandbox the
 * user's own Claude Code settings turn on does not make the discussion's
 * commands behave otherwise than the discussion says: these are the flag
 * layer, above the user's settings.
 */
export function cliSandboxSettings(sandboxed: boolean, preferences: SandboxPreferences, project?: ProjectSandboxLists) {
  if (!sandboxed) return { enabled: false };
  const both = (app: string[], own: string[] = []) => [...new Set([...app, ...own])];
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
    network: { allowedDomains: both(preferences.allowedDomains, project?.allowedDomains) },
    filesystem: { allowWrite: both(preferences.allowWrite, project?.allowWrite) },
  };
}

/** The tool the CLI asks with when a sandboxed command wants a host not allowed yet; its input is `{ host }`. */
export const SANDBOX_NETWORK_TOOL = 'SandboxNetworkAccess';

/**
 * The session rule that lets sandboxed commands reach a host: a WebFetch
 * domain rule — the one the CLI itself suggests for the ask, and measured to
 * open the host to sandboxed commands, live (P14). Neither a rule for
 * SandboxNetworkAccess (P15) nor a bare WebFetch rule (P16) opens any host.
 */
export function networkRuleContent(host: string): string {
  return `domain:${host}`;
}

/** Whether an allow rule is a network one: a WebFetch domain rule (networkRuleContent). */
export function isNetworkRule(rule: { toolName: string; ruleContent?: string }): rule is { toolName: string; ruleContent: string } {
  return rule.toolName === 'WebFetch' && (rule.ruleContent?.startsWith(networkRuleContent('')) ?? false);
}

/** A network rule as a settings file writes it: `WebFetch(domain:example.com)`. */
export function isNetworkRuleText(value: string): boolean {
  return value.startsWith(`WebFetch(${networkRuleContent('')}`);
}

/**
 * Every host, as the sandbox's allow list takes it (P20: `allowedDomains:
 * ['*']` let commands reach any host unasked).
 */
export const ALL_HOSTS = '*';

/**
 * The rule that opens every host — to sandboxed commands (P21, live, and
 * revoking it asks again) and to WebFetch (P22; without it, WebFetch asked).
 */
export const ALL_NETWORK_RULE_CONTENT = networkRuleContent(ALL_HOSTS);
