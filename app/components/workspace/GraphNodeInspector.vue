<script setup lang="ts">
  import type { ResearchGraphNode } from '~~/shared/types/agent-thread'
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import { toClientErrorMessage } from '~~/shared/utils/redact'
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
  const sources = computed(() => {
    const urls = new Map((props.node.discoveredSources ?? []).map((source) => [source.url, source]))
    for (const url of props.node.readUrls ?? []) {
      if (!urls.has(url)) urls.set(url, { url })
    }
    return [...urls.values()].map((source) => ({ ...source, href: toSafeHttpUrl(source.url) }))
  })
  const findings = computed(() =>
    props.node.learningIndices.flatMap((index) => {
      const learning = props.learnings[index - 1]
      return learning ? [{ index, learning }] : []
    }),
  )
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
        <span v-if="node.searchAttempt === 2">{{ $t('searchPlan.rewritten') }}</span>
      </div>
      <p v-if="node.searchLimitations?.length" class="text-[var(--ws-ink-secondary)]">{{
        $t('searchPlan.limited', {
          filters: node.searchLimitations
            .map((item) => $t(`searchPlan.filters.${item}`))
            .join(', '),
        })
      }}</p>
      <p v-if="node.searchAssessment" class="text-[var(--ws-ink-secondary)]">{{
        $t('searchAssessment.counts', {
          results: node.searchAssessment.resultsCount,
          relevant: node.searchAssessment.relevantCount,
          findings: node.searchAssessment.findingsCount,
          verified: node.searchAssessment.verifiedCount,
        })
      }}</p>
      <div v-if="node.researchGoal">
        <h3 class="mb-1 font-medium">{{ $t('webBrowsing.researchGoal') }}</h3>
        <p class="break-words text-[var(--ws-ink-secondary)]">{{ node.researchGoal }}</p>
      </div>
      <p v-else-if="node.kind === 'root'" class="text-[var(--ws-ink-secondary)]">{{
        $t('webBrowsing.startNode.description')
      }}</p>
      <div v-if="sources.length">
        <h3 class="mb-1 font-medium">{{ $t('webBrowsing.visitedUrls') }}</h3>
        <ul class="space-y-1">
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
            <span v-if="source.publishedAt" class="ml-1.5 text-[var(--ws-ink-muted)]">{{
              $t('searchPlan.published', { date: source.publishedAt })
            }}</span>
          </li>
        </ul>
      </div>
      <ReasoningAccordion
        v-for="pass in node.reasoningPasses"
        :key="`${node.id}-${pass.id}`"
        :model-value="pass.content"
        :label="$t(`extractionReasoningPasses.${pass.kind}`)"
        :loading="node.status === 'extracting' && pass.id === node.reasoningPasses?.at(-1)?.id"
      />
      <div v-if="findings.length">
        <h3 class="font-medium">{{ $t('webBrowsing.learnings') }}</h3>
        <ul class="divide-y divide-[var(--ws-border)]">
          <li v-for="{ index, learning } in findings" :key="index" class="flex items-start gap-2">
            <button
              type="button"
              class="mt-2 rounded bg-[var(--ws-surface-subtle)] px-1 font-mono tabular-nums hover:underline"
              :aria-label="$t('researchEvidence.finding')"
              @click="emit('inspect-citation', index)"
              >[{{ index }}]</button
            >
            <AssistantMarkdown :markdown="learning.learning" :learnings="[]" />
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>
