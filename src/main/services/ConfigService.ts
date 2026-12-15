/**
 * Configuration service for storing and retrieving app settings
 * Uses electron-store with safeStorage for secure API key storage
 */

import { safeStorage, dialog } from 'electron';

import { DEFAULT_EFFORT, isEffortLevel } from '../../shared/effort';
import {
  cleanSandboxLists,
  cleanSandboxPreferences,
  defaultSandboxPreferences,
  type ProjectSandboxLists,
  type SandboxPreferences,
} from '../../shared/sandbox';
import { DEFAULT_WHISPER_MODEL, WHISPER_AUTO_LANGUAGE } from '../../shared/speech';
import { AppConfig, AuthMethod, CompletionNotifications, DEFAULT_CONFIG, EffortLevel, ExecutionMode, LogLevel, ThinkingMode, UpdateChannel, WhisperModelId } from '../../shared/types';
import { ConfigurationError, ERROR_CODES } from '../errors';
import logger, { setLogLevel } from '../utils/logger';

/**
 * Configuration values stored by electron-store.
 * Sensitive values (API keys, tokens) are stored encrypted.
 */
interface StoredConfig {
  encryptedApiKey?: string;
  encryptedOAuthToken?: string;
  /** Left by 0.25.0-rc.1/rc.2 only; removed on start. See forgetStoredCliCredentials. */
  encryptedOAuthCredentials?: string;
  /** See usesCliLogin. */
  oauthViaCliLogin?: boolean;
  /**
   * The last folders worked in, kept by 0.31.1 and before; removed on start.
   * Settings lists the projects of the discussions not archived instead
   * (ConversationService.projectFolders), and nothing else read it.
   */
  recentProjects?: string[];
  authMethod: AuthMethod;
  workingDirectory: string;
  theme: 'light' | 'dark' | 'system';
  fontSize: number;
  lineHeight: number;
  logLevel: LogLevel;
  selectedModel: string;
  enableNotifications: boolean;
  completionNotifications: CompletionNotifications;
  lastConversationId: string;
  updateChannel: UpdateChannel;
  executionMode: ExecutionMode;
  thinkingMode: ThinkingMode;
  effortLevel: EffortLevel;
  speechEnabled: boolean;
  speechModel: WhisperModelId;
  speechLanguage: string;
  switchModelsOnFlag: boolean;
  strictModelEnforcement: boolean;
  autoContinueAtUsageLimit: boolean;
  sandbox?: SandboxPreferences;
  projectSandboxes?: Record<string, ProjectSandboxLists>;
}

/**
 * Interface matching electron-store API for type safety.
 * electron-store extends Conf which provides these methods.
 * We use [key: string]: unknown to satisfy Record<string, unknown> constraint.
 */
interface TypedStore {
  get<K extends keyof StoredConfig>(key: K): StoredConfig[K] | undefined;
  get<K extends keyof StoredConfig>(key: K, defaultValue: StoredConfig[K]): StoredConfig[K];
  set<K extends keyof StoredConfig>(key: K, value: StoredConfig[K]): void;
  delete<K extends keyof StoredConfig>(key: K): void;
  clear(): void;
  readonly store: StoredConfig;
}

type StoreInstance = TypedStore | null;

export class ConfigService {
  private store: StoreInstance = null;
  private initPromise: Promise<void> | null = null;
  private isInitialized: boolean = false;
  private workingDirectoryListeners: Set<(directory: string) => void> = new Set();

  constructor() {
    // Don't start initialization in constructor - let ensureInitialized handle it
    // This avoids race conditions when multiple callers try to initialize
  }

  /**
   * Subscribe to working-directory changes. Fires after the new directory is
   * persisted. Used by main process to rewire the file watcher and git
   * watcher to whichever directory the active conversation/session uses,
   * so callers don't have to know about those services.
   *
   * Returns an unsubscribe function.
   */
  onWorkingDirectoryChange(callback: (directory: string) => void): () => void {
    this.workingDirectoryListeners.add(callback);
    return () => {
      this.workingDirectoryListeners.delete(callback);
    };
  }

