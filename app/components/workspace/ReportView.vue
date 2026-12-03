<script setup lang="ts">
  import {
    degradeSpecsInMarkdown,
    GENUI_LIMITS,
    specToMarkdown,
    splitMixedMarkdownAndSpecs,
  } from '~~/shared/genui/index'
  import type { ReportVersion } from '~~/shared/types/agent-thread'
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import GenUIRenderer from '~/components/genui/GenUIRenderer.vue'
  import {
    appendReportSources,
    escapeHtml,
    getCitationIndex,
    renderSafeMarkdown,
    splitMarkdownBlocks,
  } from '~/utils/markdown'

  const props = defineProps<{
    reports: ReadonlyArray<ReportVersion>
    activeReportId?: string
    learnings: ReadonlyArray<ResearchLearning>
    streaming?: boolean
    streamingMarkdown?: string
    threadTitle: string
  }>()
  const emit = defineEmits<{
    'select-version': [reportId: string]
    'inspect-citation': [learningIndex: number]
    'request-regenerate': []
  }>()

  const { t, d } = useI18n()
  const toast = useToast()
  const activeReport = computed(
    () => props.reports.find(({ id }) => id === props.activeReportId) ?? props.reports.at(-1),
  )
  const showRevisionHighlight = ref(true)
  const copied = ref(false)
  const printing = ref(false)
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  onBeforeUnmount(() => clearTimeout(copyTimer))

  const showingDraft = computed(() => props.streaming && props.streamingMarkdown !== undefined)
  const markdown = computed(() =>
    showingDraft.value ? (props.streamingMarkdown ?? '') : (activeReport.value?.markdown ?? ''),
  )
  const revisedIds = computed(
    () => new Set(showingDraft.value ? [] : activeReport.value?.changedBlockIds),
  )
  const revisionHighlightLabel = computed(() =>
    t('workspace.report.toggleHighlight', revisedIds.value.size),
  )
  const renderedBlocks = computed(() => {
    let specCount = 0
    const blocks = splitMarkdownBlocks(markdown.value)
    return blocks
      .map(({ id, token }, index) => {
        if (token.type === 'code' && token.lang?.trim().toLowerCase() === 'spec') {
          const streaming = Boolean(showingDraft.value && index === blocks.length - 1)
          const [segment] = splitMixedMarkdownAndSpecs(token.raw, { streaming })
          if (segment?.type === 'spec') {
            if (++specCount > GENUI_LIMITS.maxSpecBlocksPerDoc) {
              return segment.spec
                ? { id, html: renderSafeMarkdown(specToMarkdown(segment.spec), props.learnings) }
                : undefined
            }
            if (!segment.spec && !segment.pending) return undefined
            return { id, segment, streaming: streaming && !segment.closed }
          }
        }
        return { id, html: renderSafeMarkdown([token], props.learnings) }
      })
      .filter((block) => block !== undefined)
  })
  const citedIndices = computed(() => {
    const indices = showingDraft.value ? [] : (activeReport.value?.citedIndices ?? [])
    return [...new Set(indices)].filter((index) => index > 0 && props.learnings[index - 1])
  })
  const degradedMarkdown = computed(() => degradeSpecsInMarkdown(markdown.value))
  const exportMarkdown = computed(() =>
    appendReportSources(
      degradedMarkdown.value,
      citedIndices.value.flatMap((citationNumber) => {
        const learning = props.learnings[citationNumber - 1]
        return learning ? [{ url: learning.url, title: learning.title, citationNumber }] : []
      }),
      t('researchReport.sources'),
    ),
  )
  const versionItems = computed(() =>
    [...props.reports].reverse().map((report) => ({
      value: report.id,
      label: `${report.patchSummary ? t('workspace.report.revisedBadge', { version: report.version }) : `v${report.version}`} · ${formatDate(report.createdAt)}`,
      description: report.patchSummary,
    })),
  )
  const exportDisabled = computed(() => props.streaming || !markdown.value || printing.value)

  function formatDate(value: string) {
    const date = new Date(value)
    return Number.isNaN(date.getTime())
      ? value
      : d(date, { dateStyle: 'medium', timeStyle: 'short' })
  }

  function handleReportClick(event: MouseEvent) {
    const index = getCitationIndex(event, props.learnings)
    if (index !== undefined) emit('inspect-citation', index)
  }

  function showExportFailure() {
    toast.add({ title: t('researchReport.exportFailed'), color: 'error' })
  }

  async function copyReport() {
    try {
      await navigator.clipboard.writeText(degradedMarkdown.value)
      copied.value = true
      clearTimeout(copyTimer)
      copyTimer = setTimeout(() => (copied.value = false), 1500)
    } catch {
      showExportFailure()
    }
  }

  function downloadReport() {
    let url: string | undefined
    const anchor = document.createElement('a')
    try {
      const blob = new Blob([exportMarkdown.value], { type: 'text/markdown;charset=utf-8' })
      url = URL.createObjectURL(blob)
      anchor.href = url
      const date = new Date().toISOString().slice(0, 10)
      anchor.download = `deepfolio-report-${date}.md`
      document.body.appendChild(anchor)
      anchor.click()
    } catch {
      showExportFailure()
    } finally {
      anchor.remove()
      if (url) setTimeout(URL.revokeObjectURL, 1000, url)
    }
  }

  async function printReport() {
    printing.value = true
    try {
      const printable = renderSafeMarkdown(exportMarkdown.value)
      const documentTitle =
        props.threadTitle || activeReport.value?.title || t('workspace.tabs.report')
      const { default: printJS } = await import('print-js')
      printJS({
        type: 'raw-html',
        printable,
        // print-js interpolates documentTitle into an iframe's HTML.
        documentTitle: escapeHtml(documentTitle),
        showModal: true,
        style:
          'body{font:15px/1.75 system-ui;color:#18181b;margin:1.5rem}h1,h2{font-family:Georgia,serif}pre{white-space:pre-wrap}table{border-collapse:collapse}td,th{padding:.35rem .6rem;border-bottom:1px solid rgba(24,24,27,.14)}',
        onPrintDialogClose: () => {
          printing.value = false
        },
        onIncompatibleBrowser: () => {
          printing.value = false
          toast.add({
            title: t('researchReport.incompatibleBrowser'),
            description: t('researchReport.incompatibleBrowserDescription'),
            duration: 10000,
          })
        },
        onError: () => {
          printing.value = false
          showExportFailure()
        },
      })
    } catch {
      printing.value = false
      showExportFailure()
    }
  }
