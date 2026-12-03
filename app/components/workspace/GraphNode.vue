<script setup lang="ts">
  import { Handle, Position } from '@vue-flow/core'
  import type {
    ResearchGraphNode,
    ResearchGraphNodeKind,
    ResearchGraphNodeStatus,
  } from '~~/shared/types/agent-thread'

  const props = defineProps<{ node: ResearchGraphNode; selected?: boolean }>()
  const emit = defineEmits<{ select: [nodeId: string] }>()
  const { t } = useI18n()
  const icons: Record<ResearchGraphNodeKind, string> = {
    root: 'i-lucide-compass',
    search: 'i-lucide-search',
    read: 'i-lucide-book-open',
    followup: 'i-lucide-corner-down-right',
  }
  const running = 'text-[var(--ws-accent-run)] ws-dot-pulse'
  const colors: Record<ResearchGraphNodeStatus, string> = {
    queued: 'text-[var(--ws-ink-muted)]',
    searching: running,
    reading: running,
    extracting: running,
    completed: 'text-[var(--ws-accent-verified)]',
    no_evidence: 'text-[var(--ws-accent-pending)]',
    error: 'text-[var(--ws-accent-error)]',
    interrupted: 'text-[var(--ws-ink-muted)]',
  }
  const statusLabel = computed(() => {
    const { status, searchFailureReason } = props.node
    if (status === 'completed') return
    if (status === 'interrupted') return t('workspace.status.interrupted')
    if (status === 'error' && searchFailureReason)
      return t(`webBrowsing.searchFailures.${searchFailureReason}.title`)
    return t(`workspace.activity.badges.${status}`)
  })
</script>

<template>
  <button
    type="button"
    class="pointer-events-auto block min-h-[56px] w-[220px] min-w-[160px] max-w-[240px] cursor-pointer rounded-lg border bg-[var(--ws-surface)] px-3 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--ws-ink)]"
    :class="
      selected
        ? 'border-[var(--ws-accent-verified)] ring-2 ring-[var(--ws-accent-verified-soft)] ring-offset-1 ring-offset-[var(--ws-surface)]'
        : 'border-[var(--ws-border-strong)] hover:border-[var(--ws-ink)]/40'
    "
    :aria-pressed="selected ?? false"
    @click.stop="emit('select', node.id)"
  >
    <Handle type="target" :position="Position.Left" class="pointer-events-none opacity-0" />
    <span class="mb-0.5 flex items-center justify-between gap-2">
      <UIcon :name="icons[node.kind]" class="size-3.5 shrink-0" :class="colors[node.status]" />
      <span class="flex min-w-0 items-center gap-1">
        <span
          v-if="statusLabel"
          class="truncate rounded bg-[var(--ws-surface-subtle)] px-1.5 text-[11px] leading-4"
          :class="
            ['searching', 'reading', 'extracting'].includes(node.status)
              ? 'text-[var(--ws-accent-run)]'
              : colors[node.status]
          "
          :title="statusLabel"
          >{{ statusLabel }}</span
        >
        <span
          v-if="node.verifiedCount > 0"
          class="shrink-0 rounded bg-[var(--ws-accent-verified-soft)] px-1.5 text-[11px] leading-4 font-medium tabular-nums text-[var(--ws-accent-verified)]"
          :aria-label="$t('workspace.activity.evidenceCount', { count: node.verifiedCount })"
          >{{ node.verifiedCount }}</span
        >
      </span>
    </span>
    <span
      class="line-clamp-2 text-xs leading-snug font-medium break-words text-[var(--ws-ink)]"
      :title="node.label"
      >{{ node.label }}</span
    >
    <Handle type="source" :position="Position.Right" class="pointer-events-none opacity-0" />
  </button>
</template>
