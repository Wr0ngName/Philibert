/**
 * The Windows sandbox's one-time setup, done by Claude Code itself.
 *
 * On native Windows the sandbox runs shell commands as a separate Windows
 * user (`srt-sandbox`), kept to the allowed sites by network filters; both
 * are created once, with administrator rights. The CLI does it with two
 * subcommands (hidden from its help, CLI 2.1.280), both answering in JSON:
 *
 *   claude sandbox status   one line: { statusVersion: 3, installed,
 *                           policyLocked, reasons, … }, exit 0
 *   claude sandbox install  raises the Windows elevation prompt itself (one
 *                           UAC prompt), then one line: { status, message },
 *                           exit 0 only when status is "ok"
 *
 * so the app runs the setup and the user only answers the Windows prompt —
 * nothing to type in a terminal. Run with the bundled CLI, the one the
 * discussions run with.
 */

import { execFile } from 'node:child_process';

import {
  WINDOWS_SANDBOX_INSTALL_OUTCOMES,
  type WindowsSandboxInstallOutcome,
  type WindowsSandboxInstallResult,
  type WindowsSandboxStatus,
} from '../../../shared/sandbox';
import logger from '../../utils/logger';
import { ClaudeCliPaths } from '../../utils/resourcePaths';

/** `claude sandbox status` reads local state: seconds at most. */
const STATUS_TIMEOUT_MS = 30_000;
/**
 * `claude sandbox install` gives up by itself after 2 minutes at the
 * elevation prompt ("The install timed out after 2 minutes"); a minute more
 * lets it say so.
 */
const INSTALL_TIMEOUT_MS = 180_000;

/** The JSON object a sandbox subcommand printed, or null when it printed none. */
function runSandboxCommand(subcommand: 'status' | 'install', timeoutMs: number): Promise<Record<string, unknown> | null> {
  const cli = ClaudeCliPaths.findBundledCli();
  if (!cli) {
    logger.warn('Windows sandbox: bundled Claude CLI not found', { subcommand });
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    // A non-zero exit still prints its result (install exits 1 unless "ok").
    execFile(cli, ['sandbox', subcommand], { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      const line = String(stdout ?? '').trim().split('\n').pop() ?? '';
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>);
          return;
        }
      } catch {
        // Not JSON: reported below.
      }
      logger.warn('Windows sandbox: no JSON result', {
        subcommand,
        error: error?.message,
        stdout: String(stdout ?? '').slice(0, 500),
        stderr: String(stderr ?? '').slice(0, 500),
      });
      resolve(null);
    });
  });
}

/** Whether the Windows sandbox is offered and set up, as `claude sandbox status` says. */
export async function windowsSandboxStatus(): Promise<WindowsSandboxStatus> {
  const report = await runSandboxCommand('status', STATUS_TIMEOUT_MS);
  if (!report || typeof report.installed !== 'boolean') {
    return { available: null, installed: null, policyLocked: false, reasons: [] };
  }
  return {
    available: typeof report.available === 'boolean' ? report.available : null,
    installed: report.installed,
    policyLocked: report.policyLocked === true,
    reasons: Array.isArray(report.reasons) ? report.reasons.filter((r): r is string => typeof r === 'string') : [],
  };
}

function isInstallOutcome(value: unknown): value is WindowsSandboxInstallOutcome {
  return (WINDOWS_SANDBOX_INSTALL_OUTCOMES as readonly unknown[]).includes(value);
}

/** Set the Windows sandbox up: `claude sandbox install`, which asks Windows for administrator rights. */
export async function installWindowsSandbox(): Promise<WindowsSandboxInstallResult> {
  logger.info('Windows sandbox: installing');
  const result = await runSandboxCommand('install', INSTALL_TIMEOUT_MS);
  if (!result || !isInstallOutcome(result.status)) {
    return { status: 'error', message: 'Claude Code did not report how the setup went.' };
  }
  const outcome: WindowsSandboxInstallResult = {
    status: result.status,
    message: typeof result.message === 'string' ? result.message : '',
  };
  logger.info('Windows sandbox: install finished', outcome);
  if (outcome.status === 'ok') setUp = true;
  return outcome;
}

/**
 * Known set up: once it is, it stays so — asked again only while it is not,
 * so a setup done elsewhere (in a terminal) counts at once.
 */
let setUp = false;

/**
 * Where the Windows sandbox stands for a discussion about to start:
 * - `ready`: set up;
 * - `not-set-up`: offered, its one-time setup not done;
 * - `not-offered`: Claude Code does not offer it on this computer (see
 *   WindowsSandboxStatus.available);
 * - `unknown`: the status could not be read — a discussion is not held back
 *   for it, the CLI then says what is wrong.
 */
export type WindowsSandboxState = 'ready' | 'not-set-up' | 'not-offered' | 'unknown';

export async function windowsSandboxState(): Promise<WindowsSandboxState> {
  if (setUp) return 'ready';
  const { available, installed } = await windowsSandboxStatus();
  if (installed === true) {
    setUp = true;
    return 'ready';
  }
  if (available === false) return 'not-offered';
  if (installed === false) return 'not-set-up';
  return 'unknown';
}
