<script setup lang="ts">
  import { UDrawer } from '#components'
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import { normalizeReadableUrl } from '~~/shared/utils/source-url'
  import { toSafeHttpUrl } from '~/utils/markdown'
  import AssistantMarkdown from './AssistantMarkdown.vue'

  const props = defineProps<{
    open: boolean
    learnings: ReadonlyArray<ResearchLearning>
    citedIndices: ReadonlyArray<number>
    selectedIndex: number
    wide: boolean
    reportCitations: ReadonlyMap<number, number>
  }>()
  const emit = defineEmits<{
    'update:open': [open: boolean]
    'update:selectedIndex': [index: number]
    'ask-about-evidence': [payload: { learningIndex: number; learning: ResearchLearning }]
    'locate-source': [url: string]
    'locate-report-citation': [target: { learningIndex: number }]
  }>()
  const { d, t } = useI18n()
  const options = computed(() => {
    const indices = props.citedIndices.length
      ? [...props.citedIndices, props.selectedIndex]
      : props.learnings.map((_, index) => index + 1)
    return [...new Set(indices)]
      .sort((a, b) => a - b)
      .flatMap((value) => {
        const learning = props.learnings[value - 1]
        return learning ? [{ value, label: `[${value}] ${learning.title || learning.url}` }] : []
      })
  })
  const index = computed(() =>
    options.value.some(({ value }) => value === props.selectedIndex)
      ? props.selectedIndex
      : (options.value[0]?.value ?? 0),
  )
  const position = computed(() => options.value.findIndex(({ value }) => value === index.value))
  const learning = computed(() => props.learnings[index.value - 1])
  const reportCitationCount = computed(() => props.reportCitations.get(index.value) ?? 0)
  const url = computed(() => (learning.value ? toSafeHttpUrl(learning.value.url) : undefined))
  const sourceUrl = computed(() => learning.value && normalizeReadableUrl(learning.value.url))
  const retrievedAt = computed(() => {
    const date = new Date(learning.value?.evidence?.retrievedAt ?? '')
    return Number.isNaN(date.getTime()) ? '' : d(date, { dateStyle: 'medium', timeStyle: 'short' })
  })
  const drawerProps = computed(() =>
    props.wide
      ? { role: 'region', 'aria-label': t('researchEvidence.title') }
      : {
          open: props.open,
          direction: 'bottom' as const,
          title: t('researchEvidence.title'),
          ui: { content: 'max-h-[85dvh]' },
          content: { onCloseAutoFocus: finishClose },
          'onUpdate:open': (open: boolean) => emit('update:open', open),
        },
  )
  const slotName = computed(() => (props.wide ? 'default' : 'content'))
  const closeButton = useTemplateRef<{ $el: HTMLButtonElement }>('closeButton')
  let returnFocus: HTMLElement | undefined
  let pendingReportIndex: number | undefined

  function finishClose(event?: Event) {
    if (props.open) return
    const trigger = returnFocus
    returnFocus = undefined
    if (pendingReportIndex !== undefined) {
      event?.preventDefault()
      const learningIndex = pendingReportIndex
      pendingReportIndex = undefined
      emit('locate-report-citation', { learningIndex })
    } else if (trigger?.isConnected) {
      event?.preventDefault()
      trigger.focus({ preventScroll: true })
    }
  }

  watch(
    () => [props.open, props.wide] as const,
    async ([open, wide], previous) => {
      if (!import.meta.client) return
      if (open) {
        if (!previous?.[0]) {
          pendingReportIndex = undefined
          returnFocus =
            document.activeElement instanceof HTMLElement ? document.activeElement : undefined
        }
        await nextTick()
        if (props.open) closeButton.value?.$el.focus({ preventScroll: true })
      } else if (wide) {
        await nextTick()
        finishClose()
      }
    },
    { immediate: true },
  )

  function move(delta: number) {
    const option = options.value[position.value + delta]
    if (option) emit('update:selectedIndex', option.value)
  }

  function ask() {
    if (!learning.value) return
    returnFocus = undefined
    emit('update:open', false)
    emit('ask-about-evidence', { learningIndex: index.value, learning: learning.value })
  }

  function locateSource() {
    if (!sourceUrl.value) return
    returnFocus = undefined
    emit('update:open', false)
    emit('locate-source', sourceUrl.value)
  }

  function locateReportCitation() {
    pendingReportIndex = index.value
    emit('update:open', false)
  }
</script>

