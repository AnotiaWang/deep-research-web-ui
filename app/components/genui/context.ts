import type { InferComponentProps } from '@json-render/core'
import type { ComputedRef, InjectionKey } from 'vue'
import type { GenUIComponentName, genuiCatalog } from '~~/shared/genui/catalog'
import type { ResearchLearning } from '~~/shared/types/research-session'

export type GenUIProps<Name extends GenUIComponentName> = InferComponentProps<
  typeof genuiCatalog,
  Name
>

export interface GenUIContextValue {
  learnings: ComputedRef<ReadonlyArray<ResearchLearning>>
  surface: ComputedRef<'chat' | 'report'>
  streaming: ComputedRef<boolean>
  inspectCitation: (learningIndex: number) => void
}

export const GENUI_CONTEXT_KEY: InjectionKey<GenUIContextValue> = Symbol('ws:genui-context')
