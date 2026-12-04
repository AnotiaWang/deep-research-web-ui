<script setup lang="ts">
  import { useEventListener, useResizeObserver } from '@vueuse/core'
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
    getCitationIndex,
    learningsSignature,
    renderSafeMarkdown,
    splitStreamingMarkdownBlocks,
  } from '~/utils/markdown'
  import ReportDiffView from './ReportDiffView.vue'
  import ReportOutline from './ReportOutline.vue'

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
    'citation-body-ready': [root: HTMLElement | null]
    'request-regenerate': []
  }>()

  const { t, d } = useI18n()
  const toast = useToast()
  const activeReport = computed(
    () => props.reports.find(({ id }) => id === props.activeReportId) ?? props.reports.at(-1),
  )
  const previousReport = computed(() => {
    const version = activeReport.value?.version ?? 1
    return props.reports.reduce<ReportVersion | undefined>(
      (previous, report) =>
        report.version < version && report.version > (previous?.version ?? 0) ? report : previous,
      undefined,
    )
  })
  const mode = ref<'read' | 'diff'>('read')
  const comparing = computed(
    () => mode.value === 'diff' && !props.streaming && !!previousReport.value,
  )
  const showSummary = computed(() => !props.streaming && (activeReport.value?.version ?? 1) > 1)
  const scroller = useTemplateRef<HTMLElement>('scroller')
  const article = useTemplateRef<HTMLElement>('article')
  const following = ref(false)
  const outlineId = useId()
  const headings = shallowRef<{ id: string; level: number; label: string; element: HTMLElement }[]>(
    [],
  )
  const showRevisionHighlight = ref(true)
  const copied = ref(false)
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  let citationTimer: ReturnType<typeof setTimeout> | undefined
  let followRafId: number | undefined
  let lastHeadingRoot: HTMLElement | null | undefined
  let lastHeadingSignature = ''
  let highlightedCitation: HTMLElement | undefined

  onBeforeUnmount(() => {
    clearTimeout(copyTimer)
    if (followRafId !== undefined && typeof window !== 'undefined') {
      window.cancelAnimationFrame(followRafId)
      followRafId = undefined
    }
    clearCitationHighlight()
    emit('citation-body-ready', null)
  })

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

  type BlockInput = {
    reportId?: string
    draft: boolean
    parsed: ReturnType<typeof splitStreamingMarkdownBlocks>
  }
  type RenderedBlock = {
    html?: string
    heading?: boolean
    segment?: Extract<ReturnType<typeof splitMixedMarkdownAndSpecs>[number], { type: 'spec' }>
    streaming?: boolean
  }
  type SpecMode = 'spec' | 'overflow'
  type CachedBlock = { block?: RenderedBlock; countsAsSpec?: boolean }
  type ReportRender = {
    input: BlockInput
    signature: string
    cache: Map<string, CachedBlock>
    blocks: (RenderedBlock & { id: number })[]
  }
  const reportBlocks = computed<BlockInput>((previous) => {
    const reportId = activeReport.value?.id
    const draft = Boolean(showingDraft.value)
    const source = markdown.value
    if (previous?.reportId === reportId && previous?.draft === draft) {
      if (source === previous.parsed.source) return previous
      if (draft)
        return { reportId, draft, parsed: splitStreamingMarkdownBlocks(source, previous.parsed) }
    }
    return { reportId, draft, parsed: splitStreamingMarkdownBlocks(source) }
  })
  const signature = computed(() => learningsSignature(props.learnings))
  const reportRender = computed<ReportRender>((previous) => {
    const input = reportBlocks.value
    const currentSignature = signature.value
    if (previous?.input === input && previous.signature === currentSignature) return previous

    const { blocks, definitions } = input.parsed
    const reusable =
      previous?.signature === currentSignature &&
      previous.input.reportId === input.reportId &&
      previous.input.draft === input.draft &&
      previous.input.parsed.definitions === definitions
        ? previous.cache
        : undefined
    const cache = new Map<string, CachedBlock>()
    const rendered: ReportRender['blocks'] = []
    let specCount = 0
    for (const { id, token } of blocks) {
      const tail = input.draft && id === blocks.length - 1
      const specMode =
        token.type === 'code' && token.lang?.trim().toLowerCase() === 'spec'
          ? specCount < GENUI_LIMITS.maxSpecBlocksPerDoc
            ? 'spec'
            : 'overflow'
          : undefined
      const key = `${specMode ?? token.type}:${token.raw}`
      const cached = !tail ? (cache.get(key) ?? reusable?.get(key)) : undefined
      const result = cached ?? renderBlock(token, tail, specMode)
      if (!tail) cache.set(key, result)
      if (result.countsAsSpec) specCount++
      if (result.block) rendered.push({ id, ...result.block })
    }
    return { input, signature: currentSignature, cache, blocks: rendered }
  })
  const renderedBlocks = computed(() => reportRender.value.blocks)

  function renderBlock(
    token: BlockInput['parsed']['blocks'][number]['token'],
    streaming: boolean,
    specMode?: SpecMode,
  ): CachedBlock {
    if (specMode) {
      const [segment] = splitMixedMarkdownAndSpecs(token.raw, { streaming })
      if (segment?.type === 'spec') {
        if (specMode === 'overflow') {
          const block = segment.spec
            ? { html: renderSafeMarkdown(specToMarkdown(segment.spec), props.learnings) }
            : undefined
          return { countsAsSpec: true, block }
        }
        const block =
          segment.spec || segment.pending
            ? { segment, streaming: streaming && !segment.closed }
            : undefined
        return { countsAsSpec: true, block }
      }
    }
    const heading = token.type === 'heading' && (token.depth === 2 || token.depth === 3)
    return { block: { html: renderSafeMarkdown([token], props.learnings), heading } }
  }
  const citedIndices = computed(() => {
    const indices = showingDraft.value ? [] : (activeReport.value?.citedIndices ?? [])
    return [...new Set(indices)].filter((index) => index > 0 && props.learnings[index - 1])
  })
  const degradedMarkdown = computed(() => degradeSpecsInMarkdown(markdown.value))
  const sourcesHeading = computed(() => t('researchReport.sources'))
  const reportSources = computed(() =>
    citedIndices.value.map((citationNumber) => {
      const learning = props.learnings[citationNumber - 1]!
      return { url: learning.url, title: learning.title, citationNumber }
    }),
  )
  const exportMarkdown = computed(() =>
    appendReportSources(degradedMarkdown.value, reportSources.value, sourcesHeading.value),
  )
  const printSources = computed(() => {
    if (!reportSources.value.length) return ''
    const label = sourcesHeading.value
    if (appendReportSources(markdown.value, reportSources.value, label) === markdown.value)
      return ''
    return renderSafeMarkdown(appendReportSources('', reportSources.value, label))
  })
  const versionItems = computed(() =>
    [...props.reports].reverse().map((report) => ({
      value: report.id,
      label: `${report.patchSummary ? t('workspace.report.revisedBadge', { version: report.version }) : `v${report.version}`} · ${formatDate(report.createdAt)}`,
      description: report.patchSummary,
    })),
  )
  const exportDisabled = computed(() => props.streaming || !markdown.value)

  watch(
    () => activeReport.value?.id,
    () => {
      mode.value = 'read'
      clearCitationHighlight()
    },
  )
  watch(
    () => props.streaming,
    (streaming) => {
      const el = scroller.value
      following.value =
        !!streaming && (!el || el.scrollHeight - el.clientHeight - el.scrollTop <= 48)
      if (streaming) mode.value = 'read'
    },
    { immediate: true },
  )
  const headingSignature = computed(() =>
    renderedBlocks.value
      .filter((block) => block.heading)
      .map((block) => `${block.id}:${block.html ?? ''}`)
      .join('\n'),
  )
  watch(
    [article, renderedBlocks, () => activeReport.value?.id, printSources],
    ([root]) => {
      const nextSignature = headingSignature.value
      if (root !== lastHeadingRoot || nextSignature !== lastHeadingSignature) {
        lastHeadingRoot = root
        lastHeadingSignature = nextSignature
        headings.value = Array.from(
          root?.querySelectorAll<HTMLElement>('[data-report-heading] > :is(h2, h3)') ?? [],
          (element) => ({
            id: element.parentElement!.dataset.reportHeading!,
            level: element.tagName === 'H3' ? 3 : 2,
            label: element.textContent?.trim() ?? '',
            element,
          }),
        )
      }
      emit('citation-body-ready', root)
      scheduleFollowBottom()
    },
    { flush: 'post' },
  )
  useResizeObserver([article, scroller], scheduleFollowBottom)
  useEventListener('beforeprint', () => {
    if (scroller.value?.clientHeight) article.value?.setAttribute('data-report-print', '')
  })
  useEventListener('afterprint', () => article.value?.removeAttribute('data-report-print'))

  function followBottom() {
    const el = scroller.value
    if (el?.clientHeight && props.streaming && following.value) el.scrollTop = el.scrollHeight
  }

  function scheduleFollowBottom() {
    if (!props.streaming || !following.value) return
    if (typeof window === 'undefined') {
      followBottom()
      return
    }
    if (followRafId !== undefined) return
    followRafId = window.requestAnimationFrame(() => {
      followRafId = undefined
      followBottom()
    })
  }

  function stopFollowing() {
    if (props.streaming) following.value = false
  }

  function followAgain() {
    following.value = true
    followBottom()
  }

  function scrollToElement(element: HTMLElement, center = false) {
    const el = scroller.value
    if (!el?.clientHeight) return false
    const target = element.getBoundingClientRect()
    const offset = center ? Math.max(20, (el.clientHeight - target.height) / 2) : 24
    el.scrollTo({
      top: el.scrollTop + target.top - el.getBoundingClientRect().top - offset,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
    })
    return true
  }

  function scrollToHeading(element: HTMLElement) {
    stopFollowing()
    scrollToElement(element)
  }

  function clearCitationHighlight() {
    clearTimeout(citationTimer)
    highlightedCitation?.removeAttribute('data-report-citation-highlight')
    highlightedCitation = undefined
  }

  async function scrollToCitation(index: number): Promise<boolean> {
    if (!Number.isSafeInteger(index) || index < 1) return false
    const selector = `[data-citation-index="${index}"]`
    if (!article.value?.querySelector(selector)) return false
    stopFollowing()
    mode.value = 'read'
    await nextTick()
    const target = article.value?.querySelector<HTMLElement>(selector)
    if (!target || !scrollToElement(target, true)) return false
    clearCitationHighlight()
    highlightedCitation = target
    target.setAttribute('data-report-citation-highlight', '')
    citationTimer = setTimeout(clearCitationHighlight, 2000)
    return true
  }

  defineExpose({ scrollToCitation })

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
      await navigator.clipboard.writeText(exportMarkdown.value)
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

  function printReport() {
    try {
      window.print()
    } catch {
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
          :content="{ align: 'start' }"
          :ui="{
            content: 'w-auto min-w-64 max-w-[min(22rem,calc(100vw-2rem))]',
            item: 'px-2 py-1.5 gap-2',
          }"
          size="xs"
          class="shrink-0"
          @update:model-value="emit('select-version', $event)"
        >
          <template #default>
            <span v-if="activeReport">v{{ activeReport.version }}</span>
          </template>
        </USelect>
        <UButton
          v-if="!comparing && revisedIds.size"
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
          icon="i-lucide-printer"
          label="PDF"
          :aria-label="$t('researchReport.exportPdf')"
          :title="$t('researchReport.exportPdf')"
          :disabled="exportDisabled"
          @click="printReport"
        />
      </div>
    </div>

    <div
      v-if="showSummary && (previousReport || activeReport?.patchSummary)"
      class="border-b border-[var(--ws-border)] px-3 py-2 text-xs sm:px-5"
    >
      <div v-if="previousReport" class="flex flex-wrap items-center gap-x-2 gap-y-1">
        <div
          role="group"
          :aria-label="$t('workspace.tabs.report')"
          class="inline-flex items-center gap-0.5 rounded-md bg-[var(--ws-surface-subtle)] p-0.5"
        >
          <UButton
            size="xs"
            color="neutral"
            :variant="comparing ? 'ghost' : 'soft'"
            :aria-pressed="!comparing"
            :label="$t('workspace.report.readMode')"
            @click="mode = 'read'"
          />
          <UButton
            size="xs"
            color="neutral"
            :variant="comparing ? 'soft' : 'ghost'"
            :aria-pressed="comparing"
            :label="$t('workspace.report.comparePrevious')"
            icon="i-lucide-diff"
            @click="mode = 'diff'"
          />
        </div>
        <span v-if="comparing" class="font-mono text-[var(--ws-ink-muted)]">
          v{{ previousReport.version }} → v{{ activeReport?.version }}
        </span>
      </div>
      <details
        v-if="activeReport?.patchSummary"
        :key="activeReport.id"
        :class="previousReport && 'mt-1.5'"
      >
        <summary class="cursor-pointer font-medium text-[var(--ws-ink-secondary)]">{{
          $t('workspace.report.revisionSummary')
        }}</summary>
        <p
          class="mt-1 max-h-28 overflow-auto whitespace-pre-wrap wrap-anywhere text-[var(--ws-ink-secondary)]"
          >{{ activeReport.patchSummary }}</p
        >
      </details>
    </div>

    <div v-if="markdown || streaming" class="relative flex min-h-0 flex-1 flex-col">
      <div
        ref="scroller"
        class="ws-scroll-stable min-h-0 flex-1 overflow-auto px-6 py-8 sm:px-10"
        @wheel.capture.passive="$event.deltaY < 0 && stopFollowing()"
        @touchmove.capture.passive="stopFollowing"
      >
        <ClientOnly>
          <ReportDiffView
            v-if="comparing && previousReport"
            :previous="previousReport.markdown"
            :current="markdown"
            :learnings="learnings"
            @click="handleReportClick"
          />
          <article
            v-show="!comparing"
            ref="article"
            data-report-reading
            :aria-label="activeReport?.title || threadTitle || $t('workspace.tabs.report')"
            class="ws-prose-report prose prose-sm mx-auto max-w-[68ch] break-words dark:prose-invert"
            @click="handleReportClick"
          >
            <div
              v-for="block in renderedBlocks"
              :key="block.id"
              class="ws-report-block"
              :class="
                showRevisionHighlight && revisedIds.has(block.id) && 'ws-report-block--revised'
              "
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
              <div
                v-else
                :data-report-heading="block.heading ? `${outlineId}-${block.id}` : undefined"
                v-html="block.html"
              />
            </div>
            <span
              v-if="streaming"
              aria-hidden="true"
              class="ws-dot-pulse ml-0.5 inline-block h-4 w-1.5 align-middle bg-[var(--ws-ink)] print:hidden"
            />
            <div v-if="printSources" class="hidden print:block" v-html="printSources" />
          </article>
        </ClientOnly>
      </div>
      <ReportOutline
        v-if="!comparing && headings.length >= 2"
        :headings="headings"
        :scroller="scroller"
        :article="article"
        @navigate="scrollToHeading"
      />
      <UButton
        v-if="streaming && !following && article"
        icon="i-lucide-arrow-down"
        size="xs"
        color="neutral"
        variant="outline"
        class="absolute end-3 bottom-3 z-10 bg-[var(--ws-surface)] shadow-sm hover:text-[var(--ws-ink-secondary)]"
        :label="$t('workspace.composer.scrollToBottom')"
        @click="followAgain"
      />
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
