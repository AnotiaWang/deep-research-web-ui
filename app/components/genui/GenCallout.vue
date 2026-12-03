<script setup lang="ts">
  import CitationBadges from './CitationBadges.vue'
  import type { GenUIProps } from './context'

  defineProps<{ data: GenUIProps<'Callout'> }>()
  const tones = {
    info: {
      icon: 'i-lucide-info',
      color: 'text-[var(--ws-accent-run)]',
      card: 'border-l-[var(--ws-accent-run)] bg-[var(--ws-accent-run-soft)]/55',
    },
    verified: {
      icon: 'i-lucide-badge-check',
      color: 'text-[var(--ws-accent-verified)]',
      card: 'border-l-[var(--ws-accent-verified)] bg-[var(--ws-accent-verified-soft)]/60',
    },
    warning: {
      icon: 'i-lucide-triangle-alert',
      color: 'text-[var(--ws-accent-pending)]',
      card: 'border-l-[var(--ws-accent-pending)] bg-[var(--ws-accent-pending-soft)]/60',
    },
    danger: {
      icon: 'i-lucide-shield-alert',
      color: 'text-[var(--ws-accent-error)]',
      card: 'border-l-[var(--ws-accent-error)] bg-[var(--ws-accent-error-soft)]/60',
    },
  }
</script>

<template>
  <aside
    class="flex min-w-0 items-start gap-3 rounded-xl border border-l-[3px] border-[var(--ws-border)] px-4 py-3.5"
    :class="tones[data.tone].card"
  >
    <UIcon
      :name="tones[data.tone].icon"
      class="mt-0.5 size-4 shrink-0"
      :class="tones[data.tone].color"
      aria-hidden="true"
    />
    <div class="min-w-0 wrap-anywhere text-[var(--ws-ink)]">
      <h3 v-if="data.title" class="mb-0.5 text-[13.5px] font-semibold">
        {{ data.title }} <CitationBadges :citations="data.citations" />
      </h3>
      <p class="text-[13px] leading-relaxed">
        {{ data.body }} <CitationBadges v-if="!data.title" :citations="data.citations" />
      </p>
    </div>
  </aside>
</template>
