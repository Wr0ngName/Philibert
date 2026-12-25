/**
 * Preload script - exposes secure API to renderer via contextBridge
 */

import { contextBridge, ipcRenderer } from 'electron';

import type { ElectronAPI } from '../shared/preload-api';
import type { SystemPromptChoice } from '../shared/system-prompt';
import { IPC_CHANNELS, ActionResponse, type AllowedToolStatus, type AskUserQuestionResponse, type DiscussionSettings, type McpServerInput, type MessageImage, type ProjectPermissionEntry, type PromptDeliveryState, type RendererLogEntry, type SessionPermissionEntry, type SessionSchedule, type ToolCaptureData, type ToolResultData, type UsageLimitStop, type UsageWarning } from '../shared/types';

// Create the API object that will be exposed to the renderer
const electronAPI: ElectronAPI = {
  // Claude operations - all operations now include conversationId for multi-instance support
  claude: {
    send: (
      conversationId: string,
      message: string,
      workingDir: string,
      resumeSessionId: string | undefined,
      images: MessageImage[] | undefined,
      settings: DiscussionSettings,
    ) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.CLAUDE_SEND, conversationId, message, workingDir, resumeSessionId, images, settings,
      ),

    sendDuringTurn: (conversationId: string, message: string, images?: MessageImage[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_SEND_DURING_TURN, conversationId, message, images),

    cancelDuringTurn: (conversationId: string, uuid: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_CANCEL_DURING_TURN, conversationId, uuid),

    onPromptDelivery: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        uuid: string,
        state: PromptDeliveryState,
      ) => callback(conversationId, uuid, state);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_PROMPT_DELIVERY, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_PROMPT_DELIVERY, handler);
    },

    approve: (
      conversationId: string,
      actionId: string,
      updatedInput?: Record<string, unknown>,
      alwaysAllow?: boolean,
      chosenScope?: string,
      chosenVariant?: string
    ) => ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_APPROVE, conversationId, actionId, updatedInput, alwaysAllow, chosenScope, chosenVariant),

    reject: (conversationId: string, actionId: string, message?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_REJECT, conversationId, actionId, message),

    answerQuestion: (response: AskUserQuestionResponse) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_USER_QUESTION_ANSWER, response),

    respondToAction: (response: ActionResponse) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_ACTION_RESPONSE, response),

    abort: (conversationId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_ABORT, conversationId),

    stopTask: (conversationId: string, taskId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_STOP_TASK, conversationId, taskId),

    backgroundTask: (conversationId: string, toolUseId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_BACKGROUND_TASK, conversationId, toolUseId),

    readTaskOutput: (conversationId: string, taskId: string, sdkSessionId: string | undefined, fromByte: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_READ_TASK_OUTPUT, conversationId, taskId, sdkSessionId, fromByte),

    getAgentTranscript: (conversationId: string, agentId: string, sdkSessionId: string | undefined) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_GET_AGENT_TRANSCRIPT, conversationId, agentId, sdkSessionId),

    getCommands: () => ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_GET_COMMANDS),

    getAgents: () => ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_GET_AGENTS),

    previewRewind: (conversationId, messageUuid) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_REWIND_PREVIEW, conversationId, messageUuid),

    applyRewind: (conversationId, messageUuid, scope, sdkSessionId) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_REWIND_APPLY, conversationId, messageUuid, scope, sdkSessionId),

    getModels: () => ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_GET_MODELS),

    getActiveQueries: () => ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_GET_ACTIVE_QUERIES),

    // Event listeners now receive conversationId as first parameter
    onChunk: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, conversationId: string, chunk: string) =>
        callback(conversationId, chunk);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_CHUNK, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_CHUNK, handler);
    },

    onToolUse: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        action: Parameters<typeof callback>[1]
      ) => callback(conversationId, action);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_TOOL_USE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_TOOL_USE, handler);
    },

    onError: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, conversationId: string, error: string) =>
        callback(conversationId, error);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_ERROR, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_ERROR, handler);
    },

    onDone: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, conversationId: string) =>
        callback(conversationId);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_DONE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_DONE, handler);
    },

    onTurnStarted: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, conversationId: string) =>
        callback(conversationId);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_TURN_STARTED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_TURN_STARTED, handler);
    },

    onSlashCommands: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        commands: Parameters<typeof callback>[1]
      ) => callback(conversationId, commands);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_SLASH_COMMANDS, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_SLASH_COMMANDS, handler);
    },

    onModelsChanged: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        models: Parameters<typeof callback>[0]
      ) => callback(models);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_MODEL_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_MODEL_CHANGED, handler);
    },

    onActiveModel: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        model: string
      ) => callback(conversationId, model);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_ACTIVE_MODEL, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_ACTIVE_MODEL, handler);
    },

    onSubagentActivity: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        activity: Parameters<typeof callback>[1]
      ) => callback(conversationId, activity);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_SUBAGENT_ACTIVITY, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_SUBAGENT_ACTIVITY, handler);
    },

    onTaskNotification: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        notification: Parameters<typeof callback>[1]
      ) => callback(conversationId, notification);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_TASK_NOTIFICATION, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_TASK_NOTIFICATION, handler);
    },

    onBackgroundTasksChanged: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        tasks: Parameters<typeof callback>[1]
      ) => callback(conversationId, tasks);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_BACKGROUND_TASKS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_BACKGROUND_TASKS_CHANGED, handler);
    },

    onUsageUpdate: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        usage: Parameters<typeof callback>[1]
      ) => callback(conversationId, usage);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_USAGE_UPDATE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_USAGE_UPDATE, handler);
    },

    onActiveQueriesChange: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        count: number,
        maxCount: number,
        processingCount: number,
        activeConversationIds: string[]
      ) => callback(count, maxCount, processingCount, activeConversationIds ?? []);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_ACTIVE_QUERIES, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_ACTIVE_QUERIES, handler);
    },

    onSystemNote: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        note: string
      ) => callback(conversationId, note);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_SYSTEM_NOTE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_SYSTEM_NOTE, handler);
    },

    onUsageLimit: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        stop: UsageLimitStop
      ) => callback(conversationId, stop);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_USAGE_LIMIT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_USAGE_LIMIT, handler);
    },

    onUsageWarning: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, warning: UsageWarning | null) => callback(warning);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_USAGE_WARNING, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_USAGE_WARNING, handler);
    },

    onSessionId: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        sessionId: string
      ) => callback(conversationId, sessionId);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_SESSION_ID, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_SESSION_ID, handler);
    },

    onSessionGone: (callback: (conversationId: string) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, conversationId: string) => callback(conversationId);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_SESSION_GONE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_SESSION_GONE, handler);
    },

    onSystemPromptRecorded: (callback: (conversationId: string, choice: SystemPromptChoice) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, conversationId: string, choice: SystemPromptChoice) => callback(conversationId, choice);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_SYSTEM_PROMPT_RECORDED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_SYSTEM_PROMPT_RECORDED, handler);
    },

    sessionExists: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_SESSION_EXISTS, sessionId),
    getSessionRetention: () => ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_GET_SESSION_RETENTION),

    setSessionRetention: (days: number) => ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_SET_SESSION_RETENTION, days),

    getSessionPermissions: (conversationId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_GET_SESSION_PERMISSIONS, conversationId),

    revokeSessionPermission: (conversationId: string, permissionId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_REVOKE_SESSION_PERMISSION, conversationId, permissionId),

    setEditWithoutAsking: (conversationId: string, on: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_SET_EDIT_WITHOUT_ASKING, conversationId, on),

    setReadAnywhere: (conversationId: string, on: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_SET_READ_ANYWHERE, conversationId, on),

    onPermissionsPending: (callback: (conversationId: string, waitingFor: string | null) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, conversationId: string, waitingFor: string | null) => callback(conversationId, waitingFor);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_PERMISSIONS_PENDING, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_PERMISSIONS_PENDING, handler);
    },

    applyPermissionsNow: (conversationId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_APPLY_PERMISSIONS_NOW, conversationId),

    discussionSettingsChanged: (conversationId: string, settings: DiscussionSettings) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_DISCUSSION_SETTINGS_CHANGED, conversationId, settings),

    onPermissionMode: (callback: (conversationId: string, mode: string) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, conversationId: string, mode: string) => callback(conversationId, mode);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_PERMISSION_MODE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_PERMISSION_MODE, handler);
    },

    clearSessionPermissions: (conversationId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_CLEAR_SESSION_PERMISSIONS, conversationId),

    seedSessionPermissions: (conversationId: string, entries: SessionPermissionEntry[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_SEED_SESSION_PERMISSIONS, conversationId, entries),

    onSessionSchedules: (callback: (conversationId: string, schedules: SessionSchedule[]) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, conversationId: string, schedules: SessionSchedule[]) =>
        callback(conversationId, schedules);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_SESSION_SCHEDULES, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_SESSION_SCHEDULES, handler);
    },

    onSessionPermissionsChanged: (callback: (conversationId: string, permissions: SessionPermissionEntry[]) => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        permissions: SessionPermissionEntry[]
      ) => callback(conversationId, permissions);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_SESSION_PERMISSIONS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_SESSION_PERMISSIONS_CHANGED, handler);
    },

    getProjectPermissions: (workingDirectory: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_GET_PROJECT_PERMISSIONS, workingDirectory),

    revokeProjectPermission: (workingDirectory: string, kind: ProjectPermissionEntry['kind'], value: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_REVOKE_PROJECT_PERMISSION, workingDirectory, kind, value),

    getToolGrants: (workingDirectory: string | null) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_GET_CHANGE_GRANTS, workingDirectory),

    onToolAllowed: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        actionId: string,
        status: AllowedToolStatus,
      ) => callback(conversationId, actionId, status);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_TOOL_ALLOWED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_TOOL_ALLOWED, handler);
    },

    onActionExpired: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        actionId: string
      ) => callback(conversationId, actionId);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_ACTION_EXPIRED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_ACTION_EXPIRED, handler);
    },

    onAsksWithdrawn: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        actionIds: string[]
      ) => callback(conversationId, actionIds);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_ASKS_WITHDRAWN, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_ASKS_WITHDRAWN, handler);
    },

    onToolCapture: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        capture: ToolCaptureData
      ) => callback(conversationId, capture);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_TOOL_CAPTURE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_TOOL_CAPTURE, handler);
    },

    onToolResult: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        conversationId: string,
        result: ToolResultData
      ) => callback(conversationId, result);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_TOOL_RESULT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_TOOL_RESULT, handler);
    },
  },

  // Git operations
  git: {
    status: (workingDir: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_STATUS, workingDir),

    fileChanges: (workingDir: string, filePath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_FILE_CHANGES, workingDir, filePath),

    commit: (workingDir: string, message: string, stageAll: boolean, expectedBranch?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_COMMIT, workingDir, message, stageAll, expectedBranch),

    pull: (workingDir: string, expectedBranch?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_PULL, workingDir, expectedBranch),

    push: (workingDir: string, expectedBranch?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_PUSH, workingDir, expectedBranch),

    fetch: (workingDir: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_FETCH, workingDir),

    listBranches: (workingDir: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_LIST_BRANCHES, workingDir),

    checkout: (workingDir: string, branchName: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_CHECKOUT, workingDir, branchName),

    createBranch: (workingDir: string, branchName: string, checkout: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_CREATE_BRANCH, workingDir, branchName, checkout),

    getIdentity: (workingDir: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_GET_IDENTITY, workingDir),

    setIdentity: (workingDir: string, name: string, email: string, scope: 'local' | 'global') =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_SET_IDENTITY, workingDir, name, email, scope),

    onStatusChanged: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        status: Parameters<typeof callback>[0]
      ) => callback(status);
      ipcRenderer.on(IPC_CHANNELS.GIT_STATUS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.GIT_STATUS_CHANGED, handler);
    },

    onCredentialRequest: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        request: Parameters<typeof callback>[0]
      ) => callback(request);
      ipcRenderer.on(IPC_CHANNELS.GIT_CREDENTIAL_REQUEST, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.GIT_CREDENTIAL_REQUEST, handler);
    },

    respondToCredentialRequest: (requestId, answer) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_CREDENTIAL_RESPOND, requestId, answer),
  },

  // File operations
  files: {
    selectDirectory: () => ipcRenderer.invoke(IPC_CHANNELS.FILES_SELECT_DIR),

    listDirectory: (directory: string, workingDirectory: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.FILES_LIST_DIRECTORY, directory, workingDirectory),

    read: (filePath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.FILES_READ, filePath),

    readImage: (reference: string, baseDir: string | null) =>
      ipcRenderer.invoke(IPC_CHANNELS.FILES_READ_IMAGE, reference, baseDir),

    open: (filePath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.FILES_OPEN, filePath),

    showInFolder: (path: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.FILES_SHOW_IN_FOLDER, path),

    onChange: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        changes: Parameters<typeof callback>[0]
      ) => callback(changes);
      ipcRenderer.on(IPC_CHANNELS.FILES_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.FILES_CHANGED, handler);
    },
  },

  // Config operations
  // MCP server management
  mcp: {
    list: (workingDirectory: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_LIST, workingDirectory),

    save: (workingDirectory: string, previousName: string | null, server: McpServerInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_SAVE, workingDirectory, previousName, server),

    remove: (workingDirectory: string, name: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_REMOVE, workingDirectory, name),

    setEnabled: (workingDirectory: string, name: string, enabled: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_SET_ENABLED, workingDirectory, name, enabled),

    checkCommand: (command: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_CHECK_COMMAND, command),

    getRuntimeInfo: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_GET_RUNTIME_INFO),

    pickExecutable: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_PICK_EXECUTABLE),

    pickFile: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_PICK_FILE),

    globalTools: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_GLOBAL_TOOLS),

    setOffEverywhere: (name, off) => ipcRenderer.invoke(IPC_CHANNELS.MCP_SET_OFF_EVERYWHERE, name, off),

    saveUserServer: (previousName, server) => ipcRenderer.invoke(IPC_CHANNELS.MCP_USER_SAVE, previousName, server),

    removeUserServer: (name) => ipcRenderer.invoke(IPC_CHANNELS.MCP_USER_REMOVE, name),

    projectTools: (workingDirectory) => ipcRenderer.invoke(IPC_CHANNELS.MCP_PROJECT_TOOLS, workingDirectory),

    setEnabledInProject: (workingDirectory, name, enabled) =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_SET_ENABLED_IN_PROJECT, workingDirectory, name, enabled),

    authorizeConnector: (name) => ipcRenderer.invoke(IPC_CHANNELS.MCP_CONNECTOR_AUTHORIZE, name),
  },

  config: {
    get: () => ipcRenderer.invoke(IPC_CHANNELS.CONFIG_GET),

    set: (config) => ipcRenderer.invoke(IPC_CHANNELS.CONFIG_SET, config),

    onChange: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        config: Parameters<typeof callback>[0]
      ) => callback(config);
      ipcRenderer.on(IPC_CHANNELS.CONFIG_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CONFIG_CHANGED, handler);
    },
  },

  // The Windows sandbox's one-time setup
  sandbox: {
    windowsStatus: () => ipcRenderer.invoke(IPC_CHANNELS.SANDBOX_WINDOWS_STATUS),

    installWindows: () => ipcRenderer.invoke(IPC_CHANNELS.SANDBOX_WINDOWS_INSTALL),

    foldersKeptReadOnly: (folders: string[]) => ipcRenderer.invoke(IPC_CHANNELS.SANDBOX_FOLDERS_KEPT_READ_ONLY, folders),
  },

  // Auth operations
  auth: {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_GET_STATUS),

    getAccount: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_GET_ACCOUNT),

    startOAuth: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_START_OAUTH),

    completeOAuth: (code: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_COMPLETE_OAUTH, code),

    cancelOAuth: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_CANCEL_OAUTH),

    logout: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_LOGOUT),

    onInvalidated: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.AUTH_INVALIDATED, handler);
      return () => { ipcRenderer.removeListener(IPC_CHANNELS.AUTH_INVALIDATED, handler); };
    },
  },

  // Conversation operations
  conversation: {
    listPage: (request) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_LIST_PAGE, request),

    archivedCount: (autoArchiveDays) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_ARCHIVED_COUNT, autoArchiveDays),

    projectFolders: (autoArchiveDays) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_PROJECT_FOLDERS, autoArchiveDays),

    summary: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SUMMARY, id),
    sandboxChoices: () => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SANDBOX_CHOICES),

    setArchived: (id: string, archived: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SET_ARCHIVED, id, archived),

    setUsageLimitWait: (id, wait) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SET_USAGE_LIMIT_WAIT, id, wait),

    restoreUsageLimitWaits: () =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_RESTORE_USAGE_LIMIT_WAITS),

    update: (update) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_UPDATE, update),

    getWindow: (id: string, limit: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_WINDOW, id, limit),

    getOlder: (id: string, beforeId: string, limit: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_OLDER, id, beforeId, limit),

    getNewer: (id: string, afterId: string, limit: number, untilId: string | null = null) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_NEWER, id, afterId, limit, untilId),

    getAround: (
      id: string, messageId: string, before: number, after: number, untilId: string | null = null,
    ) => ipcRenderer.invoke(
      IPC_CHANNELS.CONVERSATION_GET_AROUND, id, messageId, before, after, untilId,
    ),

    findToolCall: (id: string, toolUseBlockId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_FIND_TOOL_CALL, id, toolUseBlockId),

    saveImage: (conversationId: string, input: { base64: string; mediaType: string; label?: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.IMAGE_SAVE, conversationId, input),

    readImage: (conversationId: string, id: string, mediaType: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.IMAGE_READ, conversationId, id, mediaType),

    rename: (id: string, newTitle: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_RENAME, id, newTitle),

    delete: (id: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_DELETE, id),

    search: (query: string, scope: 'current' | 'all', currentConversationId: string | null) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SEARCH, query, scope, currentConversationId),
  },

  // Local speech-to-text
  speech: {
    getAvailability: () => ipcRenderer.invoke(IPC_CHANNELS.SPEECH_GET_AVAILABILITY),

    removeModelsExcept: (keep) => ipcRenderer.invoke(IPC_CHANNELS.SPEECH_REMOVE_MODELS_EXCEPT, keep),

    prepareModel: (model) => ipcRenderer.invoke(IPC_CHANNELS.SPEECH_PREPARE_MODEL, model),

    transcribe: (wav, model, language) =>
      ipcRenderer.invoke(IPC_CHANNELS.SPEECH_TRANSCRIBE, wav, model, language),

    onModelProgress: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        progress: Parameters<typeof callback>[0]
      ) => callback(progress);
      ipcRenderer.on(IPC_CHANNELS.SPEECH_MODEL_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SPEECH_MODEL_PROGRESS, handler);
    },
  },

  // About dialog information
  about: {
    getInfo: () => ipcRenderer.invoke(IPC_CHANNELS.ABOUT_GET_INFO),
  },

  // Update operations
  update: {
    check: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_CHECK),

    download: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_DOWNLOAD),

    install: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_INSTALL),

    onAvailable: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        info: Parameters<typeof callback>[0]
      ) => callback(info);
      ipcRenderer.on(IPC_CHANNELS.UPDATE_AVAILABLE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_AVAILABLE, handler);
    },

    onProgress: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        progress: Parameters<typeof callback>[0]
      ) => callback(progress);
      ipcRenderer.on(IPC_CHANNELS.UPDATE_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_PROGRESS, handler);
    },

    onDownloaded: (callback) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.UPDATE_DOWNLOADED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_DOWNLOADED, handler);
    },
  },

  // Window operations
  window: {
    minimize: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_MINIMIZE),

    maximize: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_MAXIMIZE),

    close: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_CLOSE),

    /**
     * Called when the window is closing, so the renderer can persist
     * anything unsaved. The close is held open until `flushComplete` is
     * called (or the main process gives up waiting), so this must always
     * answer.
     */
    onFlushBeforeClose: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.WINDOW_FLUSH_BEFORE_CLOSE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_FLUSH_BEFORE_CLOSE, handler);
    },

    flushComplete: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_FLUSH_COMPLETE),

    setAttentionNeeded: (needed: boolean) => ipcRenderer.send(IPC_CHANNELS.WINDOW_ATTENTION, needed),
  },

  log: {
    write: (entry: RendererLogEntry) => ipcRenderer.send(IPC_CHANNELS.LOG_WRITE, entry),
  },

  clipboard: {
    writeText: (text: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLIPBOARD_WRITE_TEXT, text),
  },

  // Platform info
  platform: process.platform,
};

// Expose the API to the renderer process
contextBridge.exposeInMainWorld('electron', electronAPI);
