<script setup lang="ts">
  import '@vue-flow/core/dist/style.css'
  import '@vue-flow/core/dist/theme-default.css'
  import '@vue-flow/controls/dist/style.css'
  import dagre from '@dagrejs/dagre'
  import { Background } from '@vue-flow/background'
  import { ControlButton, Controls } from '@vue-flow/controls'
  import { Position, VueFlow, useVueFlow, type Edge, type Node } from '@vue-flow/core'
  import type { ResearchGraphNode, ResearchGraphSnapshot } from '~~/shared/types/agent-thread'
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import GraphNode from './GraphNode.vue'
  import GraphNodeInspector from './GraphNodeInspector.vue'

  type GraphFlowNode = Node<ResearchGraphNode>
  const props = withDefaults(
    defineProps<{
      graph: ResearchGraphSnapshot
      selectedNodeId?: string
      learnings: ReadonlyArray<ResearchLearning>
      isRunning?: boolean
      active?: boolean
    }>(),
    { active: true },
  )
  const emit = defineEmits<{
    'select-node': [nodeId: string | undefined, toolCallId?: string]
    'retry-node': [nodeId: string]
    'ask-about-node': [node: ResearchGraphNode]
    'inspect-citation': [learningIndex: number]
  }>()

  const flowId = useId()
  const {
    dimensions,
    fitView,
    findNode,
    viewport,
    viewportRef,
    minZoom,
    maxZoom,
    zoomIn,
    zoomOut,
  } = useVueFlow(flowId)
  const locked = ref(false)
  const ready = ref(false)
  let pendingFocus: string | undefined
  const autoFit = ref(true)
  const selectedNode = computed(() =>
    props.graph.nodes.find(({ id }) => id === props.selectedNodeId),
  )
  const runningStatuses = new Set(['searching', 'reading', 'extracting'])
  const layoutKey = computed(() =>
    JSON.stringify({
      nodes: props.graph.nodes.map(({ id }) => id),
      edges: props.graph.edges.map(({ source, target }) => [source, target]),
    }),
  )
  const positions = shallowRef(new Map<string, { x: number; y: number }>())
  const nodesById = computed(() => new Map(props.graph.nodes.map((node) => [node.id, node])))
  const flowNodes = computed<GraphFlowNode[]>(() =>
    props.graph.nodes.map((node) => ({
      id: node.id,
      type: 'search',
      data: node,
      position: positions.value.get(node.id) ?? { x: 0, y: 0 },
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
    })),
  )
  const flowEdges = computed<Edge[]>(() =>
    props.graph.edges.flatMap(({ id, source, target }) => {
      const targetNode = nodesById.value.get(target)
      if (!nodesById.value.has(source) || !targetNode) return []
      return [
        {
          id,
          source,
          target,
          animated: runningStatuses.has(targetNode.status),
          style: { stroke: 'var(--ws-graph-edge)', strokeWidth: '1.25px' },
        },
      ]
    }),
  )

  watch(
    layoutKey,
    () => {
      const layout = new dagre.graphlib.Graph()
        .setGraph({ rankdir: 'LR', nodesep: 28, ranksep: 48 })
        .setDefaultEdgeLabel(() => ({}))
      const width = 220
      const height = 56
      for (const { id } of props.graph.nodes) layout.setNode(id, { width, height })
      for (const { source, target } of flowEdges.value) layout.setEdge(source, target)
      dagre.layout(layout)
      positions.value = new Map(
        layout.nodes().map((id) => {
          const { x, y } = layout.node(id)
          return [id, { x: x - width / 2, y: y - height / 2 }]
        }),
      )
    },
    { immediate: true },
  )

  async function focusNode(nodeId: string) {
    pendingFocus = nodeId
    await nextTick()
    const node = findNode(nodeId)
    if (!props.active || !ready.value || !node?.dimensions.width || pendingFocus !== nodeId) return
    // Opening the inspector can resize the pane before Vue Flow measures it.
    if (viewportRef.value?.offsetHeight !== dimensions.value.height) return
    pendingFocus = undefined
    autoFit.value = false
    await fitView({ nodes: [nodeId], maxZoom: 1.25, duration: 240 })
  }

  async function fitGraph() {
    await nextTick()
    if (!props.active || !ready.value) return
    await fitView({ maxZoom: 1.4 })
  }

  function syncViewport() {
    if (pendingFocus) void focusNode(pendingFocus)
    else if (autoFit.value) void fitGraph()
  }

  function initializeViewport() {
    ready.value = true
    syncViewport()
  }

  watch(
    () => props.active,
    (active) => {
      if (active) syncViewport()
    },
    { flush: 'post' },
  )
  watch(() => dimensions.value.height, syncViewport)

  function selectNode(nodeId: string) {
    emit('select-node', nodeId, nodesById.value.get(nodeId)?.toolCallId)
  }

  defineExpose({ focusNode, fitGraph })
