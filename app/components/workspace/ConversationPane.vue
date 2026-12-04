<script setup lang="ts">
  import { useIntervalFn } from '@vueuse/core'
  import type {
    AssistantMessagePart,
    ReportVersion,
    ThreadSettings,
  } from '~~/shared/types/agent-thread'
  import { AGENT_BUDGET_PRESETS } from '~~/shared/types/agent-thread'
  import { toClientErrorMessage } from '~~/shared/utils/redact'
  import { readClarificationReply, type AgentHarness } from '~/composables/useAgentHarness'
  import { learningsSignature } from '~/utils/markdown'
  import ActivityRail from './ActivityRail.vue'
  import ActivityStepItem, { activityClockKey } from './ActivityStepItem.vue'
  import AssistantMarkdown from './AssistantMarkdown.vue'
  import ClarificationCard from './ClarificationCard.vue'
  import ComposerDock from './ComposerDock.vue'
  import PlanChecklist from './PlanChecklist.vue'
  import WorkspaceEmptyState from './WorkspaceEmptyState.vue'

  const props = defineProps<{
    harness: AgentHarness
    highlightedCallId?: string
    visible: boolean
  }>()
  const emit = defineEmits<{
    'locate-node': [nodeId: string]
    'open-report': [reportId?: string]
    'inspect-citation': [learningIndex: number]
  }>()
  const store = useThreadsStore()
  const config = useConfigStore()
  const {
    activeThread: thread,
    isRunning,
    hasResumableCheckpoint,
    budgetUsage,
    sendOrQueue,
    submitClarification,
    resumeFromCheckpoint,
    retryLastStep,
    retryGraphNode,
    stop,
    interruptAndSteer,
    editQueuedSteering,
    removeQueuedSteering,
  } = props.harness
  const defaultSettings: ThreadSettings = { preset: 'auto', ...AGENT_BUDGET_PRESETS.auto }
  const remoteRunning = computed(
    () => thread.value?.status === 'running' && !store.isOwnedByCurrentTab(thread.value.id),
  )
  const stopPending = computed(() => !!thread.value && store.isStopPending(thread.value.id))
  const hasStarted = computed(
    () => thread.value?.messages.some(({ role }) => role === 'user') ?? false,
  )
  const latestPlanPart = computed(() => {
    const messages = thread.value?.messages ?? []
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]
      if (message?.role !== 'assistant') continue
      const plan = message.parts.findLast((part) => part.type === 'plan')
      if (plan) return plan
    }
  })
  const draft = ref('')
  const dismissedCheckpoint = ref(false)
  const composer = useTemplateRef<InstanceType<typeof ComposerDock>>('composer')
  const scroller = useTemplateRef<HTMLElement>('scroller')
  const content = useTemplateRef<HTMLElement>('content')
  const stickToBottom = ref(true)
  let lastScrollTop = 0
  let touchY: number | undefined
  let pendingSend: symbol | undefined
  let pendingSettings: Promise<unknown> | undefined

  type RailPart = Extract<AssistantMessagePart, { type: 'reasoning' | 'plan' | 'tool_call' }>
  type MessageGroup = { type: 'rail'; parts: RailPart[] } | Exclude<AssistantMessagePart, RailPart>
  function groupParts(parts: AssistantMessagePart[]): MessageGroup[] {
    const hasPlan = parts.some((part) => part.type === 'plan')
    const clarificationIds = new Set(
      parts.flatMap((part) => (part.type === 'clarification' ? [part.requestId] : [])),
    )
    const groups: MessageGroup[] = []
    for (const part of parts) {
      if (part.type === 'clarification' && part.supersededBySteering) continue
      if (
        part.type === 'tool_call' &&
        part.status === 'completed' &&
        ((part.toolName === 'update_plan' && hasPlan) ||
          (part.toolName === 'ask_user' && clarificationIds.has(part.callId)))
      )
        continue
      if (part.type === 'text' || part.type === 'clarification') {
        groups.push(part)
        continue
      }
      const last = groups.at(-1)
      if (last?.type === 'rail') last.parts.push(part)
      else groups.push({ type: 'rail', parts: [part] })
    }
    return groups
  }
  const messagesWithGroups = computed(() =>
    thread.value?.messages.map((message, index, messages) => {
      const groups = message.role === 'assistant' ? groupParts(message.parts) : []
      const answered = groups.filter((part) => part.type === 'clarification' && part.answered)
      const reply = messages[index + 1]
      const clarificationReplies = new Map<string, ReturnType<typeof readClarificationReply>>()
      if (reply?.role === 'user' && (reply.replyToRequestId || answered.length === 1)) {
        for (const part of answered) {
          if (part.type === 'clarification')
            clarificationReplies.set(part.requestId, readClarificationReply(part, reply))
        }
      }
      return { message, groups, clarificationReplies }
    }),
  )
  const learnings = computed(() => thread.value?.blackboard.learnings ?? [])
  const citationSignature = computed(() => learningsSignature(learnings.value))
  const reports = computed(() => thread.value?.reports)
  const reportsByCallId = computed(() => {
    const byCallId = new Map<string, ReportVersion>()
    for (const report of reports.value ?? []) {
      const callId = report.sourceToolCallId
      if (callId !== undefined && !byCallId.has(callId)) byCallId.set(callId, report)
    }
    return byCallId
  })
  const clockMs = ref(Date.now())
  provide(activityClockKey, { clockMs, isRunning })
  const { pause: pauseClock, resume: resumeClock } = useIntervalFn(
    () => {
      clockMs.value = Date.now()
    },
    500,
    { immediate: false, immediateCallback: true },
  )
  watch(
    () =>
      props.visible &&
      isRunning.value &&
      thread.value?.messages.some(
        (message) =>
          message.role === 'assistant' &&
          message.parts.some(
            (part) =>
              part.type === 'tool_call' &&
              part.status === 'running' &&
              part.startedAtMs !== undefined &&
              part.durationMs === undefined,
          ),
      ),
    (running) => (running ? resumeClock() : pauseClock()),
    { immediate: true },
  )

  function trackScroll() {
    const el = scroller.value
    if (!el?.clientHeight) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 48
    stickToBottom.value = nearBottom && (stickToBottom.value || el.scrollTop > lastScrollTop)
    lastScrollTop = el.scrollTop
  }

  function releaseScroll() {
    stickToBottom.value = false
    lastScrollTop = scroller.value?.scrollTop ?? 0
  }

  function trackTouch(event: TouchEvent) {
    const y = event.touches[0]?.clientY
    if (event.type === 'touchmove' && y !== undefined && touchY !== undefined && y > touchY)
      releaseScroll()
    touchY = y
  }

  function scrollToBottom() {
    stickToBottom.value = true
    if (scroller.value) {
      scroller.value.scrollTop = scroller.value.scrollHeight
      lastScrollTop = scroller.value.scrollTop
    }
  }

  useResizeObserver([content, scroller], () => {
    if (props.visible && stickToBottom.value && hasStarted.value) scrollToBottom()
  })
  watch(
    () => store.activeThreadId,
    (id, previousId) => {
      if (id !== previousId && previousId) draft.value = ''
      dismissedCheckpoint.value = false
      void nextTick(scrollToBottom)
    },
  )
  watch(hasResumableCheckpoint, (resumable) => {
    if (resumable) dismissedCheckpoint.value = false
  })
  watch(
    () => props.highlightedCallId,
    (id) => {
      if (!id || !props.visible) return
      const step = [...(content.value?.querySelectorAll<HTMLElement>('[data-call-id]') ?? [])].find(
        (item) => item.dataset.callId === id,
      )
      step?.scrollIntoView({ block: 'nearest' })
    },
    { flush: 'post' },
  )

  async function prefill(text: string) {
    draft.value = text
    await nextTick()
    composer.value?.focus()
  }

  async function send(text: string) {
    if (pendingSend || remoteRunning.value) return
    const attempt = Symbol()
    const submittedDraft = draft.value
    pendingSend = attempt
    try {
      await pendingSettings
      await sendOrQueue(text, {
        onAccepted() {
          if (draft.value === submittedDraft) draft.value = ''
          pendingSend = undefined
          void nextTick(scrollToBottom)
        },
      })
    } finally {
      if (pendingSend === attempt) pendingSend = undefined
    }
  }

  async function updateSettings(settings: ThreadSettings) {
    if (isRunning.value || pendingSettings) return
    const id = store.activeThreadId
    pendingSettings = id ? store.updateThreadSettings(id, settings) : store.createThread(settings)
    try {
      await pendingSettings
    } finally {
      pendingSettings = undefined
    }
  }

  defineExpose({ prefill, focus: () => composer.value?.focus() })
