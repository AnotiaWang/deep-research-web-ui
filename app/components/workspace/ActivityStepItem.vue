<script lang="ts">
  import type { InjectionKey, Ref } from 'vue'

  export const activityClockKey: InjectionKey<{
    clockMs: Readonly<Ref<number>>
    isRunning: Readonly<Ref<boolean>>
  }> = Symbol('activity clock')
</script>

<script setup lang="ts">
  import { normalizeQueryKey, searchPlanKey } from '~~/lib/core/research-blackboard'
  import type {
    AssistantMessagePart,
    ResearchGraphNode,
    ReportVersion,
  } from '~~/shared/types/agent-thread'
  import { toClientErrorMessage } from '~~/shared/utils/redact'
  import type { SearchPlan } from '~~/shared/utils/search-plan'
  import { toSafeHttpUrl } from '~/utils/markdown'

  const props = defineProps<{
    part: Extract<AssistantMessagePart, { type: 'tool_call' }>
    highlighted?: boolean
    nodes?: ReadonlyArray<ResearchGraphNode>
    report?: ReportVersion
    disabled?: boolean
  }>()
  const emit = defineEmits<{
    'locate-node': [nodeId: string]
    'retry-node': [nodeId: string]
    'open-report': [reportId?: string]
  }>()
  const { t, n } = useI18n()
  const clock = inject(activityClockKey)
  const durationMs = computed(() => {
    const { durationMs, status, startedAtMs } = props.part
    if (durationMs !== undefined) return durationMs
    if (status === 'running' && startedAtMs !== undefined && clock?.isRunning.value)
      return Math.max(0, clock.clockMs.value - startedAtMs)
  })
  const open = ref(false)
  const showAll = ref(false)
  const icons = {
    research_search: 'i-lucide-search',
    read_sources: 'i-lucide-book-open',
    write_report: 'i-lucide-file-pen-line',
    patch_report: 'i-lucide-file-diff',
    update_plan: 'i-lucide-list-checks',
    ask_user: 'i-lucide-message-square',
  }
  const status = computed(() =>
    props.part.outputSummary?.status === 'no_evidence' ? 'no_evidence' : props.part.status,
  )
  const statusColors = {
    pending: 'text-[var(--ws-ink-muted)]',
    running: 'text-[var(--ws-accent-run)] ws-dot-pulse',
    completed: 'text-[var(--ws-accent-verified)]',
    no_evidence: 'text-[var(--ws-accent-pending)]',
    error: 'text-[var(--ws-accent-error)]',
    interrupted: 'text-[var(--ws-ink-muted)]',
  }
  const linkedNodes = computed(() =>
    (props.nodes ?? []).filter(
      (node) =>
        node.toolCallId === props.part.callId || props.part.linkedNodeIds?.includes(node.id),
    ),
  )
  const nodeId = computed(() => props.part.linkedNodeIds?.[0] ?? linkedNodes.value[0]?.id)
  const retryNodeId = computed(
    () =>
      linkedNodes.value.find(({ status }) => status === 'error' || status === 'no_evidence')?.id ??
      nodeId.value,
  )
  const queryRows = computed(() => {
    const rows = new Map<string, { key: string; query: string; plan?: SearchPlan }>()
    const plannedQueries = new Set<string>()
    for (const { searchPlan, searchQueries } of linkedNodes.value) {
      if (!searchPlan) continue
      const query = searchQueries?.[0] ?? searchPlan.query
      const key = searchPlanKey({ ...searchPlan, query })
      rows.set(key, { key, query, plan: searchPlan })
      plannedQueries.add(normalizeQueryKey(query))
    }
    const { tasks, query } = props.part.input
    const inputQueries = Array.isArray(tasks) ? tasks.map((task) => task?.query) : [query]
    for (const input of inputQueries) {
      if (typeof input !== 'string') continue
      const key = normalizeQueryKey(input)
      if (key && !plannedQueries.has(key) && !rows.has(key)) rows.set(key, { key, query: input })
    }
    return [...rows.values()]
  })
  const queries = computed(() => [
    ...new Map(queryRows.value.map(({ query }) => [normalizeQueryKey(query), query])).values(),
  ])
  const sources = computed(() => {
    const results = new Map<
      string,
      { url: string; href: string; domain: string; title?: string; read: boolean }
    >()
    for (const node of linkedNodes.value) {
      for (const { url, title, sourceType } of node.discoveredSources ?? []) {
        const href = toSafeHttpUrl(url)
        if (!href) continue
        const previous = results.get(href)
        results.set(href, {
          url,
          href,
          domain: previous?.domain ?? new URL(href).hostname,
          title: title ?? previous?.title,
          read: previous?.read || sourceType === 'page',
        })
      }
    }
    const urls = props.part.input.urls
    if (Array.isArray(urls)) {
      for (const url of urls) {
        if (typeof url !== 'string') continue
        const href = toSafeHttpUrl(url)
        if (href && !results.has(href))
          results.set(href, { url, href, domain: new URL(href).hostname, read: false })
      }
    }
    return [...results.values()]
  })
  const progressDetail = computed(() => {
    const detail = props.part.progress?.detail?.trim()
    if (!detail) return
    const normalizedQuery = normalizeQueryKey(detail)
    if (queries.value.some((query) => normalizeQueryKey(query) === normalizedQuery)) return
    const tokens = detail.split(/,\s*/).filter(Boolean)
    if (
      tokens.length &&
      tokens.every((token) =>
        sources.value.some(({ url, href }) => url === token || href === toSafeHttpUrl(token)),
      )
    )
      return
    return detail
  })
  const assessments = computed(() =>
    linkedNodes.value.flatMap(({ searchAssessment }) =>
      searchAssessment ? [searchAssessment] : [],
    ),
  )
  const failedNode = computed(
    () =>
      linkedNodes.value.find(
        ({ status, searchFailureReason }) =>
          status === 'error' && searchFailureReason === 'timeout',
      ) ?? linkedNodes.value.find(({ status }) => status === 'error'),
  )
  const failure = computed(() => {
    const failed = failedNode.value
    return failed?.searchFailureReason
      ? t(`webBrowsing.searchFailures.${failed.searchFailureReason}.description`)
      : toClientErrorMessage(
          failed?.error || props.part.outputSummary?.message || t('webBrowsing.nodeFailed'),
        )
  })
  const statusLabel = computed(() => {
    if (status.value === 'interrupted') return
    const reason = failedNode.value?.searchFailureReason
    if (reason) return t(`webBrowsing.searchFailures.${reason}.title`)
    if (failedNode.value || status.value === 'error') return t('workspace.activity.badges.error')
    if (status.value === 'no_evidence') return t('workspace.activity.badges.no_evidence')
  })
  const verified = computed(() => props.part.outputSummary?.verifiedLearningCount)
  const isReport = computed(
    () => props.part.toolName === 'write_report' || props.part.toolName === 'patch_report',
  )
  const version = computed(() => props.report?.version ?? props.part.outputSummary?.reportVersion)
  const label = computed(() => {
    const running =
      status.value === 'pending' ||
      (status.value === 'running' && props.part.durationMs === undefined)
    switch (props.part.toolName) {
      case 'research_search':
        return t(running ? 'workspace.activity.searching' : 'workspace.activity.searched', {
          query: queries.value.join(' · ') || '…',
        })
      case 'read_sources': {
        const count =
          props.part.outputSummary?.readPageCount ??
          props.part.progress?.totalCount ??
          sources.value.length
        return t(
          running ? 'workspace.activity.readingSources' : 'workspace.activity.readSources',
          count,
        )
      }
      case 'write_report':
        return version.value
          ? t('workspace.activity.wroteReport', { version: version.value })
          : t('workspace.activity.writingReport')
      case 'patch_report':
        return version.value
          ? t('workspace.activity.patchedReport', { version: version.value })
          : t('workspace.activity.patchingReport')
      case 'update_plan':
        return t('workspace.activity.planTitle')
      case 'ask_user':
        return t('workspace.clarification.title')
    }
  })
