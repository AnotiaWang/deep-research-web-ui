<script setup lang="ts">
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import { readCitationAnchor } from '~/utils/markdown'

  const props = defineProps<{
    scope: HTMLElement | null
    learnings: ReadonlyArray<ResearchLearning>
    disabled?: boolean
  }>()
  const emit = defineEmits<{ 'inspect-citation': [learningIndex: number] }>()

  const panel = useTemplateRef<HTMLElement>('panel')
  const action = useTemplateRef<{ $el: HTMLButtonElement }>('action')
  const citation = shallowRef<NonNullable<ReturnType<typeof readCitationAnchor>>>()
  const position = shallowRef<{ left: string; top: string }>()
  const finePointer = useMediaQuery('(any-hover: hover) and (any-pointer: fine)')
  let pendingAnchor: HTMLAnchorElement | undefined
  let openTimer: ReturnType<typeof setTimeout> | undefined
  let leaveTimer: ReturnType<typeof setTimeout> | undefined
  let positionFrame: number | undefined

  function keepOpen() {
    clearTimeout(leaveTimer)
  }

  function close(restoreFocus = false) {
    const anchor = citation.value?.anchor
    clearTimeout(openTimer)
    clearTimeout(leaveTimer)
    if (positionFrame !== undefined) cancelAnimationFrame(positionFrame)
    positionFrame = undefined
    pendingAnchor = undefined
    citation.value = undefined
    position.value = undefined
    if (restoreFocus && anchor?.isConnected) anchor.focus({ preventScroll: true })
  }

  function openFrom(target: EventTarget | null) {
    if (props.disabled || !(target instanceof Element)) return
    const next = readCitationAnchor(target, props.learnings)
    if (!next) return

    clearTimeout(leaveTimer)
    if (citation.value?.anchor === next.anchor || pendingAnchor === next.anchor) return
    close()
    pendingAnchor = next.anchor
    openTimer = setTimeout(() => {
      pendingAnchor = undefined
      if (!props.disabled && next.anchor.getClientRects().length) citation.value = next
    }, 200)
  }

  function closeOnLeave(event: FocusEvent | PointerEvent) {
    const anchor = citation.value?.anchor ?? pendingAnchor
    if (!anchor) return
    const { relatedTarget, target } = event
    if (!(target instanceof Node) || (!anchor.contains(target) && !panel.value?.contains(target)))
      return
    if (
      relatedTarget instanceof Node &&
      (anchor.contains(relatedTarget) || panel.value?.contains(relatedTarget))
    )
      return
    if (event.type === 'pointerout' && panel.value?.contains(document.activeElement)) return
    clearTimeout(openTimer)
    pendingAnchor = undefined
    clearTimeout(leaveTimer)
    leaveTimer = setTimeout(() => close(), 120)
  }

  function updatePosition() {
    const anchor = citation.value?.anchor
    if (!anchor || !panel.value) return
    const { clientWidth: width, clientHeight: height } = document.documentElement
    const rect = anchor.getBoundingClientRect()
    if (!anchor.getClientRects().length || rect.bottom < 0 || rect.top > height) return close()

    const { offsetHeight, offsetWidth } = panel.value
    const gap = 6
    const margin = 8
    const below = rect.bottom + gap
    const above = rect.top - gap - offsetHeight
    const top = below + offsetHeight <= height - margin || above < margin ? below : above
    const nextTop = `${Math.max(margin, Math.min(top, height - offsetHeight - margin))}px`
    const nextLeft = `${Math.max(margin, Math.min(rect.left, width - offsetWidth - margin))}px`
    if (position.value?.top !== nextTop || position.value.left !== nextLeft)
      position.value = { top: nextTop, left: nextLeft }
  }

  function schedulePositionUpdate() {
    if (positionFrame !== undefined || !citation.value) return
    positionFrame = requestAnimationFrame(() => {
      positionFrame = undefined
      updatePosition()
    })
  }

  const scope = toRef(props, 'scope')
  useEventListener(scope, 'pointerover', (event) => {
    if (finePointer.value && event.pointerType === 'mouse') openFrom(event.target)
  })
  useEventListener(scope, 'pointerout', (event) => {
    if (event.pointerType === 'mouse') closeOnLeave(event)
  })
  useEventListener(scope, 'keydown', async (event) => {
    if (props.disabled || event.key !== 'ArrowDown' || !(event.target instanceof Element)) return
    const next = readCitationAnchor(event.target, props.learnings)
    if (!next) return
    event.preventDefault()
    if (citation.value?.anchor !== next.anchor) {
      close()
      citation.value = next
      await nextTick()
      updatePosition()
      await nextTick()
    }
    action.value?.$el.focus({ preventScroll: true })
  })
  useEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !(citation.value || pendingAnchor))
        return
      event.preventDefault()
      close(Boolean(panel.value?.contains(document.activeElement)))
    },
    { capture: true },
  )
  useEventListener('resize', updatePosition)
  useEventListener('scroll', updatePosition, { capture: true, passive: true })
  useResizeObserver(panel, updatePosition)
  useMutationObserver(
    computed(() => (citation.value ? props.scope : null)),
    schedulePositionUpdate,
    {
      childList: true,
      subtree: true,
    },
  )
  watch([citation, panel], updatePosition, { flush: 'post' })
  watch(
    () => props.disabled,
    (disabled) => {
      if (disabled) close()
    },
  )
  onBeforeUnmount(() => close())

  const domain = computed(() => {
    const href = citation.value?.anchor.href
    return href ? new URL(href).hostname : ''
  })
  const evidence = computed(() => citation.value?.learning.evidence)
  function inspect() {
    const index = citation.value?.index
    if (index === undefined) return
    close(Boolean(panel.value?.contains(document.activeElement)))
    emit('inspect-citation', index)
  }
</script>

<template>
  <Teleport v-if="citation" to="body">
    <div
      ref="panel"
      role="dialog"
      :aria-label="$t('researchEvidence.title')"
      class="fixed z-40 max-h-[calc(100dvh-1rem)] w-[18rem] max-w-[calc(100vw-1rem)] space-y-2 overflow-auto rounded-lg border border-[var(--ws-border-strong)] bg-[var(--ws-surface)] p-3 text-xs text-[var(--ws-ink)] shadow-lg"
      :style="position ?? { visibility: 'hidden' }"
      @pointerenter="keepOpen"
      @pointerout="closeOnLeave"
      @focusin="keepOpen"
      @focusout="closeOnLeave"
    >
      <div class="flex items-center gap-2">
        <span class="min-w-0 flex-1 truncate font-medium" :title="domain">{{ domain }}</span>
        <span
          v-if="evidence"
          class="shrink-0 rounded px-1.5 py-0.5 text-[11px]"
          :class="
            evidence.sourceType === 'page'
              ? 'bg-[var(--ws-accent-verified-soft)] text-[var(--ws-accent-verified)]'
              : 'bg-[var(--ws-surface-subtle)] text-[var(--ws-ink-secondary)]'
          "
          >{{
            $t(
              evidence.sourceType === 'page'
                ? 'workspace.evidence.previewFullPage'
                : 'workspace.evidence.previewExcerpt',
            )
          }}</span
        >
      </div>
      <p class="line-clamp-2 break-words text-[var(--ws-ink-secondary)]">
        {{ evidence?.excerpt || $t('workspace.evidence.previewNoExcerpt') }}
      </p>
      <UButton ref="action" size="xs" variant="soft" icon="i-lucide-quote" @click="inspect">
        {{ $t('workspace.evidence.viewFullEvidence') }}
      </UButton>
    </div>
  </Teleport>
</template>
