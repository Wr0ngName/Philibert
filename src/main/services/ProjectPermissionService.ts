/**
 * Project-scoped tool permissions.
 *
 * "Allow in project" in the approval modal hands the SDK a `localSettings`
 * permission update, and the CLI persists it into the project's
 * `.claude/settings.local.json`:
 *
 *   permissions.allow                  rules, e.g. "Bash(npm test)", "Write"
 *   permissions.additionalDirectories  directories outside the working dir
 *
 * This service lists those entries — plus the ones in the shared
 * `.claude/settings.json`, which apply just the same — and removes entries
 * from the local file. The shared file is usually committed for the whole
 * team, so it is never edited from here.
 *
 * A running CLI re-reads the settings file when it changes, so a revoked rule
 * takes effect on the very next tool call without restarting the session
 * (verified against the bundled CLI).
 */

import { isNetworkRuleText, networkRuleContent } from '../../shared/sandbox';
import { SHELL_TOOLS } from '../../shared/session-permissions';
import type {
  ProjectPermissionEntry,
  ProjectPermissionSource,
  ToolGrant,
} from '../../shared/types';
import { ValidationError, ERROR_CODES } from '../errors';
import logger from '../utils/logger';
import {
  getLocalSettingsPath,
  getSharedSettingsPath,
  readJsonFile,
  writeJsonFile,
} from '../utils/projectSettings';

import { userSettingsFile } from './claude/claude-files';
import { FILE_WRITE_TOOLS } from './claude/file-protection';

