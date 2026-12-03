<script setup lang="ts">
  import type {
    ReportVersion,
    ResearchGraphNode,
    ResearchGraphSnapshot,
  } from '~~/shared/types/agent-thread'
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import { normalizeReadableUrl } from '~~/shared/utils/source-url'
  import { readCitationAnchor } from '~/utils/markdown'
  import type { ArtifactTab } from './WorkspaceTopbar.vue'
  import CitationPopover from './CitationPopover.vue'
  import EvidenceSheet from './EvidenceSheet.vue'
  import GraphView from './GraphView.vue'
  import ReportView from './ReportView.vue'
  import SourcesView, {
    type AuditedSourceItem,
    type ReportCitationTarget,
    type SourceReadState,
  } from './SourcesView.vue'

  const props = defineProps<{
    activeTab: ArtifactTab
    visible: boolean
    citationScope: HTMLElement | null
    threadTitle: string
    reports: ReadonlyArray<ReportVersion>
    activeReportId?: string
    streaming?: boolean
    streamingMarkdown?: string
    graph: ResearchGraphSnapshot
    selectedNodeId?: string
    sources: ReadonlyArray<AuditedSourceItem>
    sourceReadStates: ReadonlyMap<string, SourceReadState>
    selectedSourceUrl?: string
    learnings: ReadonlyArray<ResearchLearning>
    isRunning: boolean
    evidenceOpen: boolean
    selectedEvidenceIndex: number
  }>()
  const emit = defineEmits<{
    'select-version': [reportId: string]
    'open-report': []
    'request-regenerate': []
    'select-node': [nodeId: string | undefined, toolCallId?: string]
    'retry-node': [nodeId: string]
    'ask-about-node': [node: ResearchGraphNode]
    'inspect-citation': [learningIndex: number]
    'update:evidenceOpen': [open: boolean]
    'update:selectedEvidenceIndex': [index: number]
    'ask-about-evidence': [payload: { learningIndex: number; learning: ResearchLearning }]
    'locate-source': [url: string]
    'read-source': [payload: { url: string; title?: string }]
    'ask-about-source': [payload: { url: string; title?: string }]
  }>()

  const pane = useTemplateRef<HTMLElement>('pane')
  const { width: paneWidth } = useElementSize(pane)
  const reportViewRef = useTemplateRef<InstanceType<typeof ReportView>>('reportView')
  const reportByIndex = shallowRef<ReadonlyMap<number, number>>(new Map())
  const reportByUrl = shallowRef<ReadonlyMap<string, { count: number; firstIndex: number }>>(
    new Map(),
  )
  const REPORT_CITATION_INTERVAL_MS = 250
  let reportBody: HTMLElement | null = null
  let reportScanTimer: ReturnType<typeof setTimeout> | undefined
  let lastReportScan = -Infinity
  let reportIndexDirty = false
  let indexedWhileStreaming = false
  const graphView = useTemplateRef<InstanceType<typeof GraphView>>('graphView')
  const graphVisited = ref(props.activeTab === 'graph')
  watch(
    () => props.activeTab,
    (tab) => {
      if (tab === 'graph') graphVisited.value = true
    },
  )
  const citedIndices = computed(() =>
    props.streaming && props.streamingMarkdown !== undefined
      ? [...reportByIndex.value.keys()]
      : ((props.reports.find(({ id }) => id === props.activeReportId) ?? props.reports.at(-1))
          ?.citedIndices ?? []),
  )

  function onReportBodyReady(root: HTMLElement | null) {
    const changedRoot = root !== reportBody
    reportBody = root
    reportIndexDirty = true
    const remaining = REPORT_CITATION_INTERVAL_MS - (performance.now() - lastReportScan)
    if (changedRoot || !root || !props.streaming || remaining <= 0) {
      refreshReportIndex()
    } else {
      reportScanTimer ??= setTimeout(refreshReportIndex, remaining)
    }
  }

  function refreshReportIndex() {
    clearTimeout(reportScanTimer)
    reportScanTimer = undefined
    lastReportScan = performance.now()
    reportIndexDirty = false
    indexedWhileStreaming = Boolean(props.streaming)
    const byIndex = new Map<number, number>()
    const byUrl = new Map<string, { count: number; firstIndex: number }>()
    for (const link of reportBody?.querySelectorAll('.citation-ref[data-citation-index] > a') ??
      []) {
      const citation = readCitationAnchor(link, props.learnings)
      if (!citation) continue
      const { index, learning } = citation
      byIndex.set(index, (byIndex.get(index) ?? 0) + 1)
      const url = normalizeReadableUrl(learning.url)
      if (!url) continue
      const source = byUrl.get(url)
      if (source) source.count++
      else byUrl.set(url, { count: 1, firstIndex: index })
    }
    reportByIndex.value = byIndex
    reportByUrl.value = byUrl
  }

  watch(
    () => props.streaming,
    async (streaming) => {
      if (streaming) return
      // Let ReportView publish the final DOM first; don't repeat its unthrottled scan.
      await nextTick()
      if (!props.streaming && reportBody && (reportIndexDirty || indexedWhileStreaming))
        refreshReportIndex()
    },
    { flush: 'post' },
  )
  watch(
    [() => props.activeTab, () => props.evidenceOpen],
    ([tab, evidenceOpen]) => {
      if (reportIndexDirty && (tab === 'sources' || evidenceOpen)) refreshReportIndex()
    },
    { flush: 'post' },
  )
  onBeforeUnmount(() => clearTimeout(reportScanTimer))

  async function locateReportCitation(target: ReportCitationTarget) {
    if (reportIndexDirty) refreshReportIndex()
    const learningIndex =
      'learningIndex' in target
        ? target.learningIndex
        : reportByUrl.value.get(normalizeReadableUrl(target.url) ?? '')?.firstIndex
    if (learningIndex === undefined || !reportByIndex.value.has(learningIndex)) return

    if (props.evidenceOpen) emit('update:evidenceOpen', false)
    emit('open-report')
    await nextTick()
    if (await reportViewRef.value?.scrollToCitation(learningIndex)) {
      reportBody
        ?.querySelector<HTMLElement>('.citation-ref[data-report-citation-highlight] > a')
        ?.focus({ preventScroll: true })
    }
  }

  function selectNode(nodeId: string | undefined, toolCallId?: string) {
    emit('select-node', nodeId, toolCallId)
  }

  defineExpose({
    focusNode: async (nodeId: string) => {
      await nextTick()
      await graphView.value?.focusNode(nodeId)
    },
    fitGraph: () => graphView.value?.fitGraph(),
  })