  private async initialize(): Promise<void> {
    if (this.isInitialized) {
      return;
    }

    try {
      // Dynamic import for ESM-only electron-store v10
      const { default: Store } = await import('electron-store');
      // Cast to our TypedStore interface for type safety while maintaining
      // compatibility with electron-store's complex generic types
      this.store = new Store({
        name: 'config',
        defaults: {
          authMethod: 'none',
          workingDirectory: '',
          theme: 'system',
          fontSize: 14,
          lineHeight: 1.6,
          logLevel: 'warn',
          selectedModel: '',
          enableNotifications: true,
          completionNotifications: 'all-done',
          lastConversationId: '',
          updateChannel: 'stable',
          executionMode: 'sdk',
          thinkingMode: 'auto',
          effortLevel: DEFAULT_EFFORT,
          speechEnabled: false,
          speechModel: DEFAULT_WHISPER_MODEL,
          speechLanguage: WHISPER_AUTO_LANGUAGE,
          switchModelsOnFlag: true,
          strictModelEnforcement: false,
          autoContinueAtUsageLimit: true,
        },
      }) as unknown as TypedStore;
      this.store.delete('recentProjects');
      this.isInitialized = true;
      // Note: Don't clear initPromise here - keep it so concurrent callers can await it

      // Apply log level from config on startup
      const storedLogLevel = this.store.get('logLevel', 'info') as LogLevel;
      setLogLevel(storedLogLevel);

      logger.info('ConfigService initialized');
    } catch (error) {
      // Clear promise on failure so retry is possible
      this.initPromise = null;
      logger.error('Failed to initialize ConfigService', error);
      throw error;
    }
  }

  /**
   * Ensure store is initialized before use.
   * Thread-safe: multiple concurrent calls will all await the same initialization.
   */
  async ensureInitialized(): Promise<void> {
    if (this.isInitialized) {
      return;
    }
    // Create promise only if not already initializing
    if (!this.initPromise) {
      this.initPromise = this.initialize();
    }
    await this.initPromise;
  }

