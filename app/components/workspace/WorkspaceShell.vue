<script setup lang="ts">
  import { debounceFilter } from '@vueuse/core'
  import { isExcludedSource } from '~~/lib/core/research-blackboard'
  import type { ResearchGraphNode, ResearchGraphSnapshot } from '~~/shared/types/agent-thread'
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import { toClientErrorMessage } from '~~/shared/utils/redact'
  import { normalizeReadableUrl } from '~~/shared/utils/source-url'
  import ArtifactPane from './ArtifactPane.vue'
  import ConversationPane from './ConversationPane.vue'
  import type { SourceReadState } from './SourcesView.vue'
  import ThreadSidebar from './ThreadSidebar.vue'
  import WorkspaceResizer from './WorkspaceResizer.vue'
  import WorkspaceTopbar, { type ArtifactTab, type MobilePane } from './WorkspaceTopbar.vue'

  const store = useThreadsStore()
  const config = useConfigStore()
  const { t, availableLocales } = useI18n()
  const toast = useToast()
  const harness = useAgentHarness((title) => toast.add({ title, color: 'warning' }))
  const { activeThread: thread, auditedSources, streamingReportMarkdown, isRunning } = harness
  const desktop = useMediaQuery('(min-width: 1280px)', { ssrWidth: 1024 })
  const splitView = useMediaQuery('(min-width: 1024px)', { ssrWidth: 1024 })
  const mobile = computed(() => !splitView.value)
  const sidebarDesktopOpen = useLocalStorage('dr-v2-sidebar-open', true, { initOnMounted: true })
  const sidebarOverlayOpen = ref(false)
  const sidebarOpen = computed({
    get: () => (desktop.value ? sidebarDesktopOpen.value : sidebarOverlayOpen.value),
    set: (open) => {
      if (desktop.value) sidebarDesktopOpen.value = open
      else sidebarOverlayOpen.value = open
    },
  })

  const activeTab = ref<ArtifactTab>('report')
  const mobilePane = ref<MobilePane>('chat')
  const artifactRequested = ref(false)
  const emptyGraph: ResearchGraphSnapshot = { nodes: [], edges: [] }
  const graph = computed(() => thread.value?.graph ?? emptyGraph)
  const reports = computed(() => thread.value?.reports ?? [])
  const reportVersion = computed(
    () =>
      (reports.value.find(({ id }) => id === thread.value?.activeReportId) ?? reports.value.at(-1))
        ?.version,
  )
  const learnings = computed(() => thread.value?.blackboard.learnings ?? [])
  const hasArtifacts = computed(() =>
    Boolean(
      thread.value?.messages.length ||
      reports.value.length ||
      graph.value.nodes.length > 1 ||
      auditedSources.value.length,
    ),
  )
  const showChat = computed(() => !mobile.value || mobilePane.value === 'chat')
  const showArtifactPane = computed(() =>
    mobile.value
      ? mobilePane.value !== 'chat'
      : artifactRequested.value || hasArtifacts.value || evidenceOpen.value,
  )
  const selectedNodeId = ref<string>()
  const highlightedCallId = ref<string>()
  const selectedSourceUrl = ref<string>()
  const evidenceOpen = ref(false)
  const evidenceIndex = ref(0)
  const conversation = useTemplateRef<InstanceType<typeof ConversationPane>>('conversation')
  const artifact = useTemplateRef<InstanceType<typeof ArtifactPane>>('artifact')
  let highlightTimer: ReturnType<typeof setTimeout> | undefined

  const workArea = useTemplateRef<HTMLElement>('workArea')
  const { width } = useElementSize(workArea)
  const minChatWidth = computed(() => (desktop.value ? 380 : 360))
  const defaultRatio = computed(() => (desktop.value ? 0.48 : 0.5))
  const savedRatio = useLocalStorage<number | null>('dr-v2-split-ratio', null, {
    initOnMounted: true,
    serializer: {
      read: (value) => Number(value),
      write: (value) => String(value),
    },
    eventFilter: debounceFilter(150),
  })
  const ratio = computed(() => {
    const preferred =
      savedRatio.value != null && Number.isFinite(savedRatio.value)
        ? savedRatio.value
        : defaultRatio.value
    const min = Math.max(0.32, width.value ? minChatWidth.value / width.value : 0)
    const max = Math.min(0.68, width.value ? 1 - 360 / width.value : 1)
    return Math.min(max, Math.max(min, preferred))
  })
  const dragging = ref(false)
  const creatingThread = ref(false)

  onMounted(async () => {
    await store.init()
  })
  watch(
    () => store.persistenceError,
    (description) => {
      if (description) toast.add({ description, color: 'warning', icon: 'i-lucide-database' })
    },
  )
  watch(desktop, () => (sidebarOverlayOpen.value = false))
  watch(
    () => store.activeThreadId,
    () => {
      activeTab.value = 'report'
      mobilePane.value = 'chat'
      artifactRequested.value = false
      selectedNodeId.value = graph.value.selectedNodeId
      highlightedCallId.value = undefined
      clearTimeout(highlightTimer)
      selectedSourceUrl.value = undefined
      evidenceOpen.value = false
      evidenceIndex.value = 0
    },
  )
  onBeforeUnmount(() => clearTimeout(highlightTimer))

  const writingReportCallId = computed(() => {
    const latest = thread.value?.messages.at(-1)
    if (!isRunning.value || latest?.role !== 'assistant') return
    const writing = latest.parts.find(
      (part) =>
        part.type === 'tool_call' && part.toolName === 'write_report' && part.status === 'running',
    )
    if (writing?.type === 'tool_call') return writing.callId
  })
  watch(writingReportCallId, (id) => {
    if (id) showArtifact('report')
  })

  function showArtifact(tab: ArtifactTab) {
    activeTab.value = tab
    artifactRequested.value = true
    if (mobile.value) mobilePane.value = tab
  }

  function showThread() {
    sidebarOverlayOpen.value = false
    mobilePane.value = 'chat'
  }

  async function createThread() {
    if (!store.isHydrated || creatingThread.value) return
    creatingThread.value = true
    try {
      await store.createThread()
      showThread()
      await conversation.value?.prefill('')
    } finally {
      creatingThread.value = false
    }
  }

  function selectNode(nodeId: string | undefined, toolCallId?: string) {
    selectedNodeId.value = nodeId
    const callId =
      toolCallId ??
      (nodeId ? graph.value.nodes.find(({ id }) => id === nodeId)?.toolCallId : undefined)
    clearTimeout(highlightTimer)
    highlightedCallId.value = callId
    if (callId) highlightTimer = setTimeout(() => (highlightedCallId.value = undefined), 1500)
  }

  function locateNode(nodeId: string) {
    showArtifact('graph')
    selectNode(nodeId)
    void artifact.value?.focusNode(nodeId)
  }

  function openReport(reportId?: string) {
    if (thread.value && reportId) void store.setActiveReport(thread.value.id, reportId)
    showArtifact('report')
  }

  function inspectCitation(index: number) {
    if (!learnings.value[index - 1]) return
    evidenceIndex.value = index
    evidenceOpen.value = true
  }

  async function prefill(text: string) {
    mobilePane.value = 'chat'
    await conversation.value?.prefill(text)
  }

  function askAboutNode(node: ResearchGraphNode) {
    void prefill(t('workspace.graph.askPrefill', { label: node.label || thread.value?.title }))
  }

  function askAboutEvidence({
    learningIndex,
    learning,
  }: {
    learningIndex: number
    learning: ResearchLearning
  }) {
    evidenceOpen.value = false
    void prefill(
      t('workspace.evidence.askPrefill', {
        index: learningIndex,
        title: learning.title || learning.url,
      }),
    )
  }

  function askAboutSource({ url, title }: { url: string; title?: string }) {
    void prefill(t('workspace.sources.askPrefill', { url, title: title || url }))
  }

  function locateSource(url: string) {
    selectedSourceUrl.value = url
    showArtifact('sources')
  }

  type SourceReadRequest = {
    threadId: string
    url: string
    prompt: string
    messageCount: number
    state: 'requesting' | 'accepted'
    queueId?: string
  }
  const sourceReadRequests = shallowReactive(new Map<string, SourceReadRequest>())

  function sourceReadPrompt(
    url: string,
    title?: string,
    locale?: (typeof availableLocales)[number],
  ) {
    return t('workspace.sources.readUrlPrompt', { url, title: title || url }, { locale })
  }

  const sourceReadStates = computed(() => {
    const states = new Map<string, SourceReadState>()
    const current = thread.value
    if (!current) return states
    const queued = new Map(current.steeringQueue.map(({ id, content }) => [id, content]))
    if (queued.size) {
      const prompts = new Set(queued.values())
      for (const { url, title } of auditedSources.value) {
        if (availableLocales.some((locale) => prompts.has(sourceReadPrompt(url, title, locale))))
          states.set(url, 'queued')
      }
    }
    for (const request of sourceReadRequests.values()) {
      if (request.threadId !== current.id) continue
      if (request.state === 'requesting') states.set(request.url, 'requesting')
      else if (request.queueId && queued.get(request.queueId) === request.prompt)
        states.set(request.url, 'queued')
      else states.set(request.url, 'reading')
    }
    if (current.status === 'running') {
      for (const { readUrls, status } of current.graph.nodes) {
        if (!(status === 'reading' || status === 'extracting' || status === 'queued')) continue
        for (const url of readUrls ?? []) {
          const normalized = normalizeReadableUrl(url)
          if (normalized) states.set(normalized, status === 'queued' ? 'queued' : 'reading')
        }
      }
    }
    return states
  })

  watchEffect(() => {
    for (const [key, request] of sourceReadRequests) {
      const current = store.getThread(request.threadId)
      if (!current) {
        sourceReadRequests.delete(key)
        continue
      }
      if (!request.queueId) continue
      const queued = current.steeringQueue.find(({ id }) => id === request.queueId)
      if (queued?.content === request.prompt) continue
      // The queue publishes its removal and the resulting steering message together.
      const dispatched =
        !queued &&
        current.status === 'running' &&
        current.messages
          .slice(request.messageCount)
          .some(
            (message) =>
              message.role === 'user' &&
              message.kind === 'steering' &&
              message.content.includes(request.prompt),
          )
      if (!dispatched) sourceReadRequests.delete(key)
    }
  })

  async function readSource({ url, title }: { url: string; title?: string }) {
    const normalized = normalizeReadableUrl(url)
    const current = thread.value
    if (
      !normalized ||
      !current ||
      creatingThread.value ||
      isExcludedSource(normalized, current.blackboard.scopeConstraints.excludeDomains) ||
      sourceReadStates.value.has(normalized)
    )
      return

    const key = JSON.stringify([current.id, normalized])
    const request: SourceReadRequest = {
      threadId: current.id,
      url: normalized,
      prompt: sourceReadPrompt(normalized, title),
      state: 'requesting',
      messageCount: current.messages.length,
    }
    sourceReadRequests.set(key, request)
    let queueId: string | undefined
    try {
      // Same follow-up as requestSourceRead, using the harness's acceptance callback.
      await harness.sendOrQueue(request.prompt, {
        kind: 'followup',
        onAccepted() {
          const accepted = store.getThread(current.id)
          if (!accepted) return
          queueId = accepted.steeringQueue.findLast(({ content }) => content === request.prompt)?.id
          sourceReadRequests.set(key, { ...request, state: 'accepted', queueId })
          if (store.activeThreadId === current.id) {
            toast.add({
              title: t(
                queueId ? 'workspace.sources.readQueued' : 'workspace.sources.readInProgress',
              ),
              duration: 1800,
            })
          }
        },
      })
    } catch (error) {
      if (store.activeThreadId === current.id) {
        toast.add({
          description: toClientErrorMessage(error instanceof Error ? error.message : String(error)),
          color: 'error',
        })
      }
    } finally {
      if (!queueId) sourceReadRequests.delete(key)
    }
  }

  const artifactShortcuts: Partial<Record<string, ArtifactTab>> = {
    Digit1: 'report',
    Digit2: 'graph',
    Digit3: 'sources',
  }
  useEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || config.showConfigManager) return
    if (
      (event.metaKey || event.ctrlKey) &&
      event.shiftKey &&
      event.code === 'KeyO' &&
      !event.repeat
    ) {
      event.preventDefault()
      void createThread()
    } else if (event.key === 'Escape' && !sidebarOverlayOpen.value) {
      if (evidenceOpen.value && !mobile.value) evidenceOpen.value = false
      else if (!evidenceOpen.value && showArtifactPane.value && activeTab.value === 'graph')
        selectNode(undefined)
    } else if (
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey &&
      !event.repeat
    ) {
      const target = event.composedPath()[0]
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"]'))
      )
        return
      const tab = artifactShortcuts[event.code]
      if (event.code === 'KeyB') sidebarOpen.value = !sidebarOpen.value
      else if (event.code === 'Comma') {
        sidebarOverlayOpen.value = false
        config.showConfigManager = true
      } else if (tab) showArtifact(tab)
      else return
      event.preventDefault()
    }
  })
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <WorkspaceTopbar
      :sidebar-open="sidebarOpen"
      :thread-title="thread?.title ?? ''"
      :thread-status="thread?.status ?? 'idle'"
      :active-tab="activeTab"
      v-model:mobile-pane="mobilePane"
      :is-mobile="mobile"
      :graph-node-count="graph.nodes.length"
      :source-count="auditedSources.length"
      :has-artifacts="hasArtifacts"
      :report-count="reports.length"
      :report-version="reportVersion"
      @toggle-sidebar="sidebarOpen = !sidebarOpen"
      @update:active-tab="showArtifact"
    />
    <div class="flex min-h-0 flex-1 overflow-hidden">
      <ThreadSidebar
        v-model:open="sidebarOpen"
        :inline="desktop"
        @create-thread="createThread"
        @thread-selected="showThread"
      />
      <main ref="workArea" class="flex min-w-0 flex-1 overflow-hidden">
        <ConversationPane
          v-show="showChat"
          ref="conversation"
          class="shrink-0"
          :class="
            dragging
              ? 'select-none'
              : 'transition-[width] duration-200 ease-out motion-reduce:transition-none'
          "
          :style="{ width: mobile || !showArtifactPane ? '100%' : `${ratio * 100}%` }"
          :harness="harness"
          :visible="showChat"
          :highlighted-call-id="highlightedCallId"
          @locate-node="locateNode"
          @inspect-citation="inspectCitation"
          @open-report="openReport"
        />
        <WorkspaceResizer
          v-if="!mobile && showArtifactPane"
          :ratio="ratio"
          :default-ratio="defaultRatio"
          :min-chat-width="minChatWidth"
          @update:ratio="savedRatio = $event"
          @update:dragging="dragging = $event"
        />
        <ArtifactPane
          v-show="showArtifactPane"
          :key="thread?.id"
          ref="artifact"
          :visible="showArtifactPane"
          :citation-scope="workArea"
          :active-tab="activeTab"
          :thread-title="thread?.title ?? ''"
          :reports="reports"
          :active-report-id="thread?.activeReportId"
          :streaming="Boolean(writingReportCallId)"
          :streaming-markdown="streamingReportMarkdown"
          :graph="graph"
          :selected-node-id="selectedNodeId"
          :sources="auditedSources"
          :source-read-states="sourceReadStates"
          :selected-source-url="selectedSourceUrl"
          :learnings="learnings"
          :is-running="isRunning"
          v-model:evidence-open="evidenceOpen"
          v-model:selected-evidence-index="evidenceIndex"
          @select-version="openReport"
          @open-report="showArtifact('report')"
          @request-regenerate="harness.sendOrQueue($t('workspace.report.regeneratePrompt'))"
          @select-node="selectNode"
          @retry-node="harness.retryGraphNode"
          @ask-about-node="askAboutNode"
          @inspect-citation="inspectCitation"
          @ask-about-evidence="askAboutEvidence"
          @locate-source="locateSource"
          @read-source="readSource"
          @ask-about-source="askAboutSource"
        />
      </main>
    </div>
    <ConfigManager />
    <AccessPasswordModal v-if="config.isServerMode" />
    <ClientOnly>
      <AutoUpdateToast />
    </ClientOnly>
  </div>
</template>
