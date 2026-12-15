<script setup lang="ts">
/**
 * Tool use detail modal — shows tool input parameters and lazy-loaded output.
 * Opened by clicking on a ToolUseMessage inline indicator.
 *
 * Input and output are the ones the background task view uses for a command
 * (ToolCallView), images included: a Read of an image shows the image, as
 * the discussion does.
 */

import { ref, watch, computed } from 'vue';

import {
  ASK_USER_QUESTION_TOOL,
  parseAskUserQuestionEntries,
  parseAskUserQuestionResult,
} from '@shared/ask-user-question';
import { toolCallLabel } from '@shared/tool-description';
import type { BackgroundTask, MessageImage, ToolUseInfo } from '@shared/types';

import { useNowTicker } from '../../composables/useNowTicker';
import { canSendToBackground } from '../../stores/chat';
import { formatTaskDuration, toolCallTiming } from '../../utils/task-duration';
import type { ToolCallOutput } from '../../utils/tool-output';
import AskUserQuestionDetails from './AskUserQuestionDetails.vue';
import RunningTaskActions, { type TaskActionPending } from './RunningTaskActions.vue';
import StartedBy from './StartedBy.vue';
import ToolCallView from './ToolCallView.vue';
import Icon from '../shared/Icon.vue';
import Modal from '../shared/Modal.vue';
import Spinner from '../shared/Spinner.vue';

interface Props {
  open: boolean;
  toolUse: ToolUseInfo | null;
  /**
   * The images the call produced. They are kept on the call's message, not
   * on the call, which is why they are passed beside it.
   */
  images?: MessageImage[];
  /** The conversation whose image store holds their bytes. */
  conversationId?: string;
  /** When Claude made the call: its message's timestamp. */
  calledAt?: number;
  /** Who made the call: an agent, the main conversation, or not known. */
  origin?: 'agent' | 'main' | null;
  /** The agent that made the call, when an agent did and it is known. */
  agent?: BackgroundTask | null;
  /** Agents the call's input names by id, by the input field naming each. */
  inputAgents?: Record<string, BackgroundTask>;
  /**
   * The command the call is waiting on, while it runs: what Stop stops. A
   * command in the foreground has a task too, only it is not shown as one.
   */
  runningTask?: BackgroundTask | null;
  /** The action on the command asked for and not answered yet, if one is. */
  actionPending?: TaskActionPending;
  /** Why the last action on the command failed. */
  actionError?: string | null;
}

const props = withDefaults(defineProps<Props>(), {
  images: undefined,
  conversationId: undefined,
  calledAt: undefined,
  origin: null,
  agent: null,
  inputAgents: () => ({}),
  runningTask: null,
  actionPending: null,
  actionError: null,
});

const timing = computed(() => {
  if (!props.toolUse || props.calledAt === undefined) return null;
  // Its command still running: counted from the call, up to now.
  if (props.runningTask) return { startedAt: props.toolUse.startedAt ?? props.calledAt };
  return toolCallTiming(props.toolUse, props.calledAt);
});

/** Ticks only while this is open on a call still running, as the task view does. */
const now = useNowTicker(() => props.open && timing.value?.completedAt === undefined && !!timing.value);

const duration = computed(() => (timing.value ? formatTaskDuration(timing.value, now.value) : null));

const emit = defineEmits<{
  (e: 'close'): void;
  /** Show the details of the agent that made the call. */
  (e: 'open-task-detail', taskId: string): void;
  /** Stop the command the call is waiting on. */
  (e: 'stop', taskId: string): void;
  /** Send the command to the background, by the call's tool_use id. */
  (e: 'background', toolUseId: string): void;
}>();

const outputContent = ref<string | null>(null);
const outputLoading = ref(false);
const outputError = ref<string | null>(null);

watch(
  () => ({ open: props.open, outputFile: props.toolUse?.outputFile }),
  async ({ open, outputFile }) => {
    if (open && outputFile) {
      outputLoading.value = true;
      outputError.value = null;
      outputContent.value = null;
      try {
        outputContent.value = await window.electron.files.read(outputFile);
      } catch (err) {
        outputError.value = err instanceof Error ? err.message : String(err);
      } finally {
        outputLoading.value = false;
      }
    } else if (!open) {
      outputContent.value = null;
      outputError.value = null;
    }
  },
  { immediate: true },
);

const label = computed(() => (props.toolUse ? toolCallLabel(props.toolUse) : ''));

/**
 * Still going: waiting for an answer, or its command still running. An
 * agent's call reads "executed" as soon as it is allowed, while the command
 * it started runs on.
 */
const inProgress = computed(() =>
  !!props.runningTask || props.toolUse?.status === 'pending' || props.toolUse?.status === 'approved',
);