</script>

<template>
  <div
    class="relative rounded-md transition-colors"
    :class="highlighted && 'bg-[var(--ws-surface-subtle)]'"
  >
    <button
      type="button"
      class="group flex min-h-[26px] w-full items-center gap-2 text-left text-[13px] leading-snug"
      :aria-expanded="open"
      @click="open = !open"
    >
      <UIcon
        :name="icons[part.toolName]"
        class="absolute -left-5 top-1.5 size-3.5 bg-[var(--ws-canvas)]"
        :class="statusColors[status]"
      />
      <span
        class="min-w-0 flex-1 truncate text-[var(--ws-ink-secondary)] group-hover:text-[var(--ws-ink)]"
        :title="label"
        >{{ label }}</span
      >
      <span
        class="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums text-[var(--ws-ink-muted)]"
      >
        <span
          v-if="statusLabel"
          class="max-w-[9rem] truncate font-sans"
          :class="statusColors[failedNode ? 'error' : status]"
          :title="statusLabel"
          >{{ statusLabel }}</span
        >
        <span
          v-if="verified !== undefined && (!statusLabel || verified > 0)"
          :class="verified > 0 && 'text-[var(--ws-accent-verified)]'"
          >{{ $t('workspace.activity.evidenceCount', { count: verified }) }}</span
        >
        <span v-if="durationMs !== undefined">{{
          n(durationMs / 1000, { style: 'unit', unit: 'second', maximumFractionDigits: 1 })
        }}</span>
        <UIcon
          name="i-lucide-chevron-right"
          class="size-3.5 transition-transform duration-150"
          :class="open && 'rotate-90'"
        />
      </span>
    </button>
    <div
      v-if="open"
      class="mt-1.5 mb-2 space-y-2 rounded-lg border border-[var(--ws-border)] bg-[var(--ws-surface-subtle)]/75 px-3 py-2.5 text-xs"
    >
      <div
        v-for="{ key, query, plan } in queryRows"
        :key="key"
        class="flex flex-wrap items-center gap-x-1.5 gap-y-1"
      >
        <span class="min-w-0 break-words font-medium">{{ query }}</span>
        <UBadge v-if="plan?.intent === 'news'" color="neutral" variant="soft" size="sm">{{
          $t('searchPlan.intent.news')
        }}</UBadge>
        <UBadge v-if="plan?.timeRange" color="neutral" variant="soft" size="sm">{{
          $t(`searchPlan.time.${plan.timeRange}`)
        }}</UBadge>
        <UBadge v-if="plan?.startDate || plan?.endDate" color="neutral" variant="soft" size="sm">{{
          $t('searchPlan.dateRange', { start: plan.startDate || '…', end: plan.endDate || '…' })
        }}</UBadge>
        <UBadge
          v-for="domain in plan?.includeDomains"
          :key="domain"
          color="neutral"
          variant="soft"
          size="sm"
          >{{ domain }}</UBadge
        >
      </div>
      <ul v-if="sources.length" class="space-y-1">
        <li
          v-for="source in showAll ? sources : sources.slice(0, 5)"
          :key="source.url"
          class="flex min-w-0 items-center gap-1.5"
        >
          <a
            :href="source.href"
            target="_blank"
            rel="noopener noreferrer"
            class="min-w-0 truncate hover:underline"
            :title="source.title || source.url"
            >{{ source.title || source.url }}</a
          >
          <span class="shrink-0 text-[var(--ws-ink-muted)]">{{ source.domain }}</span>
          <span v-if="source.read" class="shrink-0 text-[var(--ws-accent-verified)]">{{
            $t('workspace.activity.read')
          }}</span>
        </li>
      </ul>
      <button
        v-if="sources.length > 5 && !showAll"
        type="button"
        class="hover:underline"
        @click="showAll = true"
        >{{ $t('workspace.activity.moreSources', sources.length - 5) }}</button
      >
      <p
        v-for="(assessment, index) in assessments"
        :key="index"
        class="text-[var(--ws-ink-secondary)]"
      >
        {{
          $t('searchAssessment.counts', {
            results: assessment.resultsCount,
            relevant: assessment.relevantCount,
            findings: assessment.findingsCount,
            verified: assessment.verifiedCount,
          })
        }}
      </p>
      <p
        v-if="status !== 'interrupted' && (status === 'error' || failedNode)"
        class="break-words text-[var(--ws-accent-error)]"
        >{{ failure }}</p
      >
      <p v-else-if="status === 'interrupted'" class="text-[var(--ws-ink-muted)]">{{
        $t('workspace.activity.interrupted')
      }}</p>
      <p v-else-if="status === 'no_evidence'" class="text-[var(--ws-accent-pending)]">{{
        $t('workspace.activity.noEvidence')
      }}</p>
      <p v-else-if="progressDetail" class="break-words text-[var(--ws-ink-secondary)]">{{
        progressDetail
      }}</p>
      <div
        v-if="nodeId || (isReport && version)"
        class="flex flex-wrap items-center gap-1 border-t border-[var(--ws-border)] pt-1.5"
      >
        <UButton
          v-if="nodeId"
          size="xs"
          variant="ghost"
          color="neutral"
          icon="i-lucide-git-branch"
          @click="emit('locate-node', nodeId)"
          >{{ $t('workspace.activity.locateNode') }}</UButton
        >
        <UButton
          v-if="retryNodeId && (status === 'error' || status === 'no_evidence')"
          size="xs"
          variant="ghost"
          color="neutral"
          icon="i-lucide-rotate-cw"
          :disabled="disabled"
          @click="emit('retry-node', retryNodeId)"
          >{{ $t('webBrowsing.retry') }}</UButton
        >
        <UButton
          v-if="isReport && version"
          size="xs"
          variant="ghost"
          color="neutral"
          icon="i-lucide-file-text"
          @click="emit('open-report', report?.id)"
          >{{ $t('workspace.activity.viewReport') }}</UButton
        >
      </div>
      <p
        v-else-if="
          !queries.length &&
          !sources.length &&
          !progressDetail &&
          status !== 'error' &&
          status !== 'interrupted' &&
          status !== 'no_evidence'
        "
        class="text-[var(--ws-ink-muted)]"
        >{{ $t('workspace.activity.noDetails') }}</p
      >
    </div>
  </div>
</template>
