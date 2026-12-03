<script setup lang="ts">
  import CitationBadges from './CitationBadges.vue'
  import type { GenUIProps } from './context'

  defineProps<{ data: GenUIProps<'Grid'> }>()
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
      class="ws-genui-flow grid grid-cols-1 *:min-w-0"
      :class="[
        data.columns === 2 ? '@md:grid-cols-2' : '@sm:grid-cols-2 @lg:grid-cols-3',
        data.gap === 'sm' ? 'gap-2.5' : 'gap-3',
      ]"
    >
      <slot />
    </div>
  </section>
</template>
