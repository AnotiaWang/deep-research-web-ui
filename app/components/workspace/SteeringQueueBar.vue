<script setup lang="ts">
  import type { QueuedSteeringMessage } from '~~/shared/types/agent-thread'

  const props = defineProps<{
    steeringQueue: ReadonlyArray<QueuedSteeringMessage>
    disabled?: boolean
  }>()
  const emit = defineEmits<{
    'interrupt-and-steer': [queueItemId?: string]
    'edit-queue-item': [payload: { id: string; content: string }]
    'remove-queue-item': [id: string]
  }>()
  const editingId = ref<string>()
  const draft = ref('')
  const editInput = useTemplateRef<HTMLInputElement[]>('editInput')

  async function startEdit(item: QueuedSteeringMessage) {
    editingId.value = item.id
    draft.value = item.content
    await nextTick()
    editInput.value?.[0]?.focus()
  }

  function save() {
    const id = editingId.value
    const content = draft.value.trim()
    if (!id || !content || props.disabled) return
    emit('edit-queue-item', { id, content })
    editingId.value = undefined
  }

  watch(
    () => props.steeringQueue.map(({ id }) => id),
    (ids) => {
      if (editingId.value && !ids.includes(editingId.value)) editingId.value = undefined
    },
  )
</script>

<template>
  <div
    v-if="steeringQueue.length"
    class="space-y-1.5 border-b border-[var(--ws-border)] bg-[var(--ws-surface-subtle)]/85 px-3.5 py-2"
  >
    <div class="flex items-center justify-between gap-2">
      <p class="flex items-center gap-1.5 text-[11px] font-medium text-[var(--ws-ink-secondary)]">
        <UIcon
          name="i-lucide-corner-down-right"
          class="size-3.5 shrink-0 text-[var(--ws-accent-pending)]"
        />
        {{ $t('workspace.steering.queuedCount', { count: steeringQueue.length }) }}
      </p>
      <button
        type="button"
        class="inline-flex min-h-6 shrink-0 items-center gap-1 rounded-md bg-[var(--ws-accent-pending-soft)] px-2 text-[11px] font-medium text-[var(--ws-accent-pending)] transition-opacity hover:opacity-85 disabled:opacity-40"
        :disabled="disabled"
        @click="emit('interrupt-and-steer')"
      >
        <UIcon name="i-lucide-zap" class="size-3.5 shrink-0" />
        {{ $t('workspace.steering.interruptNow') }}
      </button>
    </div>
    <ol class="max-h-[120px] space-y-1 overflow-y-auto">
      <li
        v-for="(item, index) in steeringQueue"
        :key="item.id"
        class="flex min-w-0 items-center gap-2 rounded-md border border-[var(--ws-border)] bg-[var(--ws-surface)]/90 px-2.5 py-1.5 text-xs"
      >
        <span class="font-mono tabular-nums text-[var(--ws-ink-muted)]">{{ index + 1 }}.</span>
        <template v-if="editingId === item.id">
          <input
            ref="editInput"
            v-model="draft"
            class="min-w-0 flex-1 rounded bg-[var(--ws-canvas)] px-1"
            :disabled="disabled"
            :aria-label="$t('workspace.steering.edit')"
            @keydown.enter.prevent="!$event.isComposing && save()"
            @keydown.esc.stop.prevent="editingId = undefined"
          />
          <button
            type="button"
            class="inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-[var(--ws-surface-subtle)]"
            :aria-label="$t('workspace.steering.save')"
            :title="$t('workspace.steering.save')"
            :disabled="disabled || !draft.trim()"
            @click="save"
            ><UIcon name="i-lucide-check" class="size-3.5"
          /></button>
          <button
            type="button"
            class="inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-[var(--ws-surface-subtle)]"
            :aria-label="$t('common.cancel')"
            :title="$t('common.cancel')"
            @click="editingId = undefined"
            ><UIcon name="i-lucide-x" class="size-3.5"
          /></button>
        </template>
        <template v-else>
          <span
            class="line-clamp-2 min-w-0 flex-1 break-words text-[var(--ws-ink)]"
            :title="item.content"
            >{{ item.content }}</span
          >
          <button
            type="button"
            class="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--ws-accent-pending)] hover:bg-[var(--ws-surface-subtle)] hover:text-[var(--ws-ink)] focus-visible:outline-2 focus-visible:outline-[var(--ws-accent-run)] disabled:opacity-40"
            :aria-label="$t('workspace.steering.interruptItemNow')"
            :title="$t('workspace.steering.interruptItemNow')"
            :disabled="disabled"
            @click="emit('interrupt-and-steer', item.id)"
          >
            <UIcon name="i-lucide-zap" class="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--ws-ink-secondary)] hover:bg-[var(--ws-surface-subtle)] hover:text-[var(--ws-ink)]"
            :aria-label="$t('workspace.steering.edit')"
            :title="$t('workspace.steering.edit')"
            :disabled="disabled"
            @click="startEdit(item)"
            ><UIcon name="i-lucide-pencil" class="size-3.5"
          /></button>
          <button
            type="button"
            class="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--ws-ink-secondary)] hover:bg-[var(--ws-surface-subtle)] hover:text-[var(--ws-ink)]"
            :aria-label="$t('workspace.steering.remove')"
            :title="$t('workspace.steering.remove')"
            :disabled="disabled"
            @click="emit('remove-queue-item', item.id)"
            ><UIcon name="i-lucide-x" class="size-3.5"
          /></button>
        </template>
      </li>
    </ol>
  </div>
</template>
