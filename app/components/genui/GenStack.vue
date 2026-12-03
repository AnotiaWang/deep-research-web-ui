<script setup lang="ts">
  import CitationBadges from './CitationBadges.vue'
  import type { GenUIProps } from './context'

  defineProps<{ data: GenUIProps<'Stack'> }>()
  const gaps = { sm: 'gap-2', md: 'gap-3', lg: 'gap-4' }
</script>

<template>
  <section class="@container min-w-0">
    <header
      v-if="data.title || data.citations?.length"
      class="mb-2.5 flex items-baseline justify-between gap-2"
    >
      <h3 v-if="data.title" class="ws-genui-title wrap-anywhere">{{ data.title }}</h3>
      <CitationBadges :citations="data.citations" />
    </header>
    <div
      class="ws-genui-flow flex flex-col *:min-w-0"
      :class="[
        gaps[data.gap],
        data.direction === 'horizontal' && '@md:flex-row @md:items-stretch @md:*:flex-1',
      ]"
    >
      <slot />
    </div>
  </section>
</template>
