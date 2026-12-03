<script setup lang="ts">
  const props = withDefaults(
    defineProps<{
      ratio: number
      defaultRatio?: number
      minChatWidth?: number
      minArtifactWidth?: number
    }>(),
    { defaultRatio: 0.48, minChatWidth: 380, minArtifactWidth: 360 },
  )
  const emit = defineEmits<{
    'update:ratio': [ratio: number]
    'update:dragging': [dragging: boolean]
  }>()

  const separator = useTemplateRef<HTMLElement>('separator')
  const { width } = useElementSize(computed(() => separator.value?.parentElement))
  const limits = computed(() => {
    if (!width.value) return { min: 0.32, max: 0.68 }
    const min = Math.max(0.32, props.minChatWidth / width.value)
    const max = Math.min(0.68, 1 - props.minArtifactWidth / width.value)
    if (min <= max) return { min, max }
    const bestFit = props.minChatWidth / (props.minChatWidth + props.minArtifactWidth)
    return { min: bestFit, max: bestFit }
  })
  const dragging = ref(false)
  let activePointer: number | undefined
  let startRatio = 0
  let startX = 0

  function setRatio(ratio: number) {
    const { min, max } = limits.value
    const clamped = Math.min(max, Math.max(min, ratio))
    if (clamped !== props.ratio) emit('update:ratio', clamped)
  }

  function startDrag(event: PointerEvent) {
    if (activePointer !== undefined || event.button !== 0) return
    separator.value?.setPointerCapture(event.pointerId)
    activePointer = event.pointerId
    startRatio = props.ratio
    startX = event.clientX
    dragging.value = true
    emit('update:dragging', true)
  }

  function moveDrag(event: PointerEvent) {
    if (activePointer !== event.pointerId || !width.value) return
    setRatio(startRatio + (event.clientX - startX) / width.value)
  }

  function stopDrag(event: PointerEvent) {
    if (activePointer !== event.pointerId) return
    activePointer = undefined
    dragging.value = false
    emit('update:dragging', false)
  }

  onBeforeUnmount(() => {
    if (dragging.value) emit('update:dragging', false)
  })
</script>

<template>
  <div
    ref="separator"
    role="separator"
    aria-orientation="vertical"
    :aria-label="$t('workspace.resizer.label')"
    :aria-valuenow="Math.round(ratio * 100)"
    :aria-valuemin="Math.round(limits.min * 100)"
    :aria-valuemax="Math.round(limits.max * 100)"
    tabindex="0"
    class="group relative z-20 -mx-[3px] flex w-[7px] shrink-0 touch-none cursor-col-resize select-none justify-center focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ws-accent-run)]"
    @pointerdown="startDrag"
    @pointermove="moveDrag"
    @pointerup="stopDrag"
    @pointercancel="stopDrag"
    @lostpointercapture="stopDrag"
    @dblclick="setRatio(defaultRatio)"
    @keydown.enter.prevent="setRatio(defaultRatio)"
    @keydown.left.prevent="setRatio(ratio - 0.02)"
    @keydown.right.prevent="setRatio(ratio + 0.02)"
  >
    <span
      class="w-px group-hover:bg-[var(--ws-border-strong)]"
      :class="dragging ? 'bg-[var(--ws-border-strong)]' : 'bg-[var(--ws-border)]'"
    />
  </div>
</template>