const statusDisplay = computed(() => {
  if (!props.toolUse) return { label: '', colorClass: '' };
  if (props.runningTask) return { label: 'Running', colorClass: 'text-blue-500' };
  switch (props.toolUse.status) {
    case 'pending':
      return { label: 'Pending', colorClass: 'text-yellow-500' };
    case 'approved':
      return { label: 'Running', colorClass: 'text-blue-500' };
    case 'executed':
      return { label: 'Completed', colorClass: 'text-green-500' };
    case 'rejected':
      return { label: 'Rejected', colorClass: 'text-red-500' };
    case 'expired':
      return { label: 'Not allowed: not answered in time', colorClass: 'text-yellow-500' };
    case 'failed':
      return { label: 'Failed', colorClass: 'text-red-500' };
    default:
      return { label: '', colorClass: '' };
  }
});

/** An AskUserQuestion call's questions; empty for any other tool. */
const questions = computed(() =>
  props.toolUse?.toolName === ASK_USER_QUESTION_TOOL ? parseAskUserQuestionEntries(props.toolUse.input) : [],
);

/** The answers, once the output is loaded and is an answer payload. */
const questionResult = computed(() =>
  questions.value.length > 0 && outputContent.value !== null
    ? parseAskUserQuestionResult(outputContent.value)
    : null,
);

/**
 * The Output section: the file once read, or why there is none yet. An
 * answered question already shows its answers above, so it has none.
 */
const output = computed((): ToolCallOutput | null => {
  const toolUse = props.toolUse;
  if (!toolUse) return null;
  if (toolUse.outputFile && !questionResult.value) {
    if (outputLoading.value) return { kind: 'loading' };
    if (outputError.value) return { kind: 'error', message: outputError.value };
    if (outputContent.value !== null) return { kind: 'text', text: outputContent.value };
    return null;
  }
  if (!toolUse.outputFile && (toolUse.status === 'pending' || toolUse.status === 'approved')) {
    return { kind: 'note', message: 'Output will appear once the tool finishes executing.' };
  }
  return null;
});
</script>

<template>
  <Modal
    :open="open"
    title="Tool Details"
    size="3xl"
    resize-key="tool-detail"
    @close="emit('close')"
  >
    <!-- Resized, the input and output take the room given (ToolCallView's fill). -->
    <template #default="{ sized }">
      <div
        v-if="toolUse"
        :class="sized ? 'flex flex-col gap-4 h-full' : 'space-y-4'"
      >
        <!-- Status & Description -->
        <div class="flex items-start gap-3 shrink-0">
          <div :class="['shrink-0 mt-0.5', statusDisplay.colorClass]">
            <Spinner
              v-if="inProgress"
              size="sm"
            />
            <Icon
              v-else-if="toolUse.status === 'executed'"
              name="check-circle"
              size="md"
            />
            <Icon
              v-else
              name="x-circle"
              size="md"
            />
          </div>
          <div class="flex-1 min-w-0">
            <h3 class="text-sm font-semibold text-surface-900 dark:text-surface-100">
              {{ toolUse.toolName }}
            </h3>
            <p
              v-if="label"
              class="text-xs text-surface-500 dark:text-surface-400 mt-0.5"
            >
              {{ label }}
            </p>
            <div class="flex items-center gap-3 mt-1 text-xs text-surface-500 dark:text-surface-400">
              <span :class="statusDisplay.colorClass">{{ statusDisplay.label }}</span>
              <span v-if="duration">Duration: {{ duration }}</span>
            </div>
            <p
              v-if="toolUse.status === 'rejected' && toolUse.denyReason"
              class="text-xs text-surface-700 dark:text-surface-300 mt-1 whitespace-pre-wrap"
              data-testid="tool-deny-reason"
            >
              <span class="text-surface-500 dark:text-surface-400">Your reason:</span> {{ toolUse.denyReason }}
            </p>
            <StartedBy
              class="mt-1"
              :origin="origin"
              :agent="agent"
              @open-agent="emit('open-task-detail', $event)"
            />
          </div>
        </div>

        <!-- AskUserQuestion: questions, options and the answers given, in place
           of the raw input. -->
        <div
          v-if="questions.length > 0"
          class="space-y-3"
        >
          <div class="text-xs font-medium text-surface-500 dark:text-surface-400 flex items-center gap-2">
            <Icon
              name="chat"
              size="xs"
            />
            <span>{{ questions.length === 1 ? 'Question' : 'Questions' }}</span>
          </div>
          <AskUserQuestionDetails
            :questions="questions"
            :result="questionResult"
          />
        </div>

        <ToolCallView
          :class="{ 'flex-1 min-h-0': sized }"
          :input="questions.length > 0 ? undefined : toolUse.input"
          :output="output"
          :images="images"
          :conversation-id="conversationId"
          :agents="inputAgents"
          :fill="sized"
          @open-agent="emit('open-task-detail', $event)"
        />

        <!-- A command the call is still waiting on can be stopped, or sent
           to the background, as the tasks in the background can be
           stopped: the CLI makes it a task of its own a few seconds in. -->
        <RunningTaskActions
          v-if="runningTask"
          :can-background="canSendToBackground(runningTask)"
          :pending="actionPending"
          :error="actionError"
          @stop="emit('stop', runningTask.id)"
          @background="emit('background', runningTask.toolUseId!)"
        />
      </div>
    </template>
  </Modal>
</template>
