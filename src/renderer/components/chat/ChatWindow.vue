<script setup lang="ts">
/**
 * Main chat window component
 */

import { ref, computed, nextTick, watch } from 'vue';
import { storeToRefs } from 'pinia';

import { sendMessageAddress } from '@shared/send-message';
import type { AskUserQuestionAction, AskUserQuestionAnswer, BackgroundTask, ChatMessage, MessageImage, PendingAction, PermissionOptionVariant, PermissionScope, ToolUseInfo } from '@shared/types';
import { useChatStore } from '../../stores/chat';
import { useConversationsStore } from '../../stores/conversations';
import { useSettingsStore } from '../../stores/settings';
import { useClaudeChat } from '../../composables/useClaudeChat';
import ActionApproval from './ActionApproval.vue';
import ArchivedDiscussionBar from './ArchivedDiscussionBar.vue';
import AskUserQuestionModal from './AskUserQuestionModal.vue';
import BackgroundTaskDetailModal from './BackgroundTaskDetailModal.vue';
import BackgroundTaskPanel from './BackgroundTaskPanel.vue';
import ContextUsageBar from './ContextUsageBar.vue';
import InputBox from './InputBox.vue';
import MessageList from './MessageList.vue';
import type { TaskActionPending } from './RunningTaskActions.vue';
import TaskListPanel from './TaskListPanel.vue';
import SystemPromptBanner from './SystemPromptBanner.vue';
import ToolDetailModal from './ToolDetailModal.vue';
import UsageLimitBanner from './UsageLimitBanner.vue';
import Toast from '../shared/Toast.vue';
import TransitionFade from '../shared/TransitionFade.vue';

const chatStore = useChatStore();
const conversationsStore = useConversationsStore();
const settingsStore = useSettingsStore();
const { pendingActions, error, hasRunningBackgroundTasks, runningBackgroundTasksList, hasTaskListItems, taskListItems, sessionUsage, hasSessionUsage, pendingScrollMessageId, usageLimitWait } = storeToRefs(chatStore);
const { currentModeMismatch, currentArchived } = storeToRefs(conversationsStore);

const {
  sendMessage,
  queuePrompt,
  sendDuringTurn,
  takeBackPrompt,
  releaseQueuedPrompts,
  approveAction,
  rejectAction,
  abort,
  sendQuestionAnswer,
  continueUsageLimitNow,
  scheduleUsageLimitContinue,
  cancelUsageLimitContinue,
  dismissUsageLimit,
} = useClaudeChat();

function handleContinueUsageLimitNow() {
  void continueUsageLimitNow();
  nextTick(() => messageListRef.value?.scrollToBottom());
}

async function switchExecutionMode() {
  if (!currentModeMismatch.value) return;
  await settingsStore.setExecutionMode(currentModeMismatch.value.conversationMode);
}

const messageListRef = ref<InstanceType<typeof MessageList> | null>(null);

// Task detail modal state
const taskDetailOpen = ref(false);
/**
 * The modal tracks the task by id, not by value. handleTaskNotification and
 * the live-set reconciler both replace Map entries rather than mutating them,
 * so a captured object never changes — an open modal sat on whatever the task
 * looked like at click time and a running task appeared to stay running.
 */
const taskDetailTaskId = ref<string | null>(null);
const taskDetailTask = computed<BackgroundTask | null>(() =>
  taskDetailTaskId.value ? chatStore.findBackgroundTask(taskDetailTaskId.value) : null,
);
/** The action on a task the details asked for and not answered yet, if one is. */
const taskActionPending = ref<TaskActionPending>(null);
/** Why the last action on a task failed, shown against the task. */
const taskActionError = ref<string | null>(null);

/**
 * The tool call that spawned the task the modal is showing.
 *
 * Looked up live by the task's toolUseId, so the modal can show the command
 * or agent prompt behind the task. Without it a running task had only its
 * description, status and duration to show — summary, output file, model and
 * tokens all arrive at the end.
 */
const taskDetailSpawningTool = computed<ToolUseInfo | null>(() =>
  taskDetailTask.value ? chatStore.spawningCallOf(taskDetailTask.value) : null,
);

/**
 * The agent that started the open task, when an agent did and it is known —
 * found as the tasks list finds it, so the two never disagree.
 */
const taskDetailParent = computed<BackgroundTask | null>(() =>
  taskDetailTask.value ? chatStore.parentAgentOf(taskDetailTask.value) : null,
);

/**
 * Who started the open task. An agent on any sign of one; the main
 * conversation only when the call that started it is here and no agent
 * made it; otherwise not known, and not said.
 */
