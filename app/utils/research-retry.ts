import { isChildNode, nodeDepth, parentNodeId } from '~/utils/tree-node'
import type { ResearchLearning } from '~~/shared/types/research-session'

export function resolveResearchRetryQuery(
  originalQuery: string,
  retryNode: { id: string; label: string },
) {
  return retryNode.id === '0' ? originalQuery : retryNode.label
}

export function resolveResearchRetryDepth(retryNode: { id: string; researchRound?: number }) {
  const parentId = parentNodeId(retryNode.id)
  return retryNode.researchRound ?? (parentId ? nodeDepth(parentId) : 1)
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
