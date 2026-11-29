/**
 * Resource Paths Utility
 *
 * Centralized utility for computing resource paths in Electron apps.
 * Handles differences between development and packaged environments,
 * and platform-specific paths (Windows vs Unix).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { app } from 'electron';

/**
 * Get the base resources path for the application.
 *
 * In packaged apps: process.resourcesPath (e.g., /path/to/app/resources)
 * In development: directory containing the app (e.g., /path/to/project)
 */
export function getResourcesPath(): string {
  return process.resourcesPath || path.dirname(app.getAppPath());
}

/**
 * Windows-specific resource paths.
 *
 * Git-bash is extracted by the NSIS installer during installation (elevated).
 * Node.js is bundled as a standalone exe. For "All Users" installs the
 * resources dir is under C:\Program Files\ (read-only at runtime); the app
 * only reads from it, never writes.
 */
export const WindowsPaths = {
  getBundledNodeExe(): string {
    return path.join(getResourcesPath(), 'node.exe');
  },

  hasBundledNode(): boolean {
    return fs.existsSync(this.getBundledNodeExe());
  },

  _findExtractedGitBash(): string | null {
    const dir = path.join(getResourcesPath(), 'git-bash');
    if (fs.existsSync(path.join(dir, 'usr', 'bin', 'bash.exe'))) {
      return dir;
    }
    return null;
  },

  isResourcesWritable(): boolean {
    try {
      fs.accessSync(getResourcesPath(), fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  },

  getGitBashExtractionDir(): string {
    return path.join(getResourcesPath(), 'git-bash');
  },

  getGitBashDir(): string {
    return this._findExtractedGitBash() || this.getGitBashExtractionDir();
  },

  getGitBashBinDir(): string {
    return path.join(this.getGitBashDir(), 'usr', 'bin');
  },

  getGitBashMingwBin(): string {
    return path.join(this.getGitBashDir(), 'mingw64', 'bin');
  },

  getBashExe(): string {
    return path.join(this.getGitBashBinDir(), 'bash.exe');
  },

  // Standard Git for Windows wrapper at <bundle>/cmd/git.exe — sets up
  // environment and dispatches to mingw64/libexec/git-core/git.exe.
  getGitExe(): string {
    return path.join(this.getGitBashDir(), 'cmd', 'git.exe');
  },

  hasBundledGit(): boolean {
    return this._findExtractedGitBash() !== null && fs.existsSync(this.getGitExe());
  },

  hasBundledGitBash(): boolean {
    return this._findExtractedGitBash() !== null;
  },

  getGitBashArchive(): string {
    return path.join(getResourcesPath(), 'git-bash.tar.bz2');
  },

  getGitBashVersionFile(): string {
    return path.join(getResourcesPath(), 'version.txt');
  },

  getExtractedVersionFile(): string {
    return path.join(this.getGitBashDir(), '.version');
  },

  getBundleTypeFile(): string {
    return path.join(getResourcesPath(), 'bundle-type.txt');
  },

  getBundleType(): 'online' | 'offline' {
    try {
      const bundleTypeFile = this.getBundleTypeFile();
      if (fs.existsSync(bundleTypeFile)) {
        const content = fs.readFileSync(bundleTypeFile, 'utf8').trim();
        if (content === 'online') {
          return 'online';
        }
      }
    } catch {
      // Default to offline
    }
    return 'offline';
  },

  isOnlineBundle(): boolean {
    return this.getBundleType() === 'online';
  },

  buildEnhancedPath(currentPath: string = ''): string {
    const basePath = currentPath || process.env.PATH || '';
    return `${this.getGitBashBinDir()};${this.getGitBashMingwBin()};${basePath}`;
  },
};

/**
 * Bundled whisper-cli paths, for local speech-to-text.
 *
 * The binary is compiled by the `vendor:whisper:*` CI jobs (whisper.cpp ships
 * no prebuilt binaries) and packaged under `resources/whisper/<platform>/`.
 * In development it is fetched into `vendor/whisper/<platform>/` by
 * `npm run fetch:whisper`, so both layouts are searched.
 */
export const WhisperPaths = {
  /** Platform directory name, matching what the vendor jobs publish. */
  platformDir(): string {
    return process.platform === 'win32' ? 'win32-x64' : 'linux-x64';
  },

  binaryName(): string {
    return process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  },

  getBundledBinaryPaths(): string[] {
    const platform = this.platformDir();
    const name = this.binaryName();
    return [
      // Packaged: an extraResource, so outside the asar entirely.
      path.join(getResourcesPath(), 'whisper', platform, name),
      // Development: whatever fetch:whisper put in the working tree.
      path.join(app.getAppPath(), 'vendor', 'whisper', platform, name),
    ];
  },

  /**
   * The bundled binary, or null when speech-to-text is not available in this
   * build. Null is a normal state, not an error: a build made before the
   * vendor job ran simply has no binary, and the feature reports itself
   * unavailable rather than failing at record time.
   */
  findBundledBinary(): string | null {
    for (const candidate of this.getBundledBinaryPaths()) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  },
};

/**
 * Claude CLI paths
 */
export const ClaudeCliPaths = {
  getBundledCliPaths(): string[] {
    const resourcesPath = getResourcesPath();
    const asarUnpacked = path.join(resourcesPath, 'app.asar.unpacked', 'node_modules', '@anthropic-ai', 'claude-code');
    const devPath = path.join(app.getAppPath(), 'node_modules', '@anthropic-ai', 'claude-code');

    return [
      path.join(asarUnpacked, 'bin', 'claude.exe'),
      path.join(devPath, 'bin', 'claude.exe'),
      path.join(asarUnpacked, 'cli-wrapper.cjs'),
      path.join(devPath, 'cli-wrapper.cjs'),
      path.join(asarUnpacked, 'cli.js'),
      path.join(devPath, 'cli.js'),
    ];
  },

  findBundledCli(): string | null {
    for (const cliPath of this.getBundledCliPaths()) {
      if (fs.existsSync(cliPath)) {
        return cliPath;
      }
    }
    return null;
  },

  isNativeBinary(cliPath: string): boolean {
    return cliPath.endsWith('claude.exe') && !cliPath.endsWith('.cjs') && !cliPath.endsWith('.js');
  },
};

/**
 * Channel mode resource paths.
 */
export const ChannelPaths = {
  getChannelServerScript(): string | null {
    return ChannelPaths.findScript('channel-server.cjs');
  },

  /** Channel mode's file protection hook (channel/file-protection-hook). */
  getFileProtectionHookScript(): string | null {
    return ChannelPaths.findScript('file-protection-hook.cjs');
  },

  /** A script built beside the app: in its resources once packaged, in out/ in development. */
  findScript(name: string): string | null {
    const candidates = [
      path.join(getResourcesPath(), name),
      path.join(app.getAppPath(), 'out', name),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return null;
  },
};

/**
 * The CLI config directory 0.25.0-rc.1 and rc.2 gave the Claude CLI
 * (CLAUDE_CONFIG_DIR). Only read on start, to move out what was put there;
 * the CLI now runs with its normal directory. See cliCredentials.ts.
 */
export function getSeparateCliConfigDir(): string {
  return path.join(app.getPath('userData'), 'claude-config');
}

export function getChannelSessionsDir(): string {
  return path.join(app.getPath('userData'), 'channel-sessions');
}
