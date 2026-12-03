<script setup lang="ts">
  import { toSafeHttpUrl } from '~/utils/markdown'

  export interface AuditedSourceItem {
    url: string
    title?: string
    domain: string
    publishedAt?: string
    readStatus: 'full_page' | 'excerpt_only' | 'unread'
    verifiedCount: number
    firstLearningIndex?: number
    sourceNodeIds: string[]
  }

  export type SourceReadState = 'requesting' | 'queued' | 'reading'
  export type ReportCitationTarget = { learningIndex: number } | { url: string }

  const props = defineProps<{
    sources: ReadonlyArray<AuditedSourceItem>
    readStates: ReadonlyMap<string, SourceReadState>
    reportCitations: ReadonlyMap<string, { count: number }>
    selectedUrl?: string
  }>()
  const emit = defineEmits<{
    'read-source': [payload: { url: string; title?: string }]
    'inspect-citation': [learningIndex: number]
    'locate-report-citation': [target: ReportCitationTarget]
    'ask-about-source': [payload: { url: string; title?: string }]
  }>()

  const { d } = useI18n()
  const filter = ref<'all' | 'verified' | AuditedSourceItem['readStatus']>('all')
  const query = ref('')
  const searchEnabled = computed(() => props.sources.length > 3)
  const selectedRow = shallowRef<HTMLElement | null>(null)
  const unreadCount = computed(
    () => props.sources.filter(({ readStatus }) => readStatus === 'unread').length,
  )
  const filters = computed(() =>
    (
      [
        { id: 'all', label: 'filterAll', count: props.sources.length },
        {
          id: 'verified',
          label: 'filterVerified',
          count: props.sources.filter(({ verifiedCount }) => verifiedCount > 0).length,
        },
        {
          id: 'full_page',
          label: 'filterFullPage',
          count: props.sources.filter(({ readStatus }) => readStatus === 'full_page').length,
        },
        {
          id: 'excerpt_only',
          label: 'filterExcerpt',
          count: props.sources.filter(({ readStatus }) => readStatus === 'excerpt_only').length,
        },
        { id: 'unread', label: 'filterUnread', count: unreadCount.value },
      ] as const
    ).filter(({ id, count }) => id !== 'unread' || count > 0),
  )
  watch(unreadCount, (count) => {
    if (!count && filter.value === 'unread') filter.value = 'all'
  })
  const statusOrder = { full_page: 0, excerpt_only: 1, unread: 2 }
  const statusLabels = {
    full_page: 'statusFullPage',
    excerpt_only: 'statusExcerpt',
    unread: 'statusUnread',
  }
  const statusClasses = {
    full_page:
      'bg-[var(--ws-accent-verified-soft)] text-[var(--ws-accent-verified)] border-transparent',
    excerpt_only: 'bg-[var(--ws-surface-subtle)] text-[var(--ws-ink-secondary)] border-transparent',
    unread: 'border-[var(--ws-border)] text-[var(--ws-ink-muted)]',
  }
  const visibleSources = computed(() => {
    const term = searchEnabled.value ? query.value.trim().toLocaleLowerCase() : ''
    return props.sources
      .filter((source) => {
        const matchesFilter =
          filter.value === 'all' ||
          filter.value === source.readStatus ||
          (filter.value === 'verified' && source.verifiedCount > 0)
        return (
          matchesFilter &&
          (!term ||
            `${source.domain} ${source.title || ''} ${source.url}`
              .toLocaleLowerCase()
              .includes(term))
        )
      })
      .sort(
        (a, b) =>
          b.verifiedCount - a.verifiedCount ||
          statusOrder[a.readStatus] - statusOrder[b.readStatus],
      )
      .map((source) => ({
        ...source,
        href: toSafeHttpUrl(source.url),
        readState: props.readStates.get(source.url),
        reportCitationCount: props.reportCitations.get(source.url)?.count ?? 0,
      }))
  })
  const readLabels = {
    requesting: 'workspace.sources.readFullPage',
    queued: 'workspace.sources.readQueued',
    reading: 'workspace.sources.readInProgress',
  } as const
  watch(
    () => props.selectedUrl,
    async (url) => {
      if (!url) return
      filter.value = 'all'
      query.value = ''
      await nextTick()
      selectedRow.value?.scrollIntoView({ block: 'nearest' })
    },
    { immediate: true },
  )

  function formatDate(value: string) {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? value : d(date, { dateStyle: 'medium', timeZone: 'UTC' })
  }
</script>