</script>

<template>
  <section
    ref="pane"
    class="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--ws-surface)]"
  >
    <ReportView
      v-show="activeTab === 'report'"
      ref="reportView"
      :reports="reports"
      :active-report-id="activeReportId"
      :learnings="learnings"
      :streaming="streaming"
      :streaming-markdown="streamingMarkdown"
      :thread-title="threadTitle"
      @select-version="emit('select-version', $event)"
      @request-regenerate="emit('request-regenerate')"
      @inspect-citation="emit('inspect-citation', $event)"
      @citation-body-ready="onReportBodyReady"
    />
    <GraphView
      v-if="graphVisited"
      v-show="activeTab === 'graph'"
      ref="graphView"
      :graph="graph"
      :selected-node-id="selectedNodeId"
      :learnings="learnings"
      :is-running="isRunning"
      :active="visible && activeTab === 'graph'"
      @select-node="selectNode"
      @retry-node="emit('retry-node', $event)"
      @ask-about-node="emit('ask-about-node', $event)"
      @inspect-citation="emit('inspect-citation', $event)"
    />
    <SourcesView
      v-if="activeTab === 'sources'"
      :sources="sources"
      :selected-url="selectedSourceUrl"
      :read-states="sourceReadStates"
      :report-citations="reportByUrl"
      @read-source="emit('read-source', $event)"
      @ask-about-source="emit('ask-about-source', $event)"
      @inspect-citation="emit('inspect-citation', $event)"
      @locate-report-citation="locateReportCitation"
    />
    <EvidenceSheet
      :open="evidenceOpen"
      :wide="visible && paneWidth >= 540 && !(activeTab === 'graph' && selectedNodeId)"
      :learnings="learnings"
      :cited-indices="citedIndices"
      :selected-index="selectedEvidenceIndex"
      :report-citations="reportByIndex"
      @update:open="emit('update:evidenceOpen', $event)"
      @update:selected-index="emit('update:selectedEvidenceIndex', $event)"
      @ask-about-evidence="emit('ask-about-evidence', $event)"
      @locate-source="emit('locate-source', $event)"
      @locate-report-citation="locateReportCitation"
    />
    <CitationPopover
      :scope="citationScope"
      :learnings="learnings"
      :disabled="evidenceOpen"
      @inspect-citation="emit('inspect-citation', $event)"
    />
  </section>
</template>

<style scoped>
  :deep(
    :is(p, li, td, th, blockquote, h1, h2, h3, h4, h5, h6):has(
      .citation-ref[data-report-citation-highlight]
    )
  ) {
    background-color: var(--ws-accent-verified-soft);
    border-radius: 0.25rem;
  }
</style>
