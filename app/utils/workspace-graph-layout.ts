import dagre from '@dagrejs/dagre'
import { computed } from 'vue'

type GraphTopology = {
  nodes: ReadonlyArray<{ id: string }>
  edges: ReadonlyArray<{ source: string; target: string }>
}

export function useWorkspaceGraphPositions(getGraph: () => GraphTopology) {
  const layoutKey = computed(() => {
    const { nodes, edges } = getGraph()
    return JSON.stringify({
      nodes: nodes.map(({ id }) => id),
      edges: edges.map(({ source, target }) => [source, target]),
    })
  })

  return computed(() => {
    // Keep status, labels and animation out of the layout dependencies.
    const { nodes, edges } = JSON.parse(layoutKey.value) as {
      nodes: string[]
      edges: [string, string][]
    }
    const layout = new dagre.graphlib.Graph()
      .setGraph({ rankdir: 'LR', nodesep: 36, ranksep: 48 })
      .setDefaultEdgeLabel(() => ({}))
    const width = 220
    const height = 80
    for (const id of nodes) layout.setNode(id, { width, height })
    for (const [source, target] of edges)
      if (layout.hasNode(source) && layout.hasNode(target)) layout.setEdge(source, target)
    dagre.layout(layout)
    return new Map(
      nodes.map((id) => {
        const { x, y } = layout.node(id)
        return [id, { x: x - width / 2, y: y - height / 2 }]
      }),
    )
  })
}
