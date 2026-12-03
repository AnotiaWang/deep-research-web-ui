<script setup lang="ts">
  import CitationBadges from './CitationBadges.vue'
  import type { GenUIProps } from './context'

  defineProps<{ data: GenUIProps<'Timeline'> }>()
  const dots = {
    completed: 'bg-[var(--ws-accent-verified)]',
    current: 'bg-[var(--ws-accent-run)] ws-dot-pulse',
    upcoming: 'border border-[var(--ws-border-strong)] bg-[var(--ws-genui-card)]',
    milestone: 'bg-[var(--ws-ink)]',
  }
</script>

<template>
  <section
    class="min-w-0 rounded-xl border border-[var(--ws-border)] bg-[var(--ws-genui-card)] p-4"
  >
    <header
      v-if="data.title || data.citations?.length"
      class="flex items-baseline justify-between gap-2"
    >
      <h3 v-if="data.title" class="ws-genui-title wrap-anywhere">{{ data.title }}</h3>
      <CitationBadges :citations="data.citations" />
    </header>
    <ol
      class="relative ml-1.5 space-y-4 border-l border-[var(--ws-border-strong)] pl-5"
      :class="Boolean(data.title || data.citations?.length) && 'mt-3'"
    >
      <li
        v-for="(item, index) in data.items"
        :key="index"
        class="relative"
        :aria-current="item.status === 'current' ? 'step' : undefined"
      >
        <span
          aria-hidden="true"
          class="absolute top-1.5 -left-[25.5px] size-2.5 rounded-full ring-2 ring-[var(--ws-genui-card)]"
          :class="dots[item.status]"
        />
        <div
          class="font-(family-name:--ws-font-mono) text-[11px] font-medium tracking-wide wrap-anywhere text-[var(--ws-ink-muted)] tabular-nums"
          >{{ item.date }}</div
        >
        <div
          class="mt-0.5 flex flex-wrap items-baseline gap-1.5 text-[13.5px] font-semibold wrap-anywhere text-[var(--ws-ink)]"
        >
          <span class="min-w-0">{{ item.title }}</span>
          <CitationBadges :citations="item.citations" />
        </div>
        <p
          v-if="item.detail"
          class="mt-1 text-[13px] leading-relaxed wrap-anywhere text-[var(--ws-ink-secondary)]"
          >{{ item.detail }}</p
        >
      </li>
    </ol>
  </section>
</template>
