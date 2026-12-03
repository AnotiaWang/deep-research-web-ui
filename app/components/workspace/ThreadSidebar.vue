<script setup lang="ts">
  import { createReusableTemplate } from '@vueuse/core'
  import type { ThreadStatus } from '~~/shared/types/agent-thread'
  import type { ThreadSummary } from '~/stores/threads'
  import {
    activateThreadDelete,
    cancelThreadDelete,
    type ThreadDeleteState,
  } from '~/utils/thread-delete-confirm'

  const props = defineProps<{ inline: boolean }>()
  const open = defineModel<boolean>('open', { required: true })
  const emit = defineEmits<{ 'create-thread': []; 'thread-selected': [] }>()
  const store = useThreadsStore()
  const configStore = useConfigStore()
  const { version } = useRuntimeConfig().public
  const { t, locale } = useI18n()
  const toast = useToast()
  const filter = ref('')
  const importing = ref(false)
  const fileInput = useTemplateRef<HTMLInputElement>('fileInput')
  const threadList = useTemplateRef<HTMLElement>('threadList')
  const searchInput = useTemplateRef<{ inputRef: HTMLInputElement }>('searchInput')
  const createButton = useTemplateRef<HTMLButtonElement>('createButton')
  const [DefineSidebar, SidebarContent] = createReusableTemplate()
  const deleteState = shallowRef<ThreadDeleteState>()
  const armedId = computed(() =>
    deleteState.value?.phase === 'armed' ? deleteState.value.id : undefined,
  )
  const deletedTitle = ref<string>()
  let deleteFocus:
    | {
        button: HTMLButtonElement
        neighbors: (string | undefined)[]
        wasActive: boolean
      }
    | undefined

  const statusColors: Record<ThreadStatus, string> = {
    idle: 'bg-[var(--ws-border-strong)]',
    running: 'bg-[var(--ws-accent-run)] ws-dot-pulse',
    awaiting_user: 'bg-[var(--ws-accent-pending)]',
    interrupted: 'bg-[var(--ws-accent-pending)]',
    completed: 'bg-[var(--ws-accent-verified)]',
    error: 'bg-[var(--ws-accent-error)]',
  }
  const groups = computed(() => {
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const yesterday = new Date(today)
    yesterday.setDate(today.getDate() - 1)
    const last7Days = new Date(today)
    last7Days.setDate(today.getDate() - 6)
    const groups: Record<'today' | 'yesterday' | 'last7Days' | 'older', ThreadSummary[]> = {
      today: [],
      yesterday: [],
      last7Days: [],
      older: [],
    }
    const query = filter.value.trim().toLocaleLowerCase(locale.value)
    for (const thread of store.threads) {
      const title = thread.title || t('workspace.topbar.newThreadTitle')
      if (!title.toLocaleLowerCase(locale.value).includes(query)) continue
      const updated = new Date(thread.updatedAt)
      if (updated >= today) groups.today.push(thread)
      else if (updated >= yesterday) groups.yesterday.push(thread)
      else if (updated >= last7Days) groups.last7Days.push(thread)
      else groups.older.push(thread)
    }
    return Object.entries(groups).filter(([, threads]) => threads.length)
  })
  const visibleThreads = computed(() => groups.value.flatMap(([, threads]) => threads))

  const needsConfig = computed(() => !configStore.isServerMode && !configStore.isConfigValid)

  function openSettings() {
    if (!props.inline) open.value = false
    configStore.showConfigManager = true
  }

  async function selectThread(id: string) {
    await store.selectThread(id)
    emit('thread-selected')
  }

  function threadTitle(thread: ThreadSummary) {
    return thread.title || t('workspace.topbar.newThreadTitle')
  }

  function cancelDelete() {
    deleteState.value = cancelThreadDelete(deleteState.value)
  }

  watch(
    deleteState,
    (state, _, onCleanup) => {
      if (state?.phase !== 'armed' || state.expiresAt === undefined) return
      const timer = setTimeout(cancelDelete, Math.max(0, state.expiresAt - performance.now()))
      onCleanup(() => clearTimeout(timer))
    },
    { flush: 'sync' },
  )

  watch(
    [open, () => props.inline],
    () => {
      cancelDelete()
      deletedTitle.value = undefined
      deleteFocus = undefined
    },
    { flush: 'sync' },
  )

  watch(
    visibleThreads,
    (threads) => {
      if (armedId.value && !threads.some(({ id }) => id === armedId.value)) cancelDelete()
      if (!deleteFocus || deleteFocus.button.isConnected) return
      const { neighbors, wasActive } = deleteFocus
      deleteFocus = undefined
      if (!open.value || document.activeElement !== document.body) return

      const buttons = Array.from(
        threadList.value?.querySelectorAll<HTMLButtonElement>('button[data-thread-select]') ?? [],
      )
      const candidates = wasActive ? [store.activeThreadId, ...neighbors] : neighbors
      const target = candidates
        .map((id) => buttons.find((button) => button.dataset.threadSelect === id))
        .find(Boolean)
      const emptyTarget = store.threads.length ? searchInput.value?.inputRef : createButton.value
      const focusTarget = target ?? buttons[0] ?? emptyTarget
      focusTarget?.focus()
    },
    { flush: 'post' },
  )

  useEventListener(
    'click',
    (event) => {
      if (!armedId.value) return
      const target = event.target
      const button = target instanceof Element ? target.closest('[data-thread-delete]') : null
      if (button?.getAttribute('data-thread-delete') !== armedId.value) cancelDelete()
    },
    { capture: true },
  )

  useEventListener(
    'keydown',
    (event) => {
      if (!armedId.value || event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      cancelDelete()
    },
    { capture: true },
  )

  function handleDeleteKeydown(id: string, event: KeyboardEvent) {
    if (event.key === 'Tab' && id === armedId.value) cancelDelete()
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
  }

  async function handleDelete(thread: ThreadSummary, event: MouseEvent) {
    const button = event.currentTarget as HTMLButtonElement
    const previous = deleteState.value
    const state = activateThreadDelete(previous, thread.id, performance.now(), event.detail !== 0)
    if (state === previous) return
    deletedTitle.value = undefined
    deleteState.value = state
    if (state.phase === 'armed') {
      if (event.detail === 0) button.focus({ preventScroll: true })
      return
    }

    const title = threadTitle(thread)
    if (document.activeElement === button) {
      const threads = visibleThreads.value
      const index = threads.findIndex(({ id }) => id === thread.id)
      deleteFocus = {
        button,
        neighbors: [threads[index + 1]?.id, threads[index - 1]?.id],
        wasActive: store.activeThreadId === thread.id,
      }
    }
    try {
      await store.deleteThread(thread.id)
      if (open.value && !store.getThread(thread.id)) deletedTitle.value = title
    } finally {
      await nextTick()
      deleteState.value = undefined
      deleteFocus = undefined
    }
  }

  async function importThread(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    input.value = ''
    if (!file || importing.value) return
    importing.value = true
    try {
      await store.importThreadJson(file)
      toast.add({ title: t('history.importSuccess'), color: 'success' })
      emit('thread-selected')
    } catch {
      toast.add({ title: t('history.importFailed'), color: 'error' })
    } finally {
      importing.value = false
    }
  }
</script>

<template>
  <DefineSidebar>
    <div class="flex h-full min-h-0 flex-col bg-[var(--ws-canvas)]">
      <div class="flex shrink-0 flex-col gap-2 p-3">
        <div class="flex h-7 items-center justify-between gap-2 px-1">
          <span class="font-[var(--ws-font-serif)] text-base font-semibold text-[var(--ws-ink)]">
            Deep Research
          </span>
          <UButton
            v-if="!inline"
            icon="i-lucide-panel-left-close"
            color="neutral"
            variant="ghost"
            size="xs"
            :aria-label="$t('workspace.topbar.toggleSidebar')"
            @click="open = false"
          />
        </div>
        <button
          ref="createButton"
          type="button"
          class="flex h-8 items-center justify-center gap-1.5 rounded-lg bg-[var(--ws-ink)] text-xs font-medium text-[var(--ws-ink-inverted)] transition-opacity hover:opacity-90 disabled:opacity-40"
          :disabled="!store.isHydrated"
          @click="emit('create-thread')"
        >
          <UIcon name="i-lucide-plus" class="size-3.5" />
          {{ $t('workspace.sidebar.newResearch') }}
        </button>
        <div class="flex items-center gap-1">
          <UInput
            ref="searchInput"
            v-model="filter"
            icon="i-lucide-search"
            size="xs"
            class="min-w-0 flex-1"
            :placeholder="$t('workspace.sidebar.searchPlaceholder')"
            :aria-label="$t('workspace.sidebar.searchPlaceholder')"
          />
          <input
            ref="fileInput"
            type="file"
            accept=".json,application/json"
            hidden
            @change="importThread"
          />
          <UButton
            icon="i-lucide-upload"
            color="neutral"
            variant="ghost"
            size="xs"
            square
            :loading="importing"
            :disabled="!store.isHydrated"
            :title="$t('history.import')"
            :aria-label="$t('history.import')"
            @click="fileInput?.click()"
          />
        </div>
      </div>

      <div role="status" aria-live="polite" aria-atomic="true" class="sr-only">
        <span v-if="armedId" :key="armedId">{{ $t('workspace.sidebar.confirmDeleteHint') }}</span>
        <span v-else-if="deletedTitle">{{
          $t('workspace.sidebar.threadDeleted', { title: deletedTitle })
        }}</span>
      </div>
      <nav
        ref="threadList"
        class="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
        :aria-label="$t('history.title')"
      >
        <template v-for="[group, threads] of groups" :key="group">
          <h2
            class="px-2 pt-3 pb-1 text-[11px] font-medium tracking-wide text-[var(--ws-ink-muted)]"
          >
            {{ $t(`workspace.sidebar.groups.${group}`) }}
          </h2>
          <ul>
            <li
              v-for="thread of threads"
              :key="thread.id"
              class="thread-row relative flex min-w-0 items-center gap-1 rounded-lg transition-colors hover:bg-[var(--ws-surface-subtle)]/60 focus-within:bg-[var(--ws-surface-subtle)]/60"
              :class="{
                'bg-[var(--ws-surface-subtle)]': thread.id === store.activeThreadId,
                'is-confirming': thread.id === armedId,
              }"
            >
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-left text-[13px]"
                :class="
                  thread.id === store.activeThreadId
                    ? 'text-[var(--ws-ink)]'
                    : 'text-[var(--ws-ink-secondary)]'
                "
                :aria-current="thread.id === store.activeThreadId ? 'true' : undefined"
                :data-thread-select="thread.id"
                :title="thread.title"
                @click="selectThread(thread.id)"
              >
                <span
                  class="size-1.5 shrink-0 rounded-full"
                  :class="statusColors[thread.status]"
                  :title="$t(`workspace.status.${thread.status}`)"
                >
                  <span class="sr-only">{{ $t(`workspace.status.${thread.status}`) }}</span>
                </span>
                <span class="truncate">{{
                  thread.title || $t('workspace.topbar.newThreadTitle')
                }}</span>
              </button>
              <span
                v-if="thread.reportVersionCount > 1"
                class="thread-versions hidden pr-2 font-mono text-[11px] text-[var(--ws-ink-muted)]"
              >
                v{{ thread.reportVersionCount }}
              </span>
              <div class="thread-actions flex shrink-0 items-center gap-0.5 pr-1">
                <UButton
                  icon="i-lucide-download"
                  size="xs"
                  variant="ghost"
                  color="neutral"
                  square
                  :aria-label="$t('history.export')"
                  :title="$t('history.export')"
                  @click="store.exportThreadJson(thread.id)"
                />
                <button
                  type="button"
                  class="thread-delete inline-flex max-w-[112px] touch-manipulation items-center justify-center gap-1 whitespace-nowrap rounded-full border text-xs font-semibold transition-colors duration-[140ms] ease-out focus-visible:outline-2 focus-visible:outline-[var(--ws-accent-run)] motion-reduce:transition-none"
                  :class="
                    thread.id === armedId
                      ? 'border-[var(--ws-accent-error)] bg-[var(--ws-accent-error-soft)] px-2 text-[var(--ws-ink)]'
                      : 'aspect-square border-transparent text-[var(--ws-ink-secondary)] hover:bg-[var(--ws-surface-hover)]'
                  "
                  :data-thread-delete="thread.id"
                  :aria-label="
                    $t(
                      thread.id === armedId
                        ? 'workspace.sidebar.confirmDeleteLabel'
                        : 'workspace.sidebar.deleteThread',
                      { title: threadTitle(thread) },
                    )
                  "
                  :aria-disabled="deleteState?.phase === 'deleting' || undefined"
                  @keydown="handleDeleteKeydown(thread.id, $event)"
                  @click="handleDelete(thread, $event)"
                >
                  <UIcon
                    name="i-lucide-trash-2"
                    class="size-3.5 shrink-0"
                    :class="thread.id === armedId && 'text-[var(--ws-accent-error)]'"
                    aria-hidden="true"
                  />
                  <span v-if="thread.id === armedId">{{
                    $t('workspace.sidebar.confirmDelete')
                  }}</span>
                </button>
              </div>
            </li>
          </ul>
        </template>
        <p
          v-if="store.isHydrated && !groups.length"
          class="py-10 text-center text-xs text-[var(--ws-ink-muted)]"
        >
          {{ $t('workspace.sidebar.empty') }}
        </p>
      </nav>

      <footer class="flex shrink-0 flex-col gap-1.5 border-t border-[var(--ws-border)] p-2.5">
        <div
          class="flex items-center justify-between gap-1 px-1.5 py-1 text-[11px] text-[var(--ws-ink-muted)]"
        >
          <button
            type="button"
            class="inline-flex items-center gap-1.5 hover:text-[var(--ws-ink)]"
            @click="openSettings"
          >
            <span
              class="size-1.5 shrink-0 rounded-full"
              :class="
                configStore.isServerMode
                  ? statusColors.completed
                  : needsConfig
                    ? statusColors.awaiting_user
                    : statusColors.idle
              "
            />
            {{
              $t(
                configStore.isServerMode
                  ? 'serverMode.title'
                  : needsConfig
                    ? 'workspace.sidebar.configRequired'
                    : 'workspace.sidebar.clientMode',
              )
            }}
          </button>
          <span class="font-mono">v{{ version }}</span>
        </div>
        <div class="flex items-center justify-between gap-1">
          <UButton
            icon="i-lucide-sliders-horizontal"
            size="xs"
            variant="ghost"
            color="neutral"
            @click="openSettings"
          >
            {{ $t('settings.title') }}
            <span
              v-if="needsConfig"
              class="size-1.5 shrink-0 rounded-full bg-[var(--ws-accent-pending)]"
            />
          </UButton>
          <div class="flex min-w-0 items-center gap-0.5">
            <LangSwitcher compact />
            <GitHubButton />
          </div>
        </div>
      </footer>
    </div>
  </DefineSidebar>

  <Transition
    v-if="inline"
    enter-active-class="transition-[width] duration-200 ease-out motion-reduce:transition-none"
    leave-active-class="transition-[width] duration-200 ease-out motion-reduce:transition-none"
    enter-from-class="!w-0"
    leave-to-class="!w-0"
  >
    <aside
      v-show="open"
      class="h-full w-64 shrink-0 overflow-hidden border-r border-[var(--ws-border)]"
    >
      <div class="h-full w-[255px]">
        <SidebarContent />
      </div>
    </aside>
  </Transition>
  <USlideover
    v-else
    v-model:open="open"
    side="left"
    title="Deep Research"
    :ui="{ content: 'max-w-[min(85vw,300px)] lg:max-w-[280px] bg-[var(--ws-canvas)]' }"
  >
    <template #content>
      <SidebarContent />
    </template>
  </USlideover>
</template>

<style scoped>
  .thread-delete {
    min-inline-size: 44px;
    block-size: 44px;
  }

  @media (hover: hover) and (pointer: fine) and (not (any-pointer: coarse)) {
    .thread-delete {
      min-inline-size: 28px;
      block-size: 28px;
    }

    .thread-row:not(:hover, :focus-within, .is-confirming) .thread-actions {
      position: absolute;
      inset-inline-end: 0;
      opacity: 0;
      pointer-events: none;
    }

    .thread-row:not(:hover, :focus-within, .is-confirming) .thread-versions {
      display: block;
    }
  }
</style>
