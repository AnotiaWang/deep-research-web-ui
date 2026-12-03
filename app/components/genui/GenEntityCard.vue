<script setup lang="ts">
  import { computed } from 'vue'
  import { toSafeHttpUrl } from '~/utils/markdown'
  import CitationBadges from './CitationBadges.vue'
  import type { GenUIProps } from './context'

  const props = defineProps<{ data: GenUIProps<'EntityCard'> }>()
  const sourceLink = computed(() => {
    const href = props.data.url && toSafeHttpUrl(props.data.url)
    return href ? { href, label: props.data.urlLabel ?? new URL(href).host } : undefined
  })
</script>

<template>
  <article
    class="@container min-w-0 rounded-xl border border-[var(--ws-border)] bg-[var(--ws-genui-card)] p-4"
  >
    <header class="flex items-start justify-between gap-2">
      <h3 class="ws-genui-title min-w-0 text-base wrap-anywhere">
        {{ data.name }} <CitationBadges :citations="data.citations" />
      </h3>
      <span
        v-if="data.category"
        class="max-w-[45%] shrink-0 rounded-full border border-[var(--ws-border-strong)] bg-[var(--ws-surface-subtle)] px-2 py-0.5 text-[11px] font-medium wrap-anywhere text-[var(--ws-ink-secondary)]"
        >{{ data.category }}</span
      >
    </header>
    <p class="mt-2 text-[13.5px] leading-relaxed wrap-anywhere text-[var(--ws-ink-secondary)]">{{
      data.summary
    }}</p>
    <dl
      v-if="data.attributes.length"
      class="mt-3 grid grid-cols-1 gap-x-4 gap-y-2 border-t border-[var(--ws-border)] pt-3 @sm:grid-cols-2"
    >
      <div v-for="(item, index) in data.attributes" :key="index" class="min-w-0 wrap-anywhere">
        <dt class="text-[11px] font-medium text-[var(--ws-ink-muted)]">{{ item.label }}</dt>
        <dd class="mt-0.5 text-[13px] font-medium text-[var(--ws-ink)]">
          {{ item.value }} <CitationBadges :citations="item.citations" />
        </dd>
      </div>
    </dl>
    <footer
      v-if="data.tags.length || sourceLink"
      class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--ws-border)] pt-2.5"
    >
      <ul v-if="data.tags.length" class="flex min-w-0 flex-wrap gap-1.5">
        <li
          v-for="(tag, index) in data.tags"
          :key="index"
          class="min-w-0 rounded bg-[var(--ws-surface-subtle)] px-2 py-0.5 text-[11px] wrap-anywhere text-[var(--ws-ink-secondary)]"
          >{{ tag }}</li
        >
      </ul>
      <a
        v-if="sourceLink"
        :href="sourceLink.href"
        target="_blank"
        rel="noopener noreferrer"
        :title="$t('workspace.genui.openSourceLink')"
        class="ml-auto inline-flex min-w-0 items-center gap-1 text-xs font-medium text-[var(--ws-accent-run)] hover:underline"
      >
        <span class="wrap-anywhere">{{ sourceLink.label }}</span>
        <UIcon name="i-lucide-external-link" class="size-3 shrink-0" aria-hidden="true" />
      </a>
    </footer>
  </article>
</template>
