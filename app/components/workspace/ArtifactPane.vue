<script setup lang="ts">
  import type {
    ReportVersion,
    ResearchGraphNode,
    ResearchGraphSnapshot,
  } from '~~/shared/types/agent-thread'
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import type { ArtifactTab } from './WorkspaceTopbar.vue'
  import EvidenceSheet from './EvidenceSheet.vue'
  import GraphView from './GraphView.vue'
  import ReportView from './ReportView.vue'
  import SourcesView, { type AuditedSourceItem } from './SourcesView.vue'

  const props = defineProps<{
    activeTab: ArtifactTab
    isMobile: boolean
    visible: boolean
    threadTitle: string
    reports: ReadonlyArray<ReportVersion>
    activeReportId?: string
    streaming?: boolean
    streamingMarkdown?: string
    graph: ResearchGraphSnapshot
    selectedNodeId?: string
    sources: ReadonlyArray<AuditedSourceItem>
    selectedSourceUrl?: string
    learnings: ReadonlyArray<ResearchLearning>
    isRunning: boolean
    evidenceOpen: boolean
    selectedEvidenceIndex: number
  }>()
  const emit = defineEmits<{
    'select-version': [reportId: string]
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

  const graphView = useTemplateRef<InstanceType<typeof GraphView>>('graphView')
  const graphVisited = ref(props.activeTab === 'graph')
  watch(
    () => props.activeTab,
    (tab) => {
      if (tab === 'graph') graphVisited.value = true
    },
  )
  const citedIndices = computed(
    () =>
      (props.reports.find(({ id }) => id === props.activeReportId) ?? props.reports.at(-1))
        ?.citedIndices ?? [],
  )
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
    class="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--ws-surface)]"
  >
    <ReportView
      v-if="activeTab === 'report'"
      :reports="reports"
      :active-report-id="activeReportId"
      :learnings="learnings"
      :streaming="streaming"
      :streaming-markdown="streamingMarkdown"
      :thread-title="threadTitle"
      @select-version="emit('select-version', $event)"
      @request-regenerate="emit('request-regenerate')"
      @inspect-citation="emit('inspect-citation', $event)"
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
      :is-running="isRunning"
      :selected-url="selectedSourceUrl"
      @read-source="emit('read-source', $event)"
      @ask-about-source="emit('ask-about-source', $event)"
      @inspect-citation="emit('inspect-citation', $event)"
    />
    <EvidenceSheet
      :open="evidenceOpen"
      :is-mobile="isMobile"
      :learnings="learnings"
      :cited-indices="citedIndices"
      :selected-index="selectedEvidenceIndex"
      @update:open="emit('update:evidenceOpen', $event)"
      @update:selected-index="emit('update:selectedEvidenceIndex', $event)"
      @ask-about-evidence="emit('ask-about-evidence', $event)"
      @locate-source="emit('locate-source', $event)"
    />
  </section>
</template>
