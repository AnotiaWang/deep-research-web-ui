import assert from 'node:assert/strict'
import { it } from 'node:test'
import { shallowRef } from 'vue'
import { useWorkspaceGraphPositions } from '~/utils/workspace-graph-layout'

it('positions streamed siblings immediately and reserves space for two-line nodes', () => {
  const graph = shallowRef({
    nodes: [{ id: 'root', status: 'completed' }],
    edges: [{ source: 'root', target: 'not-yet-streamed' }],
  })
  const positions = useWorkspaceGraphPositions(() => graph.value)
  assert.deepEqual([...positions.value.keys()], ['root'])

  graph.value = {
    nodes: [
      ...graph.value.nodes,
      { id: 'first', status: 'queued' },
      { id: 'second', status: 'queued' },
    ],
    edges: [
      { source: 'root', target: 'first' },
      { source: 'root', target: 'second' },
    ],
  }
  // Read synchronously, before Vue has flushed any watchers.
  const laidOut = positions.value
  const first = laidOut.get('first')!
  const second = laidOut.get('second')!
  assert.equal(first.x, second.x)
  assert.ok(first.x > laidOut.get('root')!.x)
  assert.ok(Math.abs(first.y - second.y) >= 80 + 36)

  graph.value = {
    ...graph.value,
    nodes: graph.value.nodes.map((node) => ({ ...node, status: 'searching' })),
  }
  assert.strictEqual(positions.value, laidOut)
})