interface RawSettings {
  permissions?: {
    allow?: unknown;
    additionalDirectories?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Settings key holding the values of each entry kind. */
const KEY_BY_KIND = {
  rule: 'allow',
  directory: 'additionalDirectories',
} as const satisfies Record<ProjectPermissionEntry['kind'], string>;

/** `Tool(specifier)` — the CLI's permission rule syntax. */
const RULE_PATTERN = /^([^(]+)\((.*)\)$/s;

export class ProjectPermissionService {
  /**
   * Every allow rule and additional directory in the project's settings files,
   * local entries first. Missing files simply contribute nothing.
   */
  list(workingDirectory: string): ProjectPermissionEntry[] {
    return [
      ...this.readEntries(getLocalSettingsPath(workingDirectory), 'local'),
      ...this.readEntries(getSharedSettingsPath(workingDirectory), 'shared'),
    ];
  }

  /**
   * What a saved rule lets a discussion of this project change without
   * asking — shell commands (Bash, PowerShell) and Claude's file tools
   * (Write, Edit, NotebookEdit): the project's settings files ('project')
   * and Claude Code's user settings ('global'); with no project, the user
   * settings' only. A rule of the tool's name alone (as "Allow … in project"
   * saves it) is the tool whole; `Bash(npm test *)` some of its uses. Each
   * once.
   */
  changeGrants(workingDirectory: string | null, userSettings: string = userSettingsFile()): ToolGrant[] {
    const changes = (rule: string) => {
      const tool = RULE_PATTERN.exec(rule)?.[1] ?? rule;
      return SHELL_TOOLS.has(tool) || Object.hasOwn(FILE_WRITE_TOOLS, tool);
    };
    const shellRules = (file: string): string[] =>
      this.toStrings(readJsonFile<RawSettings>(file).permissions?.allow).filter(changes);
    const project = new Set(workingDirectory === null
      ? []
      : [...shellRules(getLocalSettingsPath(workingDirectory)), ...shellRules(getSharedSettingsPath(workingDirectory))]);
    const grant = (scope: ToolGrant['scope']) => (rule: string): ToolGrant => {
      const match = RULE_PATTERN.exec(rule);
      return match ? { toolName: match[1], ruleContent: match[2], scope } : { toolName: rule, scope };
    };
    return [...[...project].map(grant('project')), ...[...new Set(shellRules(userSettings))].map(grant('global'))];
  }

  /**
   * The folders Claude Code keeps besides a project's own: the project's
   * settings files' `permissions.additionalDirectories`, and its user
   * settings' — which it gives the project's discussions either way.
   */
  savedDirectories(workingDirectory: string, userSettings: string = userSettingsFile()): string[] {
    const folders = (file: string): string[] =>
      this.toStrings(readJsonFile<RawSettings>(file).permissions?.additionalDirectories);
    return [...new Set([
      ...folders(getLocalSettingsPath(workingDirectory)),
      ...folders(getSharedSettingsPath(workingDirectory)),
      ...folders(userSettings),
    ])];
  }

  /**
   * The hosts a project's discussions may reach as saved — the network rules
   * (`WebFetch(domain:…)`) of the project's settings files and of the user
   * settings — `*` for every host. Each once.
   */
  savedNetworkHosts(workingDirectory: string, userSettings: string = userSettingsFile()): string[] {
    const hosts = (file: string): string[] => this.toStrings(readJsonFile<RawSettings>(file).permissions?.allow)
      .filter(isNetworkRuleText)
      .map((rule) => rule.slice(`WebFetch(${networkRuleContent('')}`.length, -1));
    return [...new Set([
      ...hosts(getLocalSettingsPath(workingDirectory)),
      ...hosts(getSharedSettingsPath(workingDirectory)),
      ...hosts(userSettings),
    ])];
  }

  /**
   * Remove an entry from `.claude/settings.local.json`, leaving every other
   * key of the file as it was. Returns the updated list.
   */
  revoke(
    workingDirectory: string,
    kind: ProjectPermissionEntry['kind'],
    value: string
  ): ProjectPermissionEntry[] {
    const filePath = getLocalSettingsPath(workingDirectory);
    const settings = readJsonFile<RawSettings>(filePath);
    const key = KEY_BY_KIND[kind];
    const current = this.toStrings(settings.permissions?.[key]);

    if (!current.includes(value)) {
      throw new ValidationError(
        `"${value}" is not in this project's local settings.`,
        'value',
        ERROR_CODES.VALIDATION_REQUIRED
      );
    }

    settings.permissions = {
      ...settings.permissions,
      [key]: current.filter((v) => v !== value),
    };
    writeJsonFile(filePath, settings);

    logger.info('Project permission revoked', { workingDirectory, kind, value });
    return this.list(workingDirectory);
  }

  /**
   * Put an entry `revoke` took back into `.claude/settings.local.json`, at
   * the end of its list, every other key as it is: the user kept it after
   * all (ClaudeCodeService.projectPermissionRevoked). Nothing is added
   * twice.
   */
  restore(workingDirectory: string, kind: ProjectPermissionEntry['kind'], value: string): void {
    const filePath = getLocalSettingsPath(workingDirectory);
    const settings = readJsonFile<RawSettings>(filePath);
    const key = KEY_BY_KIND[kind];
    const current = this.toStrings(settings.permissions?.[key]);
    if (current.includes(value)) return;

    settings.permissions = { ...settings.permissions, [key]: [...current, value] };
    writeJsonFile(filePath, settings);
    logger.info('Project permission kept: put back', { workingDirectory, kind, value });
  }

  private readEntries(filePath: string, source: ProjectPermissionSource): ProjectPermissionEntry[] {
    const permissions = readJsonFile<RawSettings>(filePath).permissions;

    const rules = this.toStrings(permissions?.allow).map((value): ProjectPermissionEntry => {
      const match = RULE_PATTERN.exec(value);
      return match
        ? { kind: 'rule', value, toolName: match[1], ruleContent: match[2], source }
        : { kind: 'rule', value, toolName: value, source };
    });
    const directories = this.toStrings(permissions?.additionalDirectories).map(
      (value): ProjectPermissionEntry => ({ kind: 'directory', value, source })
    );

    return [...rules, ...directories];
  }

  /** Hand-edited files can hold anything; keep only the string entries. */
  private toStrings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  }
}

export default ProjectPermissionService;
