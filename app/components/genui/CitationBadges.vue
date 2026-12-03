<script setup lang="ts">
  import { computed, inject } from 'vue'
  import { GENUI_CONTEXT_KEY } from './context'

  const props = defineProps<{ citations?: ReadonlyArray<number> }>()
  const context = inject(GENUI_CONTEXT_KEY)
  const { t } = useI18n()
  const validCitations = computed(() =>
    [...new Set(props.citations)].flatMap((index) => {
      if (!Number.isInteger(index) || index < 1) return []
      const learning = context?.learnings.value[index - 1]
      if (!learning) return []
      return [
        {
          index,
          label: `${t('workspace.genui.inspectCitation', { index })} — ${learning.title || learning.url}`,
        },
      ]
    }),
  )
</script>

<template>
  <span
    v-if="validCitations.length"
    class="inline-flex max-w-full flex-wrap items-center gap-1 align-baseline"
  >
    <button
      v-for="{ index, label } in validCitations"
      :key="index"
      type="button"
      :title="label"
      :aria-label="label"
      class="rounded bg-[var(--ws-surface-subtle)] px-1 py-0.5 font-(family-name:--ws-font-mono) text-[11px] leading-none font-medium text-[var(--ws-ink-secondary)] tabular-nums transition-colors hover:bg-[var(--ws-surface-hover)] hover:text-[var(--ws-ink)] focus-visible:ring-1 focus-visible:ring-[var(--ws-ink)] focus-visible:outline-none"
      @click.stop="context?.inspectCitation(index)"
    >
      [{{ index }}]
    </button>
  </span>
</template>