  /**
   * Get the full app configuration
   */
  async getConfig(): Promise<AppConfig> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_LOAD_FAILED);

    const storedConfig = this.store.store;

    let apiKey = '';
    try {
      apiKey = await this.getApiKey();
    } catch (error) {
      logger.warn('Failed to decrypt API key — re-authentication required', error);
    }

    let oauthToken = '';
    try {
      oauthToken = await this.getOAuthToken();
    } catch (error) {
      logger.warn('Failed to decrypt OAuth token — re-authentication required', error);
    }

    return {
      ...DEFAULT_CONFIG,
      ...storedConfig,
      apiKey,
      oauthToken,
      sandbox: this.sandboxPreferencesFrom(storedConfig.sandbox),
      projectSandboxes: this.projectSandboxesFrom(storedConfig.projectSandboxes),
    };
  }

  /**
   * The sandbox preferences as stored, cleaned; the default for a config
   * that never set them (defaultSandboxPreferences). Read whole: a stored
   * value missing a list, or holding entries the sandbox does not take, is
   * given the rest from the default rather than handed to the CLI as it is.
   */
  private sandboxPreferencesFrom(stored: unknown): SandboxPreferences {
    const fallback = defaultSandboxPreferences();
    if (!stored || typeof stored !== 'object') return fallback;
    const s = stored as Partial<Record<keyof SandboxPreferences, unknown>>;
    const list = (v: unknown, d: string[]) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : d);
    return cleanSandboxPreferences({
      enabledByDefault: typeof s.enabledByDefault === 'boolean' ? s.enabledByDefault : fallback.enabledByDefault,
      editWithoutAskingByDefault: typeof s.editWithoutAskingByDefault === 'boolean'
        ? s.editWithoutAskingByDefault
        : fallback.editWithoutAskingByDefault,
      readAnywhereByDefault: typeof s.readAnywhereByDefault === 'boolean'
        ? s.readAnywhereByDefault
        : fallback.readAnywhereByDefault,
      allowedDomains: list(s.allowedDomains, fallback.allowedDomains),
      allowWrite: list(s.allowWrite, fallback.allowWrite),
    });
  }

  /** The sandbox preferences: see sandboxPreferencesFrom. */
  async getSandboxPreferences(): Promise<SandboxPreferences> {
    await this.ensureInitialized();
    return this.sandboxPreferencesFrom(this.store?.get('sandbox'));
  }

  /**
   * Every project's own sandbox additions as stored, each cleaned as the
   * sandbox takes it; a project left with no entry is dropped.
   */
  private projectSandboxesFrom(stored: unknown): Record<string, ProjectSandboxLists> {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
    const projects: Record<string, ProjectSandboxLists> = {};
    for (const [folder, lists] of Object.entries(stored as Record<string, unknown>)) {
      if (!lists || typeof lists !== 'object') continue;
      const clean = cleanSandboxLists(lists as Partial<Record<keyof ProjectSandboxLists, unknown>>);
      if (clean.allowedDomains.length > 0 || clean.allowWrite.length > 0) projects[folder] = clean;
    }
    return projects;
  }

  /** What a project adds to the sandbox for its discussions: see ProjectSandboxLists. */
  async getProjectSandbox(folder: string): Promise<ProjectSandboxLists> {
    await this.ensureInitialized();
    return this.projectSandboxesFrom(this.store?.get('projectSandboxes'))[folder] ?? { allowedDomains: [], allowWrite: [] };
  }

  /**
   * Update configuration (partial update)
   */
  async setConfig(config: Partial<AppConfig>): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_SAVE_FAILED);

    const { apiKey, oauthToken, ...rest } = config;
    // Stored as the sandbox will take it, whatever the caller sent.
    if (rest.sandbox !== undefined) rest.sandbox = this.sandboxPreferencesFrom(rest.sandbox);
    if (rest.projectSandboxes !== undefined) rest.projectSandboxes = this.projectSandboxesFrom(rest.projectSandboxes);

    // Store API key securely if provided
    if (apiKey !== undefined) {
      await this.setApiKey(apiKey);
    }

    // Store OAuth token securely if provided
    if (oauthToken !== undefined) {
      await this.setOAuthToken(oauthToken);
    }

    // Capture old working directory before mutating so we only fire the event
    // when the value actually changed (renderer often re-saves the same value).
    const previousWorkingDirectory = this.store.get('workingDirectory', '') as string;

    // Store other config values
    Object.entries(rest).forEach(([key, value]) => {
      if (value !== undefined) {
        this.store!.set(key as keyof StoredConfig, value as StoredConfig[keyof StoredConfig]);
      }
    });

    // Apply log level change immediately
    if (rest.logLevel !== undefined) {
      setLogLevel(rest.logLevel);
    }

    // Fire working-directory change so file/git watchers can retarget.
    if (rest.workingDirectory !== undefined && rest.workingDirectory !== previousWorkingDirectory) {
      this.emitWorkingDirectoryChange(rest.workingDirectory);
    }

    logger.info('Config updated', { keys: Object.keys(config) });
  }

  /**
   * Notify subscribers of a working-directory change. Each listener gets the
   * new directory. Errors in listeners are swallowed so one bad subscriber
   * can't block others.
   */
  private emitWorkingDirectoryChange(directory: string): void {
    for (const listener of this.workingDirectoryListeners) {
      try {
        listener(directory);
      } catch (err) {
        logger.warn('workingDirectory listener threw', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Set an encrypted value in the store
   * @param key - Must be 'encryptedApiKey' or 'encryptedOAuthToken'
   * @param value - The value to encrypt and store
   * @throws Error if encryption is not available
   */
  private async setEncryptedValue(key: 'encryptedApiKey' | 'encryptedOAuthToken', value: string): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_SAVE_FAILED);

    if (!value) {
      this.store.delete(key);
      return;
    }

    if (!safeStorage.isEncryptionAvailable()) {
      // Fallback to plain text storage when keyring is unavailable (Linux without gnome-keyring, etc.)
      // Ask user for confirmation before storing insecurely (async to avoid freezing app)
      const keyDescription = key === 'encryptedApiKey' ? 'API Key' : 'OAuth Token';

      const { response } = await dialog.showMessageBox({
        type: 'warning',
        title: 'Secure Storage Unavailable',
        message: `Cannot encrypt your ${keyDescription} securely`,
        detail: 'Your system does not have a keyring daemon running (e.g., gnome-keyring, kwallet).\n\n' +
          `If you continue, your ${keyDescription} will be stored in PLAIN TEXT on disk, which is less secure.\n\n` +
          'To enable secure storage on Linux, install and start gnome-keyring or kwallet.',
        buttons: ['Store Insecurely', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      });

      if (response === 1) {
        // User cancelled
        logger.info('User declined to store credentials insecurely');
        throw new ConfigurationError(
          'Secure storage is not available and user declined insecure storage. Please install a keyring daemon.',
          ERROR_CODES.AUTH_ENCRYPTION_UNAVAILABLE
        );
      }

      // User accepted insecure storage
      logger.warn(`SafeStorage encryption not available, storing ${key} without encryption (INSECURE) - user approved`);
      this.store.set(key, `plain:${value}`);
      return;
    }

    try {
      const encrypted = safeStorage.encryptString(value);
      this.store.set(key, encrypted.toString('base64'));
      logger.debug(`${key} stored securely`, { length: value.length });
    } catch (error) {
      logger.error(`Failed to encrypt ${key}`, error);
      throw new ConfigurationError(`Failed to encrypt ${key}: ${error instanceof Error ? error.message : 'Unknown error'}`, ERROR_CODES.CONFIG_SAVE_FAILED, error);
    }
  }

  /**
   * Get an encrypted value from the store
   * @param key - Must be 'encryptedApiKey' or 'encryptedOAuthToken'
   * @returns Decrypted value or empty string if not found
   */
  private async getEncryptedValue(key: 'encryptedApiKey' | 'encryptedOAuthToken'): Promise<string> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_LOAD_FAILED);

    const storedValue = this.store.get(key) as string | undefined;
    if (!storedValue) {
      return '';
    }

    // Check if this is a plain text fallback value (from when encryption wasn't available)
    if (storedValue.startsWith('plain:')) {
      logger.warn(`Retrieving ${key} from plain text storage (INSECURE)`);
      return storedValue.slice(6); // Remove 'plain:' prefix
    }

    if (!safeStorage.isEncryptionAvailable()) {
      logger.error(`SafeStorage encryption not available, cannot decrypt ${key}`);
      throw new ConfigurationError('SafeStorage encryption is not available. Cannot decrypt credentials.', ERROR_CODES.AUTH_ENCRYPTION_UNAVAILABLE);
    }

    try {
      const decrypted = safeStorage.decryptString(Buffer.from(storedValue, 'base64'));
      logger.debug(`${key} retrieved from secure storage`, { length: decrypted.length });
      return decrypted;
    } catch (error) {
      logger.error(`Failed to decrypt ${key}`, error);
      // Clear the corrupted value to prevent repeated failures
      this.store.delete(key);
      await this.updateAuthMethod();
      throw new ConfigurationError(
        `Failed to decrypt ${key}. Your credentials may have been corrupted. Please log in again.`,
        ERROR_CODES.AUTH_ENCRYPTION_UNAVAILABLE,
        error
      );
    }
  }

  /**
   * Get API key (decrypted)
   */
  async getApiKey(): Promise<string> {
    return this.getEncryptedValue('encryptedApiKey');
  }

  /**
   * Set API key (encrypted) and update authMethod accordingly
   */
  async setApiKey(apiKey: string): Promise<void> {
    await this.setEncryptedValue('encryptedApiKey', apiKey);
    await this.updateAuthMethod();
  }

  /**
   * Check if API key is configured
   */
  async hasApiKey(): Promise<boolean> {
    await this.ensureInitialized();
    if (!this.store) return false;
    return !!this.store.get('encryptedApiKey');
  }

  /**
   * Get OAuth token (decrypted)
   */
  async getOAuthToken(): Promise<string> {
    return this.getEncryptedValue('encryptedOAuthToken');
  }

  /**
   * Set OAuth token (encrypted) and update authMethod accordingly
   */
  async setOAuthToken(token: string): Promise<void> {
    await this.setEncryptedValue('encryptedOAuthToken', token);
    await this.updateAuthMethod();
  }

  /**
   * Check if OAuth token is configured
   */
  async hasOAuthToken(): Promise<boolean> {
    await this.ensureInitialized();
    if (!this.store) return false;
    return !!this.store.get('encryptedOAuthToken');
  }

  /**
   * Whether the OAuth login is the Claude CLI's own (`claude auth login`, in
   * the CLI's config directory) rather than a bare token Philibert passes to
   * it (`setup-token`, before). The stored token is then only the record
   * that Philibert is logged in; the CLI's credentials are the login itself.
   */
  async usesCliLogin(): Promise<boolean> {
    await this.ensureInitialized();
    if (!this.store) return false;
    return this.store.get('oauthViaCliLogin') === true;
  }

  async setUsesCliLogin(value: boolean): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_SAVE_FAILED);
    this.store.set('oauthViaCliLogin', value);
  }

  /**
   * Drop the copy of the CLI's credentials that 0.25.0-rc.1 and rc.2 kept
   * (encrypted) in this store, and say whether there was one. Nothing reads
   * it any more: the CLI's own file is the login.
   */
  async forgetStoredCliCredentials(): Promise<boolean> {
    await this.ensureInitialized();
    if (!this.store) return false;
    const had = !!this.store.get('encryptedOAuthCredentials');
    this.store.delete('encryptedOAuthCredentials');
    return had;
  }

  /**
   * Check if any authentication is configured
   */
  async hasAuth(): Promise<boolean> {
    return (await this.hasApiKey()) || (await this.hasOAuthToken());
  }

  /**
   * Update authMethod based on current credentials.
   * OAuth takes priority over API key.
   */
  private async updateAuthMethod(): Promise<void> {
    if (!this.store) return;

    const hasOAuth = await this.hasOAuthToken();
    const hasApiKey = await this.hasApiKey();

    let authMethod: AuthMethod;
    if (hasOAuth) {
      authMethod = 'oauth';
    } else if (hasApiKey) {
      authMethod = 'api-key';
    } else {
      authMethod = 'none';
    }

    this.store.set('authMethod', authMethod);
    logger.debug('authMethod updated', { authMethod });
  }

  /**
   * Clear all authentication credentials and reset authMethod
   */
  async logout(): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) return;

    this.store.delete('encryptedApiKey');
    this.store.delete('encryptedOAuthToken');
    this.store.delete('encryptedOAuthCredentials');
    this.store.delete('oauthViaCliLogin');
    this.store.set('authMethod', 'none');

    logger.info('User logged out, credentials cleared');
  }

  /**
   * Get working directory
   */
  async getWorkingDirectory(): Promise<string> {
    await this.ensureInitialized();
    if (!this.store) return '';
    return this.store.get('workingDirectory', '');
  }

  /**
   * Set the working directory, telling those listening when it changed.
   */
  async setWorkingDirectory(directory: string): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_SAVE_FAILED);

    const previous = this.store.get('workingDirectory', '') as string;
    this.store.set('workingDirectory', directory);

    if (directory !== previous) {
      this.emitWorkingDirectoryChange(directory);
    }

    logger.info('Working directory updated', { directory });
  }

  /**
   * Get theme preference
   */
  async getTheme(): Promise<'light' | 'dark' | 'system'> {
    await this.ensureInitialized();
    if (!this.store) return 'system';
    return this.store.get('theme', 'system');
  }

  /**
   * Get selected model
   */
  async getSelectedModel(): Promise<string> {
    await this.ensureInitialized();
    if (!this.store) return '';
    return this.store.get('selectedModel', '');
  }

  /**
   * Set selected model
   */
  async setSelectedModel(model: string): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_SAVE_FAILED);

    this.store.set('selectedModel', model);
    logger.info('Selected model updated', { model: model || '(SDK default)' });
  }

  /**
   * Whether Claude Code may switch models on its own when a safety classifier
   * flags a message. Mirrors the CLI's own `switchModelsOnFlag` setting:
   * "When safeguards flag a message, automatically switch to a different model
   * to keep chatting. When off, your session will pause instead."
   *
   * Defaults to true to match Claude Code. Turning it off is the way to
   * guarantee the selected model is the only model that ever runs.
   */
  async getSwitchModelsOnFlag(): Promise<boolean> {
    await this.ensureInitialized();
    if (!this.store) return true;
    return this.store.get('switchModelsOnFlag', true);
  }

  async setSwitchModelsOnFlag(enabled: boolean): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_SAVE_FAILED);

    this.store.set('switchModelsOnFlag', enabled);
    logger.info('Model auto-switch on flag changed', { enabled });
  }

  /**
   * Whether to restrict the whole session — sub-agents included — to the
   * selected model via the CLI's `availableModels` allowlist.
   *
   * Off by default because it is stricter than Claude Code: Claude Code lets a
   * sub-agent run its own model when its definition names one. Turning it on
   * makes the CLI refuse any other model, including a server-proposed
   * refusal-fallback target ("Server refusal-fallback target … is not in the
   * availableModels allowlist; declining the swap").
   */
  async getStrictModelEnforcement(): Promise<boolean> {
    await this.ensureInitialized();
    if (!this.store) return false;
    return this.store.get('strictModelEnforcement', false);
  }

  async setStrictModelEnforcement(enabled: boolean): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_SAVE_FAILED);

    this.store.set('strictModelEnforcement', enabled);
    logger.info('Strict model enforcement changed', { enabled });
  }

  /**
   * Get update channel
   */
  async getUpdateChannel(): Promise<UpdateChannel> {
    await this.ensureInitialized();
    if (!this.store) return 'stable';
    return this.store.get('updateChannel', 'stable');
  }

  /**
   * Set update channel
   */
  async setUpdateChannel(channel: UpdateChannel): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_SAVE_FAILED);

    this.store.set('updateChannel', channel);
    logger.info('Update channel changed', { channel });
  }

  /**
   * Get execution mode
   */
  async getExecutionMode(): Promise<ExecutionMode> {
    await this.ensureInitialized();
    if (!this.store) return 'sdk';
    return this.store.get('executionMode', 'sdk');
  }

  /**
   * Set execution mode
   */
  async setExecutionMode(mode: ExecutionMode): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_SAVE_FAILED);

    this.store.set('executionMode', mode);
    logger.info('Execution mode changed', { mode });
  }

  /**
   * Get thinking mode
   */
  async getThinkingMode(): Promise<ThinkingMode> {
    await this.ensureInitialized();
    if (!this.store) return 'auto';
    return this.store.get('thinkingMode', 'auto');
  }

  /**
   * Set thinking mode
   */
  async setThinkingMode(mode: ThinkingMode): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_SAVE_FAILED);

    this.store.set('thinkingMode', mode);
    logger.info('Thinking mode changed', { mode });
  }

  /**
   * Get the requested reasoning effort level.
   *
   * This is what the user asked for, not necessarily what a given model will
   * run at — callers clamp it to the selected model's supported set with
   * `clampEffort` from @shared/effort.
   */
  async getEffortLevel(): Promise<EffortLevel> {
    await this.ensureInitialized();
    if (!this.store) return DEFAULT_EFFORT;
    const stored = this.store.get('effortLevel', DEFAULT_EFFORT);
    // A store written by an older build, or hand-edited, can hold anything.
    return isEffortLevel(stored) ? stored : DEFAULT_EFFORT;
  }

  /**
   * Set the requested reasoning effort level.
   */
  async setEffortLevel(level: EffortLevel): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) throw new ConfigurationError('Store not initialized', ERROR_CODES.CONFIG_SAVE_FAILED);

    this.store.set('effortLevel', level);
    logger.info('Effort level changed', { level });
  }

  /**
   * Clear all stored data
   */
  async clear(): Promise<void> {
    await this.ensureInitialized();
    if (!this.store) return;
    this.store.clear();
    logger.info('Config cleared');
  }
}

export default ConfigService;