const taskDetailOrigin = computed<'agent' | 'main' | null>(() => {
  const task = taskDetailTask.value;
  if (!task) return null;
  const call = taskDetailSpawningTool.value;
  if (taskDetailParent.value || call?.parentToolUseId || task.parentTaskId || task.startedByAgent) return 'agent';
  return call ? 'main' : null;
});

// Tool detail modal state: the call's message, which holds the images the
// call produced as well as the call.
const toolDetailOpen = ref(false);
const toolDetailMessage = ref<ChatMessage | null>(null);
/**
 * The agent whose transcript the open call was picked from. Its calls are
 * read from its own transcript and name no parent, so the agent is kept from
 * where the call was opened.
 */
const toolDetailTranscriptAgentId = ref<string | null>(null);

/** The agent that made the open call, when an agent did and it is known. */
const toolDetailAgent = computed<BackgroundTask | null>(() => {
  if (toolDetailTranscriptAgentId.value) return chatStore.findBackgroundTask(toolDetailTranscriptAgentId.value);
  const parentToolUseId = toolDetailMessage.value?.toolUse?.parentToolUseId;
  return parentToolUseId ? chatStore.agentOfCall(parentToolUseId) : null;
});

/** The command the open call is waiting on, while it runs: what its Stop stops. */
const toolDetailRunningTask = computed<BackgroundTask | null>(() => {
  const toolUse = toolDetailMessage.value?.toolUse;
  return toolUse ? chatStore.runningTaskOfCall(toolUse) : null;
});

/**
 * The task view the open call has come to have, if it has: a command moved
 * to the background — by its timeout, or sent there from these details.
 *
 * A call with a task view opens on it (showToolCall), so Tool Details shows
 * only calls without one. One that gains it while open hands over to it on
 * its own: its output is then in the task's output file, not in a result,
 * and it took closing and reopening the details to get to it.
 */
const toolDetailTaskView = computed<string | null>(() => {
  const message = toolDetailMessage.value;
  return message?.toolUse ? chatStore.taskForToolCall(message.toolUse, message.timestamp)?.id ?? null : null;
});

watch(toolDetailTaskView, (taskId) => {
  if (taskId && toolDetailOpen.value) openTaskOfToolCall(taskId);
});

/**
 * The agent the open call names by id or name — the one a SendMessage call
 * writes to — by the input fields naming it, so they show the agent rather
 * than its id. Empty when the call names none, or the agent is not known here.
 */
const toolDetailInputAgents = computed<Record<string, BackgroundTask>>(() => {
  const toolUse = toolDetailMessage.value?.toolUse;
  const address = toolUse ? sendMessageAddress(toolUse.toolName, toolUse.input) : null;
  const agent = address ? chatStore.agentAddressedAs(address.address) : null;
  if (!address || !agent) return {};
  return Object.fromEntries(address.fields.map((field) => [field, agent]));
});

/** Who made the open call: an agent, or the main conversation. */
const toolDetailOrigin = computed<'agent' | 'main' | null>(() => {
  const toolUse = toolDetailMessage.value?.toolUse;
  if (!toolUse) return null;
  return toolDetailTranscriptAgentId.value || toolUse.parentToolUseId ? 'agent' : 'main';
});

function handleSend(message: string, images?: MessageImage[]) {
  sendMessage(message, images);
  nextTick(() => messageListRef.value?.scrollToBottom());
}

function handleQueue(message: string, images?: MessageImage[]) {
  queuePrompt(message, images);
}

function handleSendNow(message: string, images?: MessageImage[]) {
  void sendDuringTurn(message, images);
  nextTick(() => messageListRef.value?.scrollToBottom());
}

function handleReleaseQueue() {
  // Scrolls to the bottom for the same reason a send does: a prompt the user
  // just released is the newest thing in the conversation.
  void releaseQueuedPrompts();
  nextTick(() => messageListRef.value?.scrollToBottom());
}

function handleUnqueue(promptId: string) {
  const conversationId = conversationsStore.currentConversationId;
  if (conversationId) chatStore.removeQueuedPrompt(conversationId, promptId);
}

// Search modal sets pendingScrollMessageId; forward it to the MessageList ref
// once it's resolved (the ref may not exist on the very first frame after a
// conversation switch). Clear the request after dispatch so the same target
// doesn't re-fire on later store mutations.
/**
 * Close the detail modals when the conversation changes.
 *
 * Both are keyed to the conversation they were opened from. The task modal
 * resolves its task out of the current conversation's map, so after a switch
 * the lookup misses and it renders as an empty shell; the tool modal holds a
 * snapshot, so it does the opposite and keeps showing a tool from the
 * conversation that is no longer on screen. Neither is worth trying to
 * preserve across a switch.
 */
