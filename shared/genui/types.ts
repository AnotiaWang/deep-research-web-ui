import type { Spec } from '@json-render/core'

export type GenUISpec = Spec

export interface GenUIValidationOptions {
  /** Allow a container to remain empty while its child elements are arriving. */
  streaming?: boolean
  /** Omit citations above this evidence index. */
  maxCitation?: number
}

export type GenUIValidationResult =
  | { ok: true; spec: Spec; nodeCount: number; maxDepth: number; prunedCount: number }
  | { ok: false; reason: string }

export type MixedSegment =
  | { type: 'markdown'; id: string; markdown: string }
  | {
      type: 'spec'
      id: string
      raw: string
      closed: boolean
      spec: Spec | null
      /** An unclosed, in-budget block that is waiting for a usable spec. */
      pending: boolean
      bytes: number
    }
