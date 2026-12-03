<script setup lang="ts">
  import type { GraphSourceRef, ResearchGraphNode } from '~~/shared/types/agent-thread'
  import type {
    ExtractionReasoningPass,
    ResearchLearning,
    ResearchReadTarget,
  } from '~~/shared/types/research-session'
  import { toClientErrorMessage } from '~~/shared/utils/redact'
  import { normalizeReadableUrl } from '~~/shared/utils/source-url'
  import { toSafeHttpUrl } from '~/utils/markdown'
  import AssistantMarkdown from './AssistantMarkdown.vue'

  const props = defineProps<{
    node: ResearchGraphNode
    learnings: ReadonlyArray<ResearchLearning>
    disabled?: boolean
  }>()
  const emit = defineEmits<{
    close: []
    'retry-node': [nodeId: string]
    'ask-about-node': [node: ResearchGraphNode]
    'inspect-citation': [learningIndex: number]
  }>()
  const { t } = useI18n()
  const sourceKey = (url: string) => normalizeReadableUrl(url) ?? url
  const noInlineCitations: ResearchLearning[] = []
  const readTargets = computed(
    () =>
      new Map(
        [
          ...(props.node.readTargets ?? []),
          ...(props.node.reasoningPasses ?? []).flatMap((pass) => pass.readTargets ?? []),
        ].map((target) => [sourceKey(target.url), target]),
      ),
  )
  const sources = computed(() => {
    const urls = new Map<string, GraphSourceRef>()
    for (const source of props.node.discoveredSources ?? []) urls.set(sourceKey(source.url), source)
    for (const url of props.node.readUrls ?? []) {
      const key = sourceKey(url)
      if (!urls.has(key)) urls.set(key, { url })
    }
    for (const [key, { url }] of readTargets.value) if (!urls.has(key)) urls.set(key, { url })
    return [...urls.entries()].map(([key, source]) => {
      const target = readTargets.value.get(key)
      return {
        ...source,
        title: source.title || target?.title,
        href: toSafeHttpUrl(source.url),
        readStatus: target?.status ?? (source.sourceType === 'page' ? 'ok' : undefined),
        question: props.node.kind === 'read' ? target?.question : undefined,
      }
    })
  })
  const retrievedCount = computed(() => {
    const { kind, retrievedCount, discoveredSources, searchAssessment } = props.node
    if (kind !== 'search') return
    return retrievedCount ?? discoveredSources?.length ?? searchAssessment?.resultsCount
  })
  const readProgress = computed(() => {
    const targets = readTargets.value
    if (targets.size) {
      return {
        read: [...targets.values()].filter(({ status }) => status === 'ok').length,
        total: targets.size,
      }
    }
    const oldTargets = new Set(props.node.readUrls?.map(sourceKey))
    const read = sources.value.filter(
      ({ url, readStatus }) => readStatus === 'ok' && oldTargets.has(sourceKey(url)),
    ).length
    if (read) return { read, total: oldTargets.size }
  })
  const progressSummary = computed(() => {
    const parts: string[] = []
    if (retrievedCount.value !== undefined)
      parts.push(t('workspace.graph.execution.retrieved', { count: retrievedCount.value }))
    if (readProgress.value)
      parts.push(t('workspace.graph.execution.readProgress', readProgress.value))
    const count = props.node.workerVerifiedCount ?? props.node.verifiedCount
    if (parts.length || count > 0) parts.push(t('workspace.graph.execution.verified', { count }))
    return parts.join(' · ')
  })
  const queryRewrites = computed(() => props.node.searchQueries?.slice(1) ?? [])
  const findings = computed(() =>
    props.node.learningIndices.flatMap((index) => {
      const learning = props.learnings[index - 1]
      if (!learning) return []
      const href = toSafeHttpUrl(learning.url)
      return [{ index, learning, domain: href ? new URL(href).hostname : undefined }]
    }),
  )
  function readStatusLabel(status: ResearchReadTarget['status']) {
    if (status === 'ok') return t('workspace.graph.execution.readOk')
    if (status === 'failed') return t('workspace.graph.execution.readFailed')
    return props.node.status === 'reading'
      ? t('researchEvidence.reading')
      : t('workspace.graph.execution.readUnfinished')
  }
  function passSummary(pass: ExtractionReasoningPass) {
    const parts: string[] = []
    if (pass.inputCount !== undefined)
      parts.push(t('workspace.graph.execution.passInput', { count: pass.inputCount }))
    if (pass.findingsCount !== undefined)
      parts.push(t('workspace.graph.execution.passFindings', { count: pass.findingsCount }))
    if (pass.verifiedCount !== undefined)
      parts.push(t('workspace.graph.execution.verified', { count: pass.verifiedCount }))
    if (pass.readTargets?.length)
      parts.push(t('workspace.graph.execution.readDecided', { count: pass.readTargets.length }))
    return parts.join(' · ')
  }
  const failure = computed(() => {
    if (props.node.searchFailureReason)
      return t(`webBrowsing.searchFailures.${props.node.searchFailureReason}.description`)
    return props.node.error ? toClientErrorMessage(props.node.error) : t('webBrowsing.nodeFailed')
  })
