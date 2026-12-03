<script setup lang="ts">
  import { computed } from 'vue'
  import { toSafeHttpUrl } from '~/utils/markdown'
  import CitationBadges from './CitationBadges.vue'
  import type { GenUIProps } from './context'

  const props = defineProps<{ data: GenUIProps<'KeyValue'> }>()
  const items = computed(() =>
    props.data.items.map((item) => ({ ...item, href: item.url && toSafeHttpUrl(item.url) })),
  )
</script>

<template>
  <section
    class="@container min-w-0 overflow-hidden rounded-xl border border-[var(--ws-border)] bg-[var(--ws-genui-card)]"
  >
    <header
      v-if="data.title || data.citations?.length"
      class="flex items-baseline justify-between gap-2 border-b border-[var(--ws-border)] px-4 py-2.5"
    >
      <h3 v-if="data.title" class="ws-genui-title text-[14.5px] wrap-anywhere">{{ data.title }}</h3>
      <CitationBadges :citations="data.citations" />
    </header>
    <dl
      :class="
        data.layout === 'list'
          ? 'divide-y divide-[var(--ws-border)]'
          : 'grid grid-cols-1 @md:grid-cols-2'
      "
    >
      <div
        v-for="(item, index) in items"
        :key="index"
        class="min-w-0 px-4 py-2.5 wrap-anywhere"
        :class="
          data.layout === 'list'
            ? 'flex flex-col gap-0.5 @sm:flex-row @sm:items-baseline @sm:justify-between @sm:gap-4'
            : 'border-b border-[var(--ws-border)] last:border-b-0 @md:odd:nth-last-2:border-b-0'
        "
      >
        <dt
          class="text-xs text-[var(--ws-ink-secondary)]"
          :class="data.layout === 'list' && '@sm:max-w-[45%] @sm:shrink-0'"
          >{{ item.label }}</dt
        >
        <dd
          class="min-w-0 text-[13px] font-medium text-[var(--ws-ink)]"
          :class="[
            data.layout === 'list' && '@sm:text-right',
            item.mono && 'font-(family-name:--ws-font-mono) tabular-nums',
          ]"
        >
          <a
            v-if="item.href"
            :href="item.href"
            target="_blank"
            rel="noopener noreferrer"
            :title="$t('workspace.genui.openSourceLink')"
            class="text-[var(--ws-accent-run)] hover:underline"
            >{{ item.value }}</a
          >
          <template v-else>{{ item.value }}</template>
          <CitationBadges :citations="item.citations" class="ml-1" />
        </dd>
      </div>
    </dl>
  </section>
</template>
