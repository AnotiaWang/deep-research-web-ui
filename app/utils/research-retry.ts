import { isChildNode } from '~/utils/tree-node'
import type { ResearchLearning } from '~~/shared/types/research-session'

export function resolveResearchRetryQuery(
  originalQuery: string,
  retryNode: { id: string; label: string },
) {
  return retryNode.id === '0' ? originalQuery : retryNode.label
}

export function hasResearchRetryEvidence(
  searchResults: Record<string, { learnings?: ResearchLearning[] }>,
  retryNodeId: string,
) {
  return Object.entries(searchResults).some(
    ([nodeId, result]) =>
      (nodeId === retryNodeId || isChildNode(retryNodeId, nodeId)) && result.learnings?.length,
  )
}
