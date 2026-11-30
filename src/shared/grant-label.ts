/**
 * What an approval card's option says it allows, written from exactly what
 * it grants: the permission updates the answer will carry
 * (claude/PermissionManager.optionUpdates) — and what a permission in force
 * allows, as the permissions lists name it (ruleItem, folderItem). Built from the grant, not beside it, so
 * an option cannot say less than it does — the card once said "Allow Write
 * (/tmp) this session" and turned on a mode that let `rm` run unasked.
 *
 * "Allow <what> <where>": what, as plain phrases ("any Bash command",
 * "commands starting with "npm test"", "reading files in /tmp"), and a
 * folder added, as such; where, as how far the grant reaches: "in this
 * discussion", "in this project" (saved for its discussions), "in every project".
 * Short: the options are read in a menu, while a command may be waiting.
 */

import type { PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';

import { ALL_NETWORK_RULE_CONTENT } from './sandbox';
import { SHELL_TOOLS } from './session-permissions';
import type { PermissionScope } from './types';

/**
 * A path in one form, whichever form it came in: as a tool takes it
 * (`C:\Users\k\x`, `/home/k/x`) or as the CLI writes it in a rule
 * (`//c/Users/k/x/**`, `//home/k/x`) — slashes forward, a drive as `/c`, no
 * trailing glob or slash — so the two can be compared.
 */
export function comparablePath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/^([a-zA-Z]):\//, (_, drive: string) => `/${drive.toLowerCase()}/`)
    .replace(/^\/\/+/, '/')
    .replace(/^\/([a-zA-Z])\//, (_, drive: string) => `/${drive.toLowerCase()}/`)
    .replace(/\/\*+$/, '')
    .replace(/\/+$/, '');
}

/** How far a grant reaches, as the card says it. */
export function whereText(scope: PermissionScope): string {
  return { session: 'in this discussion', project: 'in this project', global: 'in every project' }[scope];
}

type Rule = { toolName: string; ruleContent?: string };

/** Whether a rule's content is a path (`/x`, `~/x`, `//c/x/**`, `C:\x`). */
function isPath(content: string): boolean {
  return /^(\/|~|[a-zA-Z]:[\\/])/.test(content);
}

/**
 * A shell rule that is a piece of the command line shown above the options:
 * the CLI splits a line into one rule per command in it. A prefix is its
 * `<prefix> *` (or `<prefix>:*` as it used to write it) — the star last,
 * after a space or a colon (CLI 2.1.280, its suggestions and matcher); a
 * star anywhere else is the command's own (a glob, a regex).
 */
function isPiece(rule: Rule, input?: Record<string, unknown>): boolean {
  const content = rule.ruleContent?.trim();
  if (!content || !SHELL_TOOLS.has(rule.toolName)) return false;
  if (typeof input?.command === 'string' && content === input.command.trim()) return false;
  return !/[ :]\*$/.test(content);
}

/**
 * A path as the card names it: "this file" for the file asked about, "this
 * file's folder" for one holding it — both shown in full above the options
 * — and the path in full otherwise.
 */
function pathName(path: string, input?: Record<string, unknown>): string {
  const target = comparablePath(path);
  const requested = [input?.file_path, input?.notebook_path, input?.path]
    .find((p): p is string => typeof p === 'string' && p.length > 0);
  if (requested) {
    const file = comparablePath(requested);
    if (file === target && !/\*$/.test(path)) return 'this file';
    if (file.startsWith(`${target}/`) || file === target) return "this file's folder";
  }
  return target;
}

/** What one allow rule lets through, as a phrase after "Allow". */
function rulePhrase(rule: Rule, input?: Record<string, unknown>): string {
  const content = rule.ruleContent?.trim();
  const tool = rule.toolName;
  if (!content) {
    if (SHELL_TOOLS.has(tool)) return `any ${tool} command`;
    if (tool === 'Read') return 'reading any file';
    if (tool === 'Glob' || tool === 'Grep') return 'searching any folder';
    if (tool === 'WebFetch') return 'fetching any web page';
    if (tool === 'WebSearch') return 'web searches';
    // Inside the folders Claude may change only: outside them it asks all
    // the same (claude/allowedFolders).
    if (tool === 'Write') return 'writing files in the allowed folders';
    if (tool === 'Edit') return 'editing files in the allowed folders';
    if (tool === 'NotebookEdit') return 'editing notebooks in the allowed folders';
    return tool;
  }
  if (tool === 'WebFetch' && content.startsWith('domain:')) {
    const host = content.slice('domain:'.length);
    return host === '*' || content === ALL_NETWORK_RULE_CONTENT
      ? 'any site'
      : host;
  }
  if (SHELL_TOOLS.has(tool)) {
    if (typeof input?.command === 'string' && content === input.command.trim()) return 'this exact command';
    const prefix = /^(.*?)[ :]\*$/.exec(content);
    if (prefix) return `commands starting with "${prefix[1].trim()}"`;
    return `the command "${content}"`;
  }
  if (isPath(content)) {
    const where = pathName(content, input);
    if (tool === 'Read') return `reading files in ${where}`;
    if (tool === 'Glob' || tool === 'Grep') return `searching in ${where}`;
    return `${tool} on ${where}`;
  }
  return `${tool} (${content})`;
}

/** "a", "a and b", "a, b and c". */
function joinPhrases(phrases: string[]): string {
  return phrases.length <= 1 ? phrases.join('') : `${phrases.slice(0, -1).join(', ')} and ${phrases[phrases.length - 1]}`;
}

/**
 * What a set of grants lets through, as one phrase: each rule's, with the
 * pieces of the command line shown above counted rather than written out
 * again ("this command of the line", "these 3 commands of the line").
 */
export function rulesPhrase(rules: Rule[], input?: Record<string, unknown>): string {
  const pieces = rules.filter((r) => isPiece(r, input));
  const counted = pieces.length === 0 ? [] : [pieces.length === 1 ? 'this command of the line' : `these ${pieces.length} commands of the line`];
  const named = [...new Set(rules.filter((r) => !isPiece(r, input)).map((r) => rulePhrase(r, input)))];
  return joinPhrases([...counted, ...named]);
}

/** The folders a grant adds, as the card names them. */
export function foldersPhrase(directories: string[]): string {
  return joinPhrases([...new Set(directories.map(comparablePath))]);
}

/** The scope an update's destination reaches: the session's, the project's settings files, the user's. */
export function destinationScope(destination: string): PermissionScope {
  if (destination === 'userSettings') return 'global';
  if (destination === 'projectSettings' || destination === 'localSettings') return 'project';
  return 'session';
}

/** The allow rules and folders among some updates. */
function grantsIn(updates: PermissionUpdate[]): { rules: Rule[]; directories: string[] } {
  return {
    rules: updates.flatMap((u) => ((u.type === 'addRules' || u.type === 'replaceRules') && u.behavior === 'allow' ? u.rules : [])),
    directories: updates.flatMap((u) => (u.type === 'addDirectories' ? u.directories : [])),
  };
}

/** "any Bash command and reading files in /tmp", "add /tmp to the allowed folders": what some grants let through. */
function grantPhrase(rules: Rule[], directories: string[], input?: Record<string, unknown>): string {
  const what = rulesPhrase(rules, input);
  const folders = directories.length > 0 ? `add ${foldersPhrase(directories)} to the allowed folders` : '';
  return what && folders ? `${what}, and ${folders}` : what || folders;
}

const sameRule = (a: Rule) => (b: Rule) => a.toolName === b.toolName && (a.ruleContent ?? '') === (b.ruleContent ?? '');

/**
 * The label of an option granting `updates`, reaching `scope`: what it
 * grants at that scope, then what it grants at a narrower one besides —
 * a project option carries the session's grants too — said with its own
 * reach, leaving out what the wider grant covers already. Only allow rules
 * and added folders grant anything here: a mode is never granted by an
 * answer (DiscussionSettings.editWithoutAsking), and a removal or a deny
 * rule grants nothing.
 */
export function grantLabel(updates: PermissionUpdate[], scope: PermissionScope, input?: Record<string, unknown>): string {
  const at = (target: PermissionScope) => grantsIn(updates.filter((u) => destinationScope(u.destination) === target));
  const main = at(scope);
  const extras = (['project', 'session'] as const)
    .filter((narrower) => narrower !== scope && (scope === 'global' || narrower === 'session'))
    .map((narrower) => {
      const own = at(narrower);
      const rules = own.rules.filter((r) => !main.rules.some(sameRule(r)));
      const directories = own.directories.filter((d) => !main.directories.includes(d));
      const phrase = grantPhrase(rules, directories, input);
      return phrase ? `${phrase} ${whereText(narrower)}` : '';
    })
    .filter(Boolean);
  const head = `${grantPhrase(main.rules, main.directories, input) || 'this'} ${whereText(scope)}`;
  const sentence = [head, ...extras].join(', and ');
  return sentence.startsWith('add ') ? `${sentence[0].toUpperCase()}${sentence.slice(1)}` : `Allow ${sentence}`;
}

/**
 * A list item: under a heading that says where it is allowed ("Allowed in
 * this discussion"), so neither "Allow" nor the scope is said again on each
 * line. A phrase starting with a word is capitalised; a host or a path
 * ("example.com", "/tmp") is left as written.
 */
function listItem(phrase: string): string {
  return /^[a-z]+ /.test(phrase) ? `${phrase[0].toUpperCase()}${phrase.slice(1)}` : phrase;
}

/** What an allow rule in force lets through, as the permissions lists name it: the card's phrase for it. */
export function ruleItem(rule: Rule): string {
  return listItem(rulePhrase(rule));
}

/** A folder Claude may change, as the permissions lists name it. */
export function folderItem(folder: string): string {
  return `Changing files in ${comparablePath(folder)}`;
}
