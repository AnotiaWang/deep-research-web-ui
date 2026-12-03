<script setup lang="ts">
  import { degradeSpecsInMarkdown } from '~~/shared/genui/index'
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import { renderSafeMarkdown } from '~/utils/markdown'
  import { diffReportBlocks, type ReportDiffBlock } from '~/utils/report-diff'

  const props = defineProps<{
    previous: string
    current: string
    learnings: ReadonlyArray<ResearchLearning>
  }>()

  type Block = Extract<ReportDiffBlock, { kind: 'removed' }>['before']
  function render(block: Block) {
    const { token } = block
    if (token.type === 'code' && token.lang?.trim().toLowerCase() === 'spec')
      return renderSafeMarkdown(degradeSpecsInMarkdown(block.markdown), props.learnings)
    return renderSafeMarkdown([token], props.learnings)
  }

  const blocks = computed(() =>
    diffReportBlocks(props.previous, props.current).map((block) => {
      if (block.kind === 'modified')
        return { kind: block.kind, before: render(block.before), after: render(block.after) }
      if (block.kind === 'removed') return { kind: block.kind, before: render(block.before) }
      return { kind: block.kind, after: render(block.after) }
    }),
  )
</script>

<template>
  <div class="ws-prose-report prose prose-sm mx-auto max-w-[68ch] break-words dark:prose-invert">
    <p
      v-if="blocks.every(({ kind }) => kind === 'unchanged')"
      class="not-prose mb-5 border-b border-[var(--ws-border)] pb-3 text-xs text-[var(--ws-ink-secondary)]"
    >
      {{ $t('workspace.report.diffNoChanges') }}
    </p>
    <template v-for="(block, index) in blocks" :key="index">
      <details v-if="block.kind === 'removed'" class="ws-report-diff ws-report-diff--before">
        <summary class="not-prose cursor-pointer text-xs font-medium">
          {{ $t('workspace.report.diffRemoved') }}
        </summary>
        <div v-html="block.before" />
      </details>
      <div v-else-if="block.kind === 'modified'" class="my-3 space-y-1">
        <div class="ws-report-diff ws-report-diff--before">
          <div class="not-prose text-xs font-medium">{{ $t('workspace.report.diffBefore') }}</div>
          <div v-html="block.before" />
        </div>
        <div class="ws-report-diff ws-report-diff--after">
          <div class="not-prose text-xs font-medium">{{ $t('workspace.report.diffAfter') }}</div>
          <div v-html="block.after" />
        </div>
      </div>
      <div v-else-if="block.kind === 'added'" class="ws-report-diff ws-report-diff--after">
        <div class="not-prose text-xs font-medium">{{ $t('workspace.report.diffAdded') }}</div>
        <div v-html="block.after" />
      </div>
      <div v-else v-html="block.after" />
    </template>
  </div>
</template>
