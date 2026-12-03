<script setup lang="ts">
  import CitationBadges from './CitationBadges.vue'
  import type { GenUIProps } from './context'

  defineProps<{ data: GenUIProps<'MetricCard'> }>()
  const trendIcon = {
    up: 'i-lucide-trending-up',
    down: 'i-lucide-trending-down',
    neutral: 'i-lucide-minus',
  }
  const toneClass = {
    positive: 'bg-[var(--ws-accent-verified-soft)] text-[var(--ws-accent-verified)]',
    negative: 'bg-[var(--ws-accent-error-soft)] text-[var(--ws-accent-error)]',
    warning: 'bg-[var(--ws-accent-pending-soft)] text-[var(--ws-accent-pending)]',
    neutral: 'bg-[var(--ws-surface-subtle)] text-[var(--ws-ink-secondary)]',
  }
</script>

<template>
  <div
    class="flex min-w-0 flex-col justify-between rounded-xl border border-[var(--ws-border)] bg-[var(--ws-genui-card)] p-3.5"
  >
    <div class="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
      <span
        class="min-w-0 text-[11.5px] leading-snug font-medium wrap-anywhere text-[var(--ws-ink-secondary)]"
        >{{ data.label }}</span
      >
      <CitationBadges :citations="data.citations" />
    </div>
    <div
      class="mt-2 flex min-w-0 flex-wrap items-baseline gap-1 font-(family-name:--ws-font-mono) tabular-nums"
    >
      <span
        class="text-[22px] leading-none font-semibold tracking-[-0.02em] wrap-anywhere text-[var(--ws-ink)]"
        >{{ data.value }}</span
      >
      <span v-if="data.unit" class="text-xs wrap-anywhere text-[var(--ws-ink-muted)]">{{
        data.unit
      }}</span>
    </div>
    <div v-if="data.delta || data.note" class="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
      <span
        v-if="data.delta"
        class="inline-flex min-w-0 items-center gap-0.5 rounded px-1.5 py-0.5 font-(family-name:--ws-font-mono) text-[11px] font-medium tabular-nums"
        :class="toneClass[data.tone]"
      >
        <UIcon
          v-if="data.trend"
          :name="trendIcon[data.trend]"
          class="size-3 shrink-0"
          aria-hidden="true"
        />
        <span class="wrap-anywhere">{{ data.delta }}</span>
      </span>
      <span
        v-if="data.note"
        class="text-[11.5px] leading-snug wrap-anywhere text-[var(--ws-ink-muted)]"
        >{{ data.note }}</span
      >
    </div>
  </div>
</template>