<template>
  <section class="flex h-full min-h-0 flex-col">
    <div
      v-if="sources.length"
      class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--ws-border)] px-5 py-2.5"
    >
      <div class="flex flex-wrap gap-1.5">
        <button
          v-for="item in filters"
          :key="item.id"
          type="button"
          :aria-pressed="filter === item.id"
          class="rounded-full border px-2.5 py-1 text-xs tabular-nums hover:text-[var(--ws-ink)]"
          :class="
            filter === item.id
              ? 'border-[var(--ws-border-strong)] bg-[var(--ws-surface-subtle)] text-[var(--ws-ink)]'
              : 'border-transparent text-[var(--ws-ink-secondary)]'
          "
          @click="filter = item.id"
        >
          {{ $t(`workspace.sources.${item.label}`) }} ({{ item.count }})
        </button>
      </div>
      <UInput
        v-if="searchEnabled"
        v-model="query"
        size="xs"
        icon="i-lucide-search"
        class="w-full sm:w-48"
        :aria-label="$t('workspace.sources.searchPlaceholder')"
        :placeholder="$t('workspace.sources.searchPlaceholder')"
      />
    </div>
    <ul
      v-if="visibleSources.length"
      class="min-h-0 flex-1 divide-y divide-[var(--ws-border)] overflow-y-auto px-5"
    >
      <li
        v-for="source in visibleSources"
        :key="source.url"
        :ref="
          (element) => {
            if (source.url === selectedUrl) selectedRow = element as HTMLElement | null
          }
        "
        class="flex items-start justify-between gap-2 py-3.5 sm:gap-4"
        :class="source.url === selectedUrl && 'bg-[var(--ws-surface-subtle)]/60'"
      >
        <div class="min-w-0 space-y-1.5">
          <a
            v-if="source.href"
            :href="source.href"
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex max-w-full items-center gap-1.5 text-[13px] font-medium wrap-anywhere text-[var(--ws-ink)] hover:underline"
          >
            {{ source.title || source.domain || source.url }}
            <UIcon
              name="i-lucide-external-link"
              class="size-3.5 shrink-0 text-[var(--ws-ink-muted)]"
            />
          </a>
          <p v-else class="text-[13px] font-medium wrap-anywhere">{{
            source.title || source.domain || source.url
          }}</p>
          <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--ws-ink-muted)]">
            <span>{{ source.domain }}</span>
            <time v-if="source.publishedAt" :datetime="source.publishedAt">{{
              formatDate(source.publishedAt)
            }}</time>
            <span class="rounded border px-1.5 py-0.5" :class="statusClasses[source.readStatus]">{{
              $t(`workspace.sources.${statusLabels[source.readStatus]}`)
            }}</span>
            <button
              v-if="source.verifiedCount && source.firstLearningIndex !== undefined"
              type="button"
              class="font-medium text-[var(--ws-accent-verified)] hover:underline"
              @click="emit('inspect-citation', source.firstLearningIndex)"
              >{{ $t('workspace.sources.verifiedCount', { count: source.verifiedCount }) }}</button
            >
            <button
              v-if="source.reportCitationCount"
              type="button"
              class="font-medium text-[var(--ws-ink-secondary)] hover:underline"
              @click="emit('locate-report-citation', { url: source.url })"
              >{{
                $t('workspace.evidence.reportCitationCount', { count: source.reportCitationCount })
              }}</button
            >
          </div>
        </div>
        <UButton
          v-if="source.readStatus !== 'full_page'"
          class="shrink-0"
          size="xs"
          color="neutral"
          variant="outline"
          icon="i-lucide-book-open-text"
          :disabled="!source.href || Boolean(source.readState)"
          :loading="source.readState === 'requesting'"
          @click="emit('read-source', { url: source.url, title: source.title })"
          >{{ $t(readLabels[source.readState ?? 'requesting']) }}</UButton
        >
        <UButton
          v-else
          class="shrink-0"
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-message-square-plus"
          @click="emit('ask-about-source', { url: source.url, title: source.title })"
          >{{ $t('workspace.sources.ask') }}</UButton
        >
      </li>
    </ul>
    <div
      v-else
      class="flex flex-1 flex-col items-center justify-center gap-3 px-5 text-center text-xs text-[var(--ws-ink-muted)]"
    >
      <UIcon name="i-lucide-globe" class="size-4" />
      <p>{{ $t(sources.length ? 'workspace.sources.noMatches' : 'workspace.sources.empty') }}</p>
    </div>
  </section>
</template>