<template>
  <component
    :is="wide ? 'section' : UDrawer"
    v-if="!wide || open"
    v-bind="drawerProps"
    :class="
      wide &&
      'absolute right-3 bottom-3 z-30 flex max-h-[min(58%,28rem)] w-[min(22rem,calc(100%-1.5rem))] flex-col overflow-hidden rounded-xl border border-[var(--ws-border-strong)] bg-[var(--ws-surface)] shadow-lg'
    "
  >
    <template #[slotName]>
      <div class="flex min-h-0 flex-col" @keydown.esc.stop="emit('update:open', false)">
        <div
          class="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--ws-border)] px-5 py-3"
        >
          <div v-if="options.length" class="flex min-w-0 items-center gap-1">
            <UButton
              size="xs"
              square
              color="neutral"
              variant="ghost"
              icon="i-lucide-chevron-left"
              :aria-label="$t('workspace.evidence.previous')"
              :disabled="position <= 0"
              @click="move(-1)"
            />
            <USelect
              :model-value="index"
              :items="options"
              :aria-label="$t('researchEvidence.finding')"
              size="xs"
              class="min-w-0"
              @update:model-value="emit('update:selectedIndex', $event)"
            />
            <UButton
              size="xs"
              square
              color="neutral"
              variant="ghost"
              icon="i-lucide-chevron-right"
              :aria-label="$t('workspace.evidence.next')"
              :disabled="position >= options.length - 1"
              @click="move(1)"
            />
          </div>
          <span v-else class="text-xs font-medium">{{ $t('researchEvidence.title') }}</span>
          <UButton
            ref="closeButton"
            size="xs"
            square
            color="neutral"
            variant="ghost"
            icon="i-lucide-x"
            :aria-label="$t('researchEvidence.close')"
            @click="emit('update:open', false)"
          />
        </div>
        <div v-if="learning" class="min-h-0 space-y-3.5 overflow-y-auto px-5 py-4">
          <AssistantMarkdown :markdown="learning.learning" :learnings="[]" class="font-medium" />
          <div class="flex flex-wrap items-center gap-2 text-xs text-[var(--ws-ink-muted)]">
            <span
              v-if="learning.evidence"
              class="rounded px-1.5 py-0.5"
              :class="
                learning.evidence.sourceType === 'page'
                  ? 'bg-[var(--ws-accent-verified-soft)] text-[var(--ws-accent-verified)]'
                  : 'bg-[var(--ws-surface-subtle)] text-[var(--ws-ink-secondary)]'
              "
              >{{
                $t(
                  learning.evidence.sourceType === 'page'
                    ? 'researchEvidence.page'
                    : 'researchEvidence.searchResult',
                )
              }}</span
            >
            <a
              v-if="url"
              :href="url"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex min-w-0 items-center gap-1 break-all text-[var(--ws-ink-secondary)] hover:underline"
            >
              {{ learning.title || learning.url
              }}<UIcon name="i-lucide-external-link" class="size-3.5 shrink-0" />
            </a>
            <span v-else class="break-all">{{ learning.title || learning.url }}</span>
            <span v-if="retrievedAt">{{
              $t('researchEvidence.retrievedAt', { date: retrievedAt })
            }}</span>
            <button
              v-if="reportCitationCount"
              type="button"
              class="font-medium text-[var(--ws-ink-secondary)] hover:underline"
              @click="locateReportCitation"
              >{{
                $t('workspace.evidence.reportCitationCount', { count: reportCitationCount })
              }}</button
            >
          </div>
          <div v-if="learning.evidence?.excerpt">
            <p class="mb-1.5 text-[11px] text-[var(--ws-ink-secondary)]">{{
              $t('workspace.evidence.verifiedExcerpt')
            }}</p>
            <blockquote
              class="rounded-lg border-l-2 border-[var(--ws-accent-verified)] bg-[var(--ws-surface-subtle)] px-4 py-3 text-[13px] leading-[1.7] break-words whitespace-pre-wrap text-[var(--ws-ink)]"
              >{{ learning.evidence.excerpt }}</blockquote
            >
          </div>
          <p v-else class="text-xs text-[var(--ws-ink-secondary)]">{{
            $t('researchEvidence.missing')
          }}</p>
        </div>
        <p v-else class="px-5 py-4 text-xs text-[var(--ws-ink-secondary)]">{{
          $t('researchEvidence.missing')
        }}</p>
        <div
          v-if="learning"
          class="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--ws-border)] bg-[var(--ws-canvas)]/60 px-5 py-3"
        >
          <UButton
            v-if="sourceUrl"
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-globe"
            @click="locateSource"
            >{{ $t('workspace.evidence.viewInSources') }}</UButton
          >
          <UButton
            size="xs"
            color="primary"
            icon="i-lucide-message-square-plus"
            class="ml-auto"
            @click="ask"
            >{{ $t('workspace.evidence.askFollowup') }}</UButton
          >
        </div>
      </div>
    </template>
  </component>
</template>