</script>

<template>
  <div class="ws-flow relative flex h-full min-h-0 w-full flex-col">
    <ClientOnly>
      <VueFlow
        v-if="graph.nodes.length"
        :id="flowId"
        class="min-h-0 flex-1"
        :nodes="flowNodes"
        :edges="flowEdges"
        :min-zoom="0.25"
        :max-zoom="2.5"
        :nodes-draggable="false"
        :nodes-connectable="false"
        :elements-selectable="false"
        :edges-updatable="false"
        :pan-on-drag="!locked"
        :pan-on-scroll="false"
        :zoom-on-scroll="!locked"
        :zoom-on-double-click="false"
        :zoom-on-pinch="!locked"
        @pane-ready="initializeViewport"
        @nodes-initialized="syncViewport"
        @move="
          ({ event }) => {
            if (event.sourceEvent) autoFit = false
          }
        "
      >
        <template #node-search="{ data }">
          <GraphNode :node="data" :selected="selectedNodeId === data.id" @select="selectNode" />
        </template>
        <Background variant="dots" :gap="18" :size="1" pattern-color="var(--ws-graph-dot)" />
        <Controls
          position="bottom-left"
          :show-zoom="false"
          :show-fit-view="false"
          :show-interactive="false"
        >
          <ControlButton
            :aria-label="$t('graphControls.zoomIn')"
            :title="$t('graphControls.zoomIn')"
            :disabled="viewport.zoom >= maxZoom"
            @click="
              () => {
                autoFit = false
                zoomIn()
              }
            "
            ><UIcon name="i-lucide-plus" class="size-3.5"
          /></ControlButton>
          <ControlButton
            :aria-label="$t('graphControls.zoomOut')"
            :title="$t('graphControls.zoomOut')"
            :disabled="viewport.zoom <= minZoom"
            @click="
              () => {
                autoFit = false
                zoomOut()
              }
            "
            ><UIcon name="i-lucide-minus" class="size-3.5"
          /></ControlButton>
          <ControlButton
            :aria-label="$t('graphControls.fitView')"
            :title="$t('graphControls.fitView')"
            @click="
              () => {
                autoFit = true
                fitGraph()
              }
            "
            ><UIcon name="i-lucide-scan" class="size-3.5"
          /></ControlButton>
          <ControlButton
            :aria-label="$t(locked ? 'graphControls.unlockView' : 'graphControls.lockView')"
            :title="$t(locked ? 'graphControls.unlockView' : 'graphControls.lockView')"
            :aria-pressed="locked"
            @click="locked = !locked"
            ><UIcon :name="locked ? 'i-lucide-lock' : 'i-lucide-lock-open'" class="size-3.5"
          /></ControlButton>
        </Controls>
      </VueFlow>
    </ClientOnly>
    <div
      v-if="!graph.nodes.length"
      class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-5 text-center text-xs text-[var(--ws-ink-muted)]"
    >
      <UIcon name="i-lucide-git-branch" class="size-4" />
      <p>{{ $t('workspace.graph.empty') }}</p>
    </div>

    <GraphNodeInspector
      v-if="selectedNode"
      :key="selectedNode.id"
      :node="selectedNode"
      :learnings="learnings"
      :disabled="isRunning"
      @close="emit('select-node', undefined)"
      @retry-node="emit('retry-node', $event)"
      @ask-about-node="emit('ask-about-node', $event)"
      @inspect-citation="emit('inspect-citation', $event)"
    />
  </div>
</template>