watch(() => conversationsStore.currentConversationId, () => {
  if (taskDetailOpen.value) closeTaskDetail();
  if (toolDetailOpen.value) closeToolDetail();
});

watch(pendingScrollMessageId, async (id) => {
  if (!id) return;
  await nextTick();
  for (let i = 0; i < 10 && !messageListRef.value; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (messageListRef.value) {
    await messageListRef.value.scrollToMessage(id);
  }
  pendingScrollMessageId.value = null;
});

function handleAbort() {
  abort();
}

/**
 * Stop the turn AND every background task it left running.
 *
 * Interrupting the turn deliberately spares background agents and workflows
 * now (`perTaskStopAffordance` in ClaudeCodeService), which is what makes Stop
 * usable — but it also means there has to be a way to take the lot down on
 * purpose. This is it.
 *
 * Tasks first, then the turn: the session survives an interrupt either way,
 * but stopping a task needs the session, so doing it in this order means a
 * failure in the interrupt cannot leave tasks running that the user asked to
 * kill. Each is requested independently, so one refusal does not spare the
 * rest.
 */
async function handleAbortEverything() {
  await stopAllRunningTasks();
  abort();
}

/**
 * Stop the background tasks when there is no turn to interrupt.
 *
 * The turn ending no longer ends the work it started, so the work can outlive
 * it — and the Stop control went away with the turn, which left running agents
 * reachable only one at a time through each task's detail modal. This is the
 * same request as "stop everything" minus the interrupt there is nothing to
 * interrupt.
 */
async function handleStopTasks() {
  await stopAllRunningTasks();
}

/**
 * Ask every running background task to stop.
 *
 * Each is requested independently, so one that refuses does not spare the
 * rest. The list is copied first because stopping them mutates it as the
 * notifications come back.
 */
async function stopAllRunningTasks(): Promise<void> {
  const tasks = [...chatStore.runningBackgroundTasksList];
  await Promise.allSettled(tasks.map((task) => stopTask(task.id)));
}

function handleApprove(actionId: string, alwaysAllow?: boolean, chosenScope?: PermissionScope, chosenVariant?: PermissionOptionVariant) {
  approveAction(actionId, alwaysAllow, chosenScope, chosenVariant);
}

function handleReject(actionId: string, reason?: string) {
  rejectAction(actionId, reason);
}

function isQuestionAction(action: PendingAction): action is AskUserQuestionAction {
  return action.type === 'ask-user-question';
}

/** The question shown in its dialog: the first asked, one at a time. */
const pendingQuestion = computed(() => pendingActions.value.find(isQuestionAction) ?? null);
/** The asks for permission, which stay above the composer. */
const approvalActions = computed(() => pendingActions.value.filter((action) => !isQuestionAction(action)));

function handleQuestionAnswer(actionId: string, answers: AskUserQuestionAnswer[]) {
  sendQuestionAnswer(actionId, answers, false);
}

function handleQuestionCancel(actionId: string) {
  sendQuestionAnswer(actionId, [], true);
}

function clearError() {
  chatStore.clearError();
}

function openTaskDetail(taskId: string) {
  if (!chatStore.findBackgroundTask(taskId)) return;
  taskDetailTaskId.value = taskId;
  taskDetailOpen.value = true;
}

function closeTaskDetail() {
  taskDetailOpen.value = false;
  taskDetailTaskId.value = null;
  taskActionError.value = null;
}

/**
 * Stop the task the modal is showing.
 *
 * Status is not set optimistically: the authoritative change arrives as a task
 * notification, and the live list reconciles anything that notification misses.
 * Writing 'stopped' here would show success even when the request failed.
 */
async function stopTaskFromDetail(taskId: string) {
  await runTaskAction('stop', () => stopTask(taskId), 'Failed to stop task');
}

/**
 * Send the task a call waits on to the background, from its details.
 *
 * Nothing is set here either: the CLI marks the task backgrounded, and that
 * is what moves it — into the background tasks list, and a command's Tool
 * Details over to its task view.
 */
async function backgroundTaskFromDetail(toolUseId: string) {
  const conversationId = conversationsStore.currentConversationId;
  if (!conversationId) return;
  await runTaskAction(
    'background',
    () => window.electron.claude.backgroundTask(conversationId, toolUseId),
    'Failed to send the task to the background',
  );
}

/** One action on a task from its details: pending while asked, its failure shown. */
async function runTaskAction(kind: Exclude<TaskActionPending, null>, action: () => Promise<void>, fallback: string) {
  taskActionPending.value = kind;
  taskActionError.value = null;
  try {
    await action();
  } catch (error) {
    taskActionError.value = error instanceof Error ? error.message : fallback;
  } finally {
    taskActionPending.value = null;
  }
}

/**
 * Request that one background task stop.
 *
 * The single place that request is made, so the modal's stop button and the
 * Stop button's "stop everything" cannot drift apart. Throws rather than
 * swallowing, because the two callers want different things from a failure:
 * the modal shows it against the task, while stopping everything carries on
 * with the others.
 */
async function stopTask(taskId: string): Promise<void> {
  const conversationId = conversationsStore.currentConversationId;
  if (!conversationId) return;
  await window.electron.claude.stopTask(conversationId, taskId);
}

function openToolDetail(id: string) {
  const msg = chatStore.messages.find(
    m => m.toolUse && (m.toolUse.toolUseBlockId === id || m.toolUse.actionId === id)
  );
  if (msg) showToolCall(msg, null);
}

/**
 * Show a tool call the task modal handed over directly.
 *
 * Separate from openToolDetail, which looks a call up by id: the task modal
 * already holds the call's message, and searching for it again would fail
 * for a call whose parent agent is no longer in the message list.
 */
function openToolDetailFor(message: ChatMessage) {
  // Handed over only from an agent's transcript, whose calls are that agent's.
  showToolCall(message, taskDetailTask.value?.taskType === 'agent' ? taskDetailTask.value.id : null);
}

/**
 * Open a tool call where its details are: the task view when the call
 * started an agent or a background command, Tool Details otherwise.
 *
 * An agent's work is its transcript, and a background command's output is
 * in its task's output file — the call's own result says only that it was
 * launched. Showing those calls in Tool Details gave far less than the
 * background tasks list gave for the same task. A foreground command's
 * output is its result, which Tool Details shows.
 */
function showToolCall(message: ChatMessage, transcriptAgentId: string | null) {
  if (!message.toolUse) return;
  const task = chatStore.taskForToolCall(message.toolUse, message.timestamp);
  if (task) {
    openTaskDetail(task.id);
    return;
  }
  toolDetailMessage.value = message;
  toolDetailTranscriptAgentId.value = transcriptAgentId;
  toolDetailOpen.value = true;
}

function closeToolDetail() {
  toolDetailOpen.value = false;
  toolDetailMessage.value = null;
  toolDetailTranscriptAgentId.value = null;
  taskActionError.value = null;
}

/** From a call's details to a task's: the agent that made it, or its own. */
function openTaskOfToolCall(taskId: string) {
  closeToolDetail();
  openTaskDetail(taskId);
}
</script>

<template>
  <div class="flex flex-col h-full">
    <!-- Error toast -->
    <TransitionFade type="slideDown">
      <div
        v-if="error"
        class="absolute top-0 left-0 right-0 z-10 p-4"
      >
        <Toast
          type="error"
          :message="error"
          @dismiss="clearError"
        />
      </div>
    </TransitionFade>

    <!-- Execution mode mismatch banner -->
    <TransitionFade type="slideDown">
      <div
        v-if="currentModeMismatch && !currentArchived"
        class="px-4 pt-2"
      >
        <div class="rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-3 text-sm">
          <p class="text-amber-900 dark:text-amber-100">
            <strong>Mode mismatch.</strong>
            This conversation was started in
            <span class="font-mono">{{ currentModeMismatch.conversationMode }}</span>
            mode but you're using
            <span class="font-mono">{{ currentModeMismatch.currentMode }}</span>
            now. Its Claude session can only be continued in the mode it was started in:
          </p>
          <div class="flex gap-2 mt-2">
            <button
              type="button"
              class="px-3 py-1 text-xs rounded bg-amber-600 text-white hover:bg-amber-700"
              @click="switchExecutionMode"
            >
              Switch back to {{ currentModeMismatch.conversationMode }} mode
            </button>
          </div>
        </div>
      </div>
    </TransitionFade>

    <!-- A discussion keeps the system prompt it started with: said when the settings differ -->
    <SystemPromptBanner />

    <!-- Task list panel (model's SDK todo list) -->
    <TransitionFade type="slideUp">
      <div
        v-if="hasTaskListItems"
        class="px-4 pt-2"
      >
        <TaskListPanel :items="taskListItems" />
      </div>
    </TransitionFade>

    <!-- Messages -->
    <MessageList
      ref="messageListRef"
      @open-task-detail="openTaskDetail"
      @open-tool-detail="openToolDetail"
    />

    <!-- Background tasks panel (running only) -->
    <TransitionFade type="slideUp">
      <div
        v-if="hasRunningBackgroundTasks"
        class="px-4 py-2"
      >
        <BackgroundTaskPanel
          :tasks="runningBackgroundTasksList"
          :parent-of="(task) => chatStore.parentAgentOf(task)?.id"
          @open-detail="openTaskDetail"
        />
      </div>
    </TransitionFade>

    <!-- Usage limit: waiting for the reset, or offering to -->
    <TransitionFade type="slideUp">
      <div
        v-if="usageLimitWait"
        class="px-4 py-2"
      >
        <UsageLimitBanner
          :wait="usageLimitWait"
          @continue-now="handleContinueUsageLimitNow"
          @schedule="scheduleUsageLimitContinue"
          @cancel="cancelUsageLimitContinue"
          @dismiss="dismissUsageLimit"
        />
      </div>
    </TransitionFade>

    <!-- Background task detail modal -->
    <BackgroundTaskDetailModal
      :open="taskDetailOpen"
      :task="taskDetailTask"
      :conversation-id="conversationsStore.currentConversationId ?? ''"
      :origin="taskDetailOrigin"
      :parent-task="taskDetailParent"
      :spawning-tool="taskDetailSpawningTool"
      :action-pending="taskActionPending"
      :action-error="taskActionError"
      @close="closeTaskDetail"
      @stop="stopTaskFromDetail"
      @background="backgroundTaskFromDetail"
      @open-tool-detail="openToolDetailFor"
      @open-task-detail="openTaskDetail"
    />

    <!-- Tool use detail modal -->
    <ToolDetailModal
      :open="toolDetailOpen"
      :tool-use="toolDetailMessage?.toolUse ?? null"
      :images="toolDetailMessage?.images"
      :called-at="toolDetailMessage?.timestamp"
      :conversation-id="conversationsStore.currentConversationId ?? undefined"
      :origin="toolDetailOrigin"
      :agent="toolDetailAgent"
      :input-agents="toolDetailInputAgents"
      :running-task="toolDetailRunningTask"
      :action-pending="taskActionPending"
      :action-error="taskActionError"
      @close="closeToolDetail"
      @open-task-detail="openTaskOfToolCall"
      @stop="stopTaskFromDetail"
      @background="backgroundTaskFromDetail"
    />

    <!-- Pending actions -->
    <div
      v-if="approvalActions.length > 0"
      class="border-t border-surface-200 dark:border-surface-700 p-4 space-y-3 max-h-[40%] overflow-y-auto"
    >
      <TransitionGroup
        name="action"
        tag="div"
        class="space-y-3"
      >
        <ActionApproval
          v-for="action in approvalActions"
          :key="action.id"
          :action="action"
          @approve="handleApprove"
          @reject="handleReject"
        />
      </TransitionGroup>
    </div>

    <!-- A question from Claude, in its own dialog. Keyed by the question, so
         the next one starts with nothing chosen. -->
    <AskUserQuestionModal
      v-if="pendingQuestion"
      :key="pendingQuestion.id"
      :action="pendingQuestion"
      @answer="handleQuestionAnswer"
      @cancel="handleQuestionCancel"
    />

    <!-- Context usage bar -->
    <TransitionFade>
      <ContextUsageBar
        v-if="hasSessionUsage"
        :usage="sessionUsage"
      />
    </TransitionFade>

    <!-- Input: none in an archived discussion, which is brought back first -->
    <ArchivedDiscussionBar
      v-if="currentArchived"
      :conversation="currentArchived"
    />
    <InputBox
      v-else
      @send="handleSend"
      @send-now="handleSendNow"
      @take-back="takeBackPrompt"
      @queue="handleQueue"
      @release-queue="handleReleaseQueue"
      @unqueue="handleUnqueue"
      @abort="handleAbort"
      @abort-everything="handleAbortEverything"
      @stop-tasks="handleStopTasks"
    />
  </div>
</template>

<style scoped>
.action-enter-active,
.action-leave-active {
  transition: all 0.2s ease;
}

.action-enter-from {
  opacity: 0;
  transform: translateY(10px);
}

.action-leave-to {
  opacity: 0;
  transform: translateX(20px);
}
</style>
