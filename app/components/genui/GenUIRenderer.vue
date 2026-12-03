<script setup lang="ts">
  import type { Spec } from '@json-render/core'
  import { JSONUIProvider, Renderer } from '@json-render/vue'
  import { computed, provide } from 'vue'
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import { GENUI_CONTEXT_KEY } from './context'
  import { genuiRegistry } from './registry'

  const props = defineProps<{
    spec: Spec | null
    learnings: ReadonlyArray<ResearchLearning>
    surface: 'chat' | 'report'
    streaming?: boolean
    pending?: boolean
  }>()
  const emit = defineEmits<{
    'inspect-citation': [learningIndex: number]
  }>()

  provide(GENUI_CONTEXT_KEY, {
    learnings: computed(() => props.learnings),
    surface: computed(() => props.surface),
    streaming: computed(() => props.streaming),
    inspectCitation: (index) => emit('inspect-citation', index),
  })

  const showPlaceholder = computed(() => {
    if (!props.spec) return props.pending
    if (!props.streaming) return false

    // The parser can expose a valid container before any of its children arrive.
    const root = props.spec.elements[props.spec.root]
    return (
      root &&
      (root.type === 'Stack' || root.type === 'Grid' || root.type === 'MetricGrid') &&
      !root.children?.length
    )
  })
  const EmptyFallback = () => null
</script>

<template>
  <div
    v-if="showPlaceholder"
    :data-genui-surface="surface"
    role="status"
    class="ws-genui not-prose my-3 flex items-center gap-2.5 rounded-xl border border-[var(--ws-border)] bg-[var(--ws-genui-card)] px-4 py-3 text-xs text-[var(--ws-ink-secondary)]"
  >
    <span aria-hidden="true" class="ws-dot-pulse size-2 rounded-full bg-[var(--ws-accent-run)]" />
    {{ $t('workspace.genui.streamingPlaceholder') }}
  </div>
  <div
    v-else-if="spec"
    :data-genui-surface="surface"
    :data-genui-streaming="streaming ? '' : undefined"
    class="ws-genui not-prose @container my-4 w-full min-w-0 text-[var(--ws-ink)]"
    :class="streaming && 'transition-opacity duration-150 motion-reduce:transition-none'"
  >
    <JSONUIProvider :registry="genuiRegistry">
      <Renderer
        :spec="spec"
        :registry="genuiRegistry"
        :loading="streaming"
        :fallback="EmptyFallback"
      />
    </JSONUIProvider>
  </div>
</template>
