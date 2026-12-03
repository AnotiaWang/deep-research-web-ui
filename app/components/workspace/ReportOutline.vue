<script setup lang="ts">
  import { onClickOutside, useEventListener, useResizeObserver } from '@vueuse/core'

  const props = defineProps<{
    headings: ReadonlyArray<{ id: string; level: number; label: string; element: HTMLElement }>
    scroller: HTMLElement | null
    article: HTMLElement | null
  }>()
  const emit = defineEmits<{ navigate: [element: HTMLElement] }>()
  const active = ref<string>()
  const open = ref(false)
  const panelId = useId()
  const outline = useTemplateRef<HTMLElement>('outline')
  const trigger = useTemplateRef<{ $el: HTMLButtonElement }>('trigger')
  let frame: number | undefined

  function updateActiveHeading() {
    if (!import.meta.client || frame !== undefined) return
    frame = requestAnimationFrame(() => {
      frame = undefined
      const { scroller, headings } = props
      if (!scroller?.clientHeight || !headings.length) return
      const top = scroller.getBoundingClientRect().top + 56
      let current = headings[0]
      for (const heading of headings) {
        if (heading.element.getBoundingClientRect().top > top) break
        current = heading
      }
      // The last heading may be unable to reach the top of a short final section.
      const maxScroll = scroller.scrollHeight - scroller.clientHeight
      if (maxScroll > 2 && scroller.scrollTop >= maxScroll - 2) current = headings.at(-1)
      active.value = current?.id
    })
  }

  useEventListener(() => props.scroller, 'scroll', updateActiveHeading, { passive: true })
  useResizeObserver([() => props.article, () => props.scroller], updateActiveHeading)
  watch(() => props.headings, updateActiveHeading, { immediate: true, flush: 'post' })
  onBeforeUnmount(() => {
    if (frame !== undefined) cancelAnimationFrame(frame)
  })

  onClickOutside(outline, () => {
    open.value = false
  })

  useEventListener(
    'keydown',
    (event) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        !open.value ||
        !outline.value?.offsetParent
      )
        return
      event.preventDefault()
      open.value = false
      trigger.value?.$el.focus({ preventScroll: true })
    },
    { capture: true },
  )

  function navigate(element: HTMLElement) {
    open.value = false
    emit('navigate', element)
  }
</script>

<template>
  <nav
    ref="outline"
    :aria-label="$t('workspace.report.outline')"
    class="absolute end-3 top-2 z-10 flex max-w-[calc(100%-1.5rem)] flex-col items-end sm:end-5"
  >
    <UButton
      ref="trigger"
      icon="i-lucide-list-tree"
      color="neutral"
      variant="outline"
      size="xs"
      :aria-label="$t('workspace.report.outline')"
      :title="$t('workspace.report.outline')"
      :aria-expanded="open"
      :aria-controls="panelId"
      class="bg-[var(--ws-surface)] hover:text-[var(--ws-ink-secondary)]"
      @click="open = !open"
    />
    <ol
      v-show="open"
      :id="panelId"
      class="mt-1 max-h-[min(50dvh,22rem)] w-56 max-w-full overflow-auto rounded-lg border border-[var(--ws-border-strong)] bg-[var(--ws-surface)] p-1.5 shadow-sm"
    >
      <li v-for="heading in headings" :key="heading.id">
        <button
          type="button"
          class="block w-full rounded-sm border-s-2 border-transparent px-2 py-1.5 text-start text-xs wrap-anywhere text-[var(--ws-ink-secondary)] hover:bg-[var(--ws-surface-hover)] aria-[current=location]:border-[var(--ws-accent-verified)] aria-[current=location]:bg-[var(--ws-surface-subtle)] aria-[current=location]:font-medium aria-[current=location]:text-[var(--ws-ink)]"
          :class="heading.level === 3 && 'ps-5'"
          :aria-current="heading.id === active ? 'location' : undefined"
          @click="navigate(heading.element)"
        >
          {{ heading.label }}
        </button>
      </li>
    </ol>
  </nav>
</template>