</script>

<template>
  <section class="flex h-full min-h-0 flex-col bg-[var(--ws-surface)]">
    <div
      class="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--ws-border)] px-3 sm:px-5"
    >
      <div class="flex min-w-0 items-center gap-1.5">
        <span
          v-if="reports.length === 1 && activeReport"
          class="rounded bg-[var(--ws-surface-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ws-ink-secondary)]"
          >v{{ activeReport.version }}</span
        >
        <USelect
          v-else-if="reports.length > 1"
          :model-value="activeReport?.id"
          :items="versionItems"
          :aria-label="$t('workspace.report.versionLabel')"
          :title="activeReport?.patchSummary"
          :disabled="streaming"
          size="xs"
          class="min-w-0 max-w-48"
          @update:model-value="emit('select-version', $event)"
        >
          <template #default>
            <span v-if="activeReport">v{{ activeReport.version }}</span>
          </template>
        </USelect>
        <UButton
          v-if="revisedIds.size"
          variant="ghost"
          color="neutral"
          size="xs"
          icon="i-lucide-highlighter"
          :ui="{ leadingIcon: 'text-[var(--ws-accent-verified)]' }"
          :aria-pressed="showRevisionHighlight"
          :aria-label="revisionHighlightLabel"
          :title="revisionHighlightLabel"
          @click="showRevisionHighlight = !showRevisionHighlight"
        >
          <span class="hidden xl:inline">{{ revisionHighlightLabel }}</span>
        </UButton>
      </div>
      <div class="flex shrink-0 items-center gap-0.5">
        <UButton
          v-if="activeReport && !streaming"
          variant="ghost"
          color="neutral"
          size="xs"
          square
          icon="i-lucide-refresh-cw"
          :aria-label="$t('researchReport.regenerate')"
          :title="$t('researchReport.regenerate')"
          @click="emit('request-regenerate')"
        />
        <UButton
          v-if="citedIndices[0] !== undefined"
          variant="ghost"
          color="neutral"
          size="xs"
          icon="i-lucide-quote"
          :aria-label="$t('workspace.report.evidenceButton', { count: citedIndices.length })"
          :title="$t('workspace.report.evidenceButton', { count: citedIndices.length })"
          @click="emit('inspect-citation', citedIndices[0])"
        >
          <span class="hidden xl:inline">{{
            $t('workspace.report.evidenceButton', { count: citedIndices.length })
          }}</span>
          <span aria-hidden="true" class="tabular-nums xl:hidden">{{ citedIndices.length }}</span>
        </UButton>
        <UButton
          variant="ghost"
          color="neutral"
          size="xs"
          square
          :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'"
          :aria-label="$t(copied ? 'workspace.report.copied' : 'workspace.report.copy')"
          :title="$t(copied ? 'workspace.report.copied' : 'workspace.report.copy')"
          :disabled="exportDisabled"
          @click="copyReport"
        />
        <UButton
          variant="ghost"
          color="neutral"
          size="xs"
          square
          icon="i-lucide-download"
          label="MD"
          :aria-label="$t('researchReport.exportMarkdown')"
          :title="$t('researchReport.exportMarkdown')"
          :disabled="exportDisabled"
          @click="downloadReport"
        />
        <UButton
          variant="ghost"
          color="neutral"
          size="xs"
          square
          icon="i-lucide-printer"
          label="PDF"
          :aria-label="$t('researchReport.exportPdf')"
          :title="$t('researchReport.exportPdf')"
          :disabled="exportDisabled"
          :loading="printing"
          @click="printReport"
        />
      </div>
    </div>

    <div
      v-if="markdown || streaming"
      class="ws-scroll-stable min-h-0 flex-1 overflow-auto px-6 py-8 sm:px-10"
    >
      <ClientOnly>
        <article
          class="ws-prose-report prose prose-sm mx-auto max-w-[68ch] break-words dark:prose-invert"
          @click="handleReportClick"
        >
          <div
            v-for="block in renderedBlocks"
            :key="block.id"
            class="ws-report-block"
            :class="showRevisionHighlight && revisedIds.has(block.id) && 'ws-report-block--revised'"
          >
            <GenUIRenderer
              v-if="block.segment"
              :spec="block.segment.spec"
              :learnings="learnings"
              surface="report"
              :streaming="block.streaming"
              :pending="block.segment.pending"
              @inspect-citation="emit('inspect-citation', $event)"
            />
            <div v-else v-html="block.html" />
          </div>
          <span
            v-if="streaming"
            aria-hidden="true"
            class="ws-dot-pulse ml-0.5 inline-block h-4 w-1.5 align-middle bg-[var(--ws-ink)]"
          />
        </article>
      </ClientOnly>
    </div>
    <div
      v-else
      class="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs text-[var(--ws-ink-muted)]"
    >
      <UIcon name="i-lucide-file-text" class="size-4" />
      <p>{{ $t('workspace.report.empty') }}</p>
    </div>
  </section>
</template>