</script>

<template>
  <section class="relative flex h-full min-w-0 flex-col overflow-hidden bg-[var(--ws-canvas)]">
    <div
      v-if="remoteRunning"
      class="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--ws-border)] bg-[var(--ws-surface-subtle)] px-4 py-2 text-xs sm:px-5"
    >
      <span role="status" class="flex items-center gap-1.5 text-[var(--ws-ink-secondary)]">
        <UIcon name="i-lucide-panels-top-left" class="size-3.5 shrink-0" aria-hidden="true" />
        {{ $t('workspace.remoteRun.banner') }}
      </span>
      <UButton
        size="xs"
        color="neutral"
        variant="soft"
        class="shrink-0"
        :loading="stopPending"
        @click="stop"
      >
        {{ $t(stopPending ? 'workspace.remoteRun.stopPending' : 'workspace.composer.stop') }}
      </UButton>
    </div>
    <div
      v-else-if="hasResumableCheckpoint && !dismissedCheckpoint"
      class="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--ws-border)] bg-[var(--ws-surface-subtle)] px-4 py-2 text-xs sm:px-5"
    >
      <span class="flex items-center gap-1.5 text-[var(--ws-ink-secondary)]">
        <UIcon name="i-lucide-history" class="size-3.5 shrink-0 text-[var(--ws-accent-pending)]" />
        {{ $t('workspace.checkpoint.banner', { count: budgetUsage.verifiedLearnings }) }}
      </span>
      <div class="flex shrink-0 items-center gap-1">
        <UButton size="xs" color="neutral" variant="soft" @click="resumeFromCheckpoint">
          {{ $t('workspace.checkpoint.resume') }}
        </UButton>
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-x"
          square
          :aria-label="$t('workspace.checkpoint.dismiss')"
          @click="dismissedCheckpoint = true"
        />
      </div>
    </div>

    <div
      ref="scroller"
      class="ws-scroll-stable min-h-0 overflow-y-auto px-4 sm:px-8"
      :class="hasStarted ? 'flex-1' : 'mt-auto'"
      @scroll.passive="trackScroll"
      @wheel.passive="$event.deltaY < 0 && releaseScroll()"
      @touchstart.passive="trackTouch"
      @touchmove.passive="trackTouch"
    >
      <div
        ref="content"
        class="mx-auto max-w-[680px]"
        :class="hasStarted ? 'space-y-4 py-6' : 'pt-6'"
      >
        <WorkspaceEmptyState
          v-if="!hasStarted"
          :is-server-mode="config.isServerMode"
          :is-config-valid="!store.isHydrated || config.isConfigValid"
          @open-settings="config.showConfigManager = true"
          @pick-example="prefill"
        />
        <template
          v-for="({ message, groups, clarificationReplies }, messageIndex) in messagesWithGroups"
          :key="message.id"
        >
          <div
            v-if="message.role === 'user'"
            class="ml-auto w-fit max-w-[88%] rounded-2xl bg-[var(--ws-surface-subtle)] px-4 py-2.5 text-[14.5px] leading-relaxed break-words whitespace-pre-wrap"
          >
            <span
              v-if="message.kind !== 'initial'"
              class="mb-0.5 flex items-center gap-1 text-[11px] text-[var(--ws-ink-muted)]"
            >
              <UIcon
                :name="
                  message.kind === 'clarification'
                    ? 'i-lucide-circle-check'
                    : 'i-lucide-corner-down-right'
                "
                class="size-3.5"
              />
              {{ $t(`workspace.message.${message.kind}Tag`) }}
            </span>
            {{ message.content }}
          </div>
          <div v-else class="min-w-0">
            <template v-for="(group, index) in groups" :key="index">
              <ActivityRail v-if="group.type === 'rail'">
                <template
                  v-for="(part, partIndex) in group.parts"
                  :key="part.type === 'tool_call' ? part.callId : partIndex"
                >
                  <div v-if="part.type === 'reasoning'" class="relative">
                    <UIcon
                      name="i-lucide-brain"
                      class="absolute -left-5 top-1.5 size-3.5 bg-[var(--ws-canvas)] text-[var(--ws-ink-muted)]"
                    />
                    <ReasoningAccordion :model-value="part.text" :loading="part.streaming" />
                  </div>
                  <PlanChecklist
                    v-else-if="part.type === 'plan'"
                    :steps="(part === latestPlanPart && thread?.currentPlan?.steps) || part.steps"
                    :goal="
                      part === latestPlanPart && thread?.currentPlan
                        ? thread.currentPlan.goal
                        : part.goal
                    "
                    :active="isRunning && part === latestPlanPart"
                  />
                  <ActivityStepItem
                    v-else
                    :data-call-id="part.callId"
                    :part="part"
                    :highlighted="highlightedCallId === part.callId"
                    :nodes="thread?.graph.nodes"
                    :report="reportsByCallId.get(part.callId)"
                    :disabled="isRunning"
                    @locate-node="emit('locate-node', $event)"
                    @retry-node="retryGraphNode"
                    @open-report="emit('open-report', $event)"
                  />
                </template>
              </ActivityRail>
              <ClarificationCard
                v-else-if="group.type === 'clarification'"
                :key="group.requestId"
                :request-id="group.requestId"
                :intro="group.intro"
                :questions="group.questions"
                :answered="group.answered"
                :submitted-answers="clarificationReplies.get(group.requestId)?.answers"
                :skipped="clarificationReplies.get(group.requestId)?.skipped"
                :disabled="thread?.status !== 'awaiting_user'"
                @submit="submitClarification"
              />
              <AssistantMarkdown
                v-else
                :markdown="group.markdown"
                :learnings="learnings"
                :citation-signature="citationSignature"
                :streaming="
                  isRunning &&
                  messageIndex === (thread?.messages.length ?? 0) - 1 &&
                  index === groups.length - 1
                "
                @inspect-citation="emit('inspect-citation', $event)"
              />
            </template>
          </div>
        </template>
        <div
          v-if="thread?.status === 'error'"
          role="status"
          class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--ws-accent-error)]/25 bg-[var(--ws-accent-error-soft)] px-4 py-3 text-sm"
        >
          <span class="min-w-0 flex-1 break-words">{{
            toClientErrorMessage(thread.lastError?.message || $t('workspace.status.error'))
          }}</span>
          <UButton
            icon="i-lucide-rotate-cw"
            size="xs"
            color="neutral"
            variant="soft"
            @click="retryLastStep"
          >
            {{ $t('workspace.error.retryStep') }}
          </UButton>
        </div>
      </div>
    </div>
    <div v-if="hasStarted && !stickToBottom" class="relative z-30">
      <UButton
        icon="i-lucide-arrow-down"
        size="xs"
        variant="outline"
        color="neutral"
        square
        class="absolute -top-6 left-1/2 -translate-x-1/2 rounded-full bg-[var(--ws-surface)] shadow-sm"
        :aria-label="$t('workspace.composer.scrollToBottom')"
        @click="scrollToBottom"
      />
    </div>
    <ComposerDock
      ref="composer"
      v-model="draft"
      class="shrink-0"
      :class="!hasStarted && 'mb-auto'"
      :thread-status="thread?.status ?? 'idle'"
      :steering-queue="thread?.steeringQueue ?? []"
      :settings="thread?.settings ?? defaultSettings"
      :budget-usage="budgetUsage"
      :has-started="hasStarted"
      :disabled="!store.isHydrated"
      :remote-running="remoteRunning"
      :stop-pending="stopPending"
      :show-resume="hasResumableCheckpoint && dismissedCheckpoint"
      @send="send"
      @stop="stop"
      @resume="resumeFromCheckpoint"
      @interrupt-and-steer="interruptAndSteer"
      @edit-queue-item="editQueuedSteering($event.id, $event.content)"
      @remove-queue-item="removeQueuedSteering"
      @update-settings="updateSettings"
    />
  </section>
</template>
