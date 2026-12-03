<!-- Shows a collapsible panel for reasoning (CoT) content.
Collapsed by default with a bounded, auto-scrolling tail preview while streaming
so long reasoning chains (e.g. DeepSeek/GLM) never flood the viewport or thrash DOM. -->

<script setup lang="ts">
  import { extractReasoningPreview } from '~/utils/reasoning-preview'

  const STREAM_THROTTLE_MS = 60
  const EXPANDED_STREAM_THROTTLE_MS = 120
  const STICKY_BOTTOM_THRESHOLD_PX = 24
  const LEGACY_TRUNCATION_SUFFIX = '\n[Truncated]'

  const props = defineProps<{
    loading?: boolean
    label?: string
    truncated?: boolean
    legacyTruncation?: boolean
  }>()

  const modelValue = defineModel<string>()

  const isOpen = ref(false)
  const renderedText = ref(modelValue.value ?? '')
  const previewRef = ref<HTMLElement | null>(null)
  const expandedRef = ref<HTMLElement | null>(null)
  const stickToBottom = ref(true)

  let throttleTimer: ReturnType<typeof setTimeout> | null = null
  let waitingOnExpandedAppend = false
  let scrollRafId: number | null = null

  function clearThrottleTimer() {
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer)
      throttleTimer = null
    }
    waitingOnExpandedAppend = false
  }

  function flushRenderedText() {
    clearThrottleTimer()
    renderedText.value = modelValue.value ?? ''
  }

  function scheduleScrollToBottom() {
    if (typeof window === 'undefined' || scrollRafId !== null) return
    scrollRafId = window.requestAnimationFrame(() => {
      scrollRafId = null
      if (!isOpen.value) {
        const el = previewRef.value
        if (el) el.scrollTop = el.scrollHeight
      } else if (stickToBottom.value) {
        const el = expandedRef.value
        if (el) el.scrollTop = el.scrollHeight
      }
    })
  }

  watch(
    modelValue,
    (next) => {
      const value = next ?? ''
      if (!props.loading || !value || value.length < renderedText.value.length) {
        flushRenderedText()
        return
      }
      if (throttleTimer === null) {
        waitingOnExpandedAppend =
          isOpen.value &&
          value.length > renderedText.value.length &&
          value.startsWith(renderedText.value)
        const delay = waitingOnExpandedAppend ? EXPANDED_STREAM_THROTTLE_MS : STREAM_THROTTLE_MS
        throttleTimer = setTimeout(flushRenderedText, delay)
      }
    },
    { flush: 'post' },
  )

  watch(
    () => props.loading,
    (loading) => {
      if (!loading) {
        flushRenderedText()
      }
    },
  )

  const hasLegacyMarker = computed(
    () => props.legacyTruncation && renderedText.value.endsWith(LEGACY_TRUNCATION_SUFFIX),
  )
  const displayText = computed(() =>
    hasLegacyMarker.value
      ? renderedText.value.slice(0, -LEGACY_TRUNCATION_SUFFIX.length)
      : renderedText.value,
  )
  const previewText = computed(() => {
    if (isOpen.value || !props.loading) return ''
    return extractReasoningPreview(displayText.value)
  })

  watch(
    [previewText, renderedText, isOpen],
    () => {
      if (!props.loading) return
      if (!isOpen.value || stickToBottom.value) {
        scheduleScrollToBottom()
      }
    },
    { immediate: true, flush: 'post' },
  )

  onMounted(() => {
    if (props.loading && (!isOpen.value || stickToBottom.value)) {
      scheduleScrollToBottom()
    }
  })

  function toggleOpen() {
    isOpen.value = !isOpen.value
    if (isOpen.value) {
      flushRenderedText()
      stickToBottom.value = true
      nextTick(() => {
        if (props.loading) scheduleScrollToBottom()
      })
    } else if (waitingOnExpandedAppend) {
      flushRenderedText()
    }
  }

  function handleExpandedScroll() {
    const el = expandedRef.value
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottom.value = distanceFromBottom <= STICKY_BOTTOM_THRESHOLD_PX
  }

  onBeforeUnmount(() => {
    clearThrottleTimer()
    if (scrollRafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(scrollRafId)
      scrollRafId = null
    }
  })
</script>

<template>
  <div v-if="modelValue || truncated" class="min-w-0">
    <button
      type="button"
      class="flex max-w-full cursor-pointer items-center gap-1.5 rounded-md py-1 text-left text-xs text-[var(--ws-ink-muted)] transition-colors hover:text-[var(--ws-ink)]"
      :aria-expanded="isOpen"
      @click="toggleOpen"
    >
      <div :class="['flex min-w-0 items-center gap-1.5']">
        <UIcon
          name="i-lucide-sparkles"
          class="size-3.5 shrink-0"
          :class="loading && 'ws-dot-pulse'"
        />
        <span class="truncate">
          {{ loading ? $t('modelThinking') : $t('modelThinkingComplete') }}
        </span>
        <span v-if="label" class="truncate">{{ label }}</span>
      </div>
      <UIcon
        name="i-lucide-chevron-right"
        :class="['size-3.5 shrink-0 transition-transform duration-150', isOpen && 'rotate-90']"
      />
    </button>

    <!-- Compact scrolling tail preview while collapsed & actively streaming -->
    <div
      v-if="!isOpen && loading && previewText"
      ref="previewRef"
      aria-hidden="true"
      class="reasoning-preview-mask h-20 cursor-pointer select-none overflow-hidden whitespace-pre-wrap break-words bg-[var(--ws-surface-subtle)]/40 px-3 pb-2 text-xs leading-5 text-[var(--ws-ink-muted)]"
      @click="toggleOpen"
    >
      {{ previewText }}
    </div>

    <!-- Full reasoning content is only mounted when expanded -->
    <div
      v-if="isOpen"
      ref="expandedRef"
      tabindex="0"
      role="region"
      :aria-label="label || (loading ? $t('modelThinking') : $t('modelThinkingComplete'))"
      class="max-h-96 overflow-y-auto border-l border-[var(--ws-border-strong)] bg-[var(--ws-surface-subtle)]/40 py-1.5 pl-3 [contain:content] focus-visible:outline focus-visible:outline-[var(--ws-border-strong)]"
      @scroll.passive="handleExpandedScroll"
    >
      <p v-if="truncated || hasLegacyMarker" class="mb-1.5 text-xs text-[var(--ws-ink-muted)]">
        {{ $t('reasoningTruncated') }}
      </p>
      <p class="whitespace-pre-wrap break-words text-xs leading-5 text-[var(--ws-ink-secondary)]">
        {{ displayText }}
      </p>
    </div>
  </div>
</template>

<style scoped>
  .reasoning-preview-mask {
    mask-image: linear-gradient(to bottom, transparent 0%, black 32%, black 100%);
    -webkit-mask-image: linear-gradient(to bottom, transparent 0%, black 32%, black 100%);
  }
</style>
