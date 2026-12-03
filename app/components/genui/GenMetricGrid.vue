<script setup lang="ts">
  import CitationBadges from './CitationBadges.vue'
  import type { GenUIProps } from './context'

  defineProps<{ data: GenUIProps<'MetricGrid'> }>()
  const columns = {
    2: 'grid-cols-1 @sm:grid-cols-2',
    3: 'grid-cols-1 @sm:grid-cols-2 @lg:grid-cols-3',
    4: 'grid-cols-2 @lg:grid-cols-4',
  }
</script>

<template>
  <section class="@container min-w-0">
    <header
      v-if="data.title || data.subtitle || data.citations?.length"
      class="mb-2.5 flex items-baseline justify-between gap-2"
    >
      <div v-if="data.title || data.subtitle" class="min-w-0 wrap-anywhere">
        <h3 v-if="data.title" class="ws-genui-title">{{ data.title }}</h3>
        <p v-if="data.subtitle" class="mt-0.5 text-xs text-[var(--ws-ink-secondary)]">{{
          data.subtitle
        }}</p>
      </div>
      <CitationBadges :citations="data.citations" />
    </header>
    <div class="ws-genui-flow grid gap-2.5 *:min-w-0" :class="columns[data.columns]">
      <slot />
    </div>
  </section>
</template>
