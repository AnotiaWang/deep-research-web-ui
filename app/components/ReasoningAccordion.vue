<!-- Shows a collapsible panel for reasoning (CoT) content.
Collapsed by default with a bounded, auto-scrolling tail preview while streaming
so long reasoning chains (e.g. DeepSeek/GLM) never flood the viewport or thrash DOM. -->

<script setup lang="ts">
  import { extractReasoningPreview } from '~/utils/reasoning-preview'

  const STREAM_THROTTLE_MS = 60
  const STICKY_BOTTOM_THRESHOLD_PX = 24

  const props = defineProps<{
    loading?: boolean
    label?: string
  }>()

  const modelValue = defineModel<string>()

  const isOpen = ref(false)
  const renderedText = ref(modelValue.value ?? '')
  const previewRef = ref<HTMLElement | null>(null)
  const expandedRef = ref<HTMLElement | null>(null)
  const stickToBottom = ref(true)

  let throttleTimer: ReturnType<typeof setTimeout> | null = null
  let scrollRafId: number | null = null

  function clearThrottleTimer() {
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer)
      throttleTimer = null
    }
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
        throttleTimer = setTimeout(() => {
          throttleTimer = null
          renderedText.value = modelValue.value ?? ''
        }, STREAM_THROTTLE_MS)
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

  const previewText = computed(() => {
    if (isOpen.value || !props.loading) return ''
    return extractReasoningPreview(renderedText.value)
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
  <div
    v-if="modelValue"
    class="border border-gray-200 dark:border-gray-800 rounded-lg overflow-hidden bg-gray-50/50 dark:bg-gray-900/40"
  >
    <button
      type="button"
      class="w-full flex items-center justify-between gap-2 px-3 sm:px-4 py-2.5 text-left text-sm hover:bg-gray-100/70 dark:hover:bg-gray-800/60 transition-colors cursor-pointer"
      :aria-expanded="isOpen"
      @click="toggleOpen"
    >
      <div
        :class="[
          loading && 'animate-pulse',
          'flex items-center gap-2 text-(--ui-primary) font-medium min-w-0',
        ]"
      >
        <UIcon name="i-lucide-brain" size="18" class="shrink-0" />
        <span class="truncate">
          {{ loading ? $t('modelThinking') : $t('modelThinkingComplete') }}
        </span>
        <span v-if="label" class="truncate text-xs font-normal text-muted">{{ label }}</span>
      </div>
      <UIcon
        name="i-lucide-chevron-down"
        size="18"
        :class="[
          'shrink-0 text-gray-400 transition-transform duration-200',
          isOpen && 'rotate-180',
        ]"
      />
    </button>

    <!-- Compact scrolling tail preview while collapsed & actively streaming -->
    <div
      v-if="!isOpen && loading && previewText"
      ref="previewRef"
      aria-hidden="true"
      class="reasoning-preview-mask h-20 overflow-hidden px-3 sm:px-4 pb-2.5 text-xs leading-5 text-gray-500 dark:text-gray-400 whitespace-pre-wrap break-words cursor-pointer select-none"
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
      class="max-h-96 overflow-y-auto border-t border-gray-200/80 dark:border-gray-800/80 px-3 sm:px-4 py-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--ui-primary)"
      @scroll.passive="handleExpandedScroll"
    >
      <p class="text-sm text-gray-500 dark:text-gray-400 whitespace-pre-wrap break-words">
        {{ renderedText }}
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