</script>

<template>
  <section
    class="flex max-h-[min(52%,calc(100%_-_9rem))] min-h-0 shrink-0 flex-col overflow-hidden rounded-t-2xl border-t border-[var(--ws-border-strong)] bg-[var(--ws-surface)] shadow-[0_-8px_30px_rgba(0,0,0,0.08)] dark:shadow-[0_-8px_30px_rgba(0,0,0,0.45)]"
    :aria-label="$t('webBrowsing.nodeDetails')"
  >
    <div
      class="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--ws-border)] px-5 py-3"
    >
      <div class="min-w-0">
        <div class="text-[11px] text-[var(--ws-ink-muted)]">{{
          $t(`workspace.graph.kinds.${node.kind}`)
        }}</div>
        <h2 class="truncate text-[13px] font-medium" :title="node.label">{{ node.label }}</h2>
      </div>
      <div class="flex shrink-0 items-center gap-1">
        <UButton
          v-if="
            node.status === 'error' ||
            node.status === 'no_evidence' ||
            node.status === 'interrupted'
          "
          color="neutral"
          variant="ghost"
          size="xs"
          square
          icon="i-lucide-rotate-cw"
          :disabled="disabled || node.kind === 'root'"
          :aria-label="$t('webBrowsing.retry')"
          :title="$t('webBrowsing.retry')"
          @click="emit('retry-node', node.id)"
        />
        <UButton
          color="neutral"
          variant="ghost"
          size="xs"
          square
          icon="i-lucide-message-square-plus"
          :aria-label="$t('workspace.graph.askFromNode')"
          :title="$t('workspace.graph.askFromNode')"
          @click="emit('ask-about-node', node)"
        />
        <UButton
          color="neutral"
          variant="ghost"
          size="xs"
          square
          icon="i-lucide-x"
          :aria-label="$t('workspace.graph.closeInspector')"
          :title="$t('workspace.graph.closeInspector')"
          @click="emit('close')"
        />
      </div>
    </div>
    <div class="min-h-0 space-y-3 overflow-y-auto px-5 py-4 text-xs">
      <p
        v-if="progressSummary"
        class="border-b border-[var(--ws-border)] pb-2.5 text-[var(--ws-ink-secondary)] tabular-nums"
        >{{ progressSummary }}</p
      >
      <p v-if="node.status === 'error'" class="break-words text-[var(--ws-accent-error)]">{{
        failure
      }}</p>
      <p v-if="node.status === 'no_evidence'" class="text-[var(--ws-accent-pending)]">{{
        node.searchAssessment
          ? $t(`searchAssessment.reasons.${node.searchAssessment.reason}`)
          : $t('workspace.activity.noEvidence')
      }}</p>
      <div v-if="node.searchPlan" class="flex flex-wrap items-center gap-1.5">
        <UBadge v-if="node.searchPlan.intent" size="sm" color="neutral" variant="soft">{{
          $t(`searchPlan.intent.${node.searchPlan.intent}`)
        }}</UBadge>
        <UBadge v-if="node.searchPlan.timeRange" size="sm" color="neutral" variant="soft">{{
          $t(`searchPlan.time.${node.searchPlan.timeRange}`)
        }}</UBadge>
        <UBadge
          v-for="domain in node.searchPlan.includeDomains"
          :key="domain"
          size="sm"
          color="neutral"
          variant="soft"
          >{{ domain }}</UBadge
        >
        <span v-if="node.searchPlan.startDate || node.searchPlan.endDate"
          >{{ node.searchPlan.startDate || '…' }} — {{ node.searchPlan.endDate || '…' }}</span
        >
        <span v-if="node.searchAttempt === 2 && !queryRewrites.length">{{
          $t('searchPlan.rewritten')
        }}</span>
      </div>
      <p v-if="node.searchLimitations?.length" class="text-[var(--ws-ink-secondary)]">{{
        $t('searchPlan.limited', {
          filters: node.searchLimitations
            .map((item) => $t(`searchPlan.filters.${item}`))
            .join(', '),
        })
      }}</p>
      <p
        v-if="
          node.searchAssessment &&
          !node.reasoningPasses?.some(({ inputCount }) => inputCount !== undefined)
        "
        class="text-[var(--ws-ink-secondary)]"
        >{{
          $t('searchAssessment.counts', {
            results: node.searchAssessment.resultsCount,
            relevant: node.searchAssessment.relevantCount,
            findings: node.searchAssessment.findingsCount,
            verified: node.searchAssessment.verifiedCount,
          })
        }}</p
      >
      <div v-if="node.researchGoal">
        <h3 class="mb-1 font-medium">{{ $t('webBrowsing.researchGoal') }}</h3>
        <p class="break-words text-[var(--ws-ink-secondary)]">{{ node.researchGoal }}</p>
      </div>
      <p v-else-if="node.kind === 'root'" class="text-[var(--ws-ink-secondary)]">{{
        $t('webBrowsing.startNode.description')
      }}</p>
      <div v-if="sources.length || queryRewrites.length">
        <h3 class="mb-1 font-medium">{{ $t('webBrowsing.visitedUrls') }}</h3>
        <p
          v-for="(query, index) in queryRewrites"
          :key="query"
          class="mb-1 break-words text-[var(--ws-ink-secondary)]"
        >
          {{
            $t('workspace.graph.execution.queryRewrite', {
              from: node.searchQueries?.[index],
              to: query,
            })
          }}
        </p>
        <ul v-if="sources.length" class="space-y-1">
          <li
            v-for="source in sources"
            :key="source.url"
            class="break-all text-[var(--ws-ink-secondary)]"
          >
            <a
              v-if="source.href"
              :href="source.href"
              target="_blank"
              rel="noopener noreferrer"
              class="hover:underline"
              >{{ source.title || source.url }}
              <UIcon name="i-lucide-external-link" class="inline size-3.5"
            /></a>
            <span v-else>{{ source.title || source.url }}</span>
            <span
              v-if="source.readStatus"
              class="ml-1.5 inline-block"
              :class="
                source.readStatus === 'ok'
                  ? 'text-[var(--ws-accent-verified)]'
                  : 'text-[var(--ws-ink-muted)]'
              "
              >{{ readStatusLabel(source.readStatus) }}</span
            >
            <span v-if="source.publishedAt" class="ml-1.5 text-[var(--ws-ink-muted)]">{{
              $t('searchPlan.published', { date: source.publishedAt })
            }}</span>
            <p v-if="source.question" class="break-words text-[var(--ws-ink-muted)]">{{
              $t('workspace.graph.execution.readQuestion', { question: source.question })
            }}</p>
          </li>
        </ul>
      </div>
      <ol
        v-if="node.reasoningPasses?.length"
        class="ml-1 space-y-3 border-l border-[var(--ws-border-strong)] pl-3"
      >
        <li
          v-for="pass in node.reasoningPasses"
          :key="`${node.id}-${pass.id}`"
          class="relative before:absolute before:top-1.5 before:-left-[15px] before:size-[5px] before:rounded-full before:bg-[var(--ws-ink-muted)]"
        >
          <h3 class="mb-0.5 font-medium">{{ $t(`extractionReasoningPasses.${pass.kind}`) }}</h3>
          <p
            v-if="pass.inputCount !== undefined"
            class="text-[var(--ws-ink-secondary)] tabular-nums"
            >{{ passSummary(pass) }}</p
          >
          <p
            v-if="pass.assessmentReason && pass.assessmentReason !== 'verified'"
            class="text-[var(--ws-ink-muted)]"
            >{{ $t(`searchAssessment.reasons.${pass.assessmentReason}`) }}</p
          >
          <ul v-if="pass.readTargets?.length" class="mt-1 space-y-1 text-[var(--ws-ink-muted)]">
            <li v-for="target in pass.readTargets" :key="target.url" class="break-words">
              <span class="text-[var(--ws-ink-secondary)]">{{ target.title || target.url }}</span>
              <span
                class="ml-1.5"
                :class="target.status === 'ok' && 'text-[var(--ws-accent-verified)]'"
                >{{ readStatusLabel(target.status) }}</span
              >
              <p v-if="target.question">{{
                $t('workspace.graph.execution.readQuestion', { question: target.question })
              }}</p>
            </li>
          </ul>
          <ReasoningAccordion
            :model-value="pass.content"
            :truncated="pass.truncated"
            :legacy-truncation="pass.truncated === undefined"
            :loading="
              node.status === 'extracting' &&
              pass.id === node.reasoningPasses?.at(-1)?.id &&
              pass.assessmentReason === undefined
            "
          />
        </li>
      </ol>
      <div v-if="findings.length">
        <h3 class="font-medium">{{
          $t(
            findings.every(({ learning }) => learning.evidence)
              ? 'workspace.graph.execution.verifiedFindings'
              : 'webBrowsing.learnings',
          )
        }}</h3>
        <ul class="divide-y divide-[var(--ws-border)]">
          <li
            v-for="{ index, learning, domain } in findings"
            :key="index"
            class="flex items-start gap-2"
          >
            <button
              type="button"
              class="mt-2 rounded bg-[var(--ws-surface-subtle)] px-1 font-mono tabular-nums hover:underline"
              :aria-label="$t('researchEvidence.finding')"
              @click="emit('inspect-citation', index)"
              >[{{ index }}]</button
            >
            <div class="min-w-0">
              <AssistantMarkdown :markdown="learning.learning" :learnings="noInlineCitations" />
              <p v-if="domain || learning.evidence" class="break-words text-[var(--ws-ink-muted)]">
                <span v-if="domain">{{ domain }}</span>
                <span v-if="domain && learning.evidence" aria-hidden="true"> · </span>
                <span v-if="learning.evidence">{{
                  $t(
                    learning.evidence.sourceType === 'page'
                      ? 'workspace.graph.execution.sourcePage'
                      : 'workspace.graph.execution.sourceSnippet',
                  )
                }}</span>
              </p>
            </div>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>
