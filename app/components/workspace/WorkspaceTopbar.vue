<script setup lang="ts">
  import type { ThreadStatus } from '~~/shared/types/agent-thread'

  export type ArtifactTab = 'report' | 'graph' | 'sources'
  export type MobilePane = 'chat' | ArtifactTab

  const props = defineProps<{
    sidebarOpen: boolean
    threadTitle: string
    threadStatus: ThreadStatus
    activeTab: ArtifactTab
    mobilePane: MobilePane
    isMobile: boolean
    graphNodeCount: number
    sourceCount: number
    hasArtifacts: boolean
    reportCount: number
    reportVersion?: number
  }>()
  const emit = defineEmits<{
    'toggle-sidebar': []
    'update:activeTab': [tab: ArtifactTab]
    'update:mobilePane': [pane: MobilePane]
  }>()

  const tabs = [
    { id: 'chat', icon: 'i-lucide-message-square' },
    { id: 'report', icon: 'i-lucide-file-text' },
    { id: 'graph', icon: 'i-lucide-git-branch' },
    { id: 'sources', icon: 'i-lucide-globe' },
  ] as const
  const statusColors: Record<ThreadStatus, string> = {
    idle: 'bg-[var(--ws-border-strong)]',
    running: 'bg-[var(--ws-accent-run)] ws-dot-pulse',
    awaiting_user: 'bg-[var(--ws-accent-pending)]',
    interrupted: 'bg-[var(--ws-accent-pending)]',
    completed: 'bg-[var(--ws-accent-verified)]',
    error: 'bg-[var(--ws-accent-error)]',
  }
  const visibleTabs = computed(() => (props.isMobile ? tabs : tabs.slice(1)))
  const { t } = useI18n()
  const reportBadgeLabel = computed(() =>
    props.reportCount > 1 && props.reportVersion !== undefined
      ? t('workspace.topbar.reportVersion', { version: props.reportVersion })
      : t('workspace.topbar.reportReady'),
  )
  const activePane = computed(() => {
    const pane = props.isMobile ? props.mobilePane : props.activeTab
    return pane === 'report' && !props.hasArtifacts ? undefined : pane
  })

  function selectPane(pane: MobilePane) {
    if (pane !== 'chat') emit('update:activeTab', pane)
    if (props.isMobile) emit('update:mobilePane', pane)
  }
</script>

<template>
  <header
    class="flex h-[44px] shrink-0 select-none items-center justify-between gap-3 border-b border-[var(--ws-border)] bg-[var(--ws-canvas)] px-3"
  >
    <div class="flex min-w-0 flex-1 items-center gap-2">
      <UButton
        icon="i-lucide-panel-left"
        variant="ghost"
        color="neutral"
        size="xs"
        square
        :ui="{ leadingIcon: 'size-4' }"
        :aria-label="$t('workspace.topbar.toggleSidebar')"
        :aria-expanded="sidebarOpen"
        @click="emit('toggle-sidebar')"
      />
      <span
        class="size-2 shrink-0 rounded-full"
        :class="statusColors[threadStatus]"
        :title="$t(`workspace.status.${threadStatus}`)"
      >
        <span class="sr-only">{{ $t(`workspace.status.${threadStatus}`) }}</span>
      </span>
      <h1 class="truncate text-[13px] font-medium text-[var(--ws-ink)]" :title="threadTitle">
        {{ threadTitle || $t('workspace.topbar.newThreadTitle') }}
      </h1>
    </div>
    <div class="flex shrink-0 items-center gap-2">
      <div
        class="inline-flex items-center rounded-lg border border-[var(--ws-border)] bg-[var(--ws-surface-subtle)] p-0.5"
      >
        <button
          v-for="tab in visibleTabs"
          :key="tab.id"
          type="button"
          class="inline-flex h-[26px] items-center gap-1.5 rounded-[6px] px-2.5 text-xs font-medium transition-colors"
          :class="
            activePane === tab.id
              ? 'bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-[0_1px_2px_rgba(0,0,0,0.06)]'
              : 'text-[var(--ws-ink-secondary)] hover:text-[var(--ws-ink)]'
          "
          :aria-pressed="activePane === tab.id"
          :aria-label="
            [
              $t(`workspace.tabs.${tab.id}`),
              tab.id === 'report' && isMobile && reportCount ? reportBadgeLabel : '',
            ]
              .filter(Boolean)
              .join(' · ')
          "
          @click="selectPane(tab.id)"
        >
          <UIcon :name="tab.icon" class="size-3.5 shrink-0" />
          <span :class="activePane !== tab.id && 'max-[419px]:hidden'">
            {{ $t(`workspace.tabs.${tab.id}`) }}
          </span>
          <span
            v-if="tab.id === 'report' && isMobile && reportCount"
            :title="reportBadgeLabel"
            class="inline-flex shrink-0 items-center rounded bg-[var(--ws-surface-subtle)] px-0.5 text-[10px] font-medium text-[var(--ws-accent-verified)] tabular-nums"
            aria-hidden="true"
          >
            <template v-if="reportCount > 1 && reportVersion !== undefined"
              >v{{ reportVersion }}</template
            >
            <UIcon v-else name="i-lucide-check" class="size-3" />
          </span>
          <span
            v-if="
              (tab.id === 'graph' && graphNodeCount > 1) ||
              (tab.id === 'sources' && sourceCount > 0)
            "
            class="text-[11px] tabular-nums text-[var(--ws-ink-muted)] max-[419px]:hidden"
          >
            {{ tab.id === 'graph' ? graphNodeCount : sourceCount }}
          </span>
        </button>
      </div>
      <ColorModeButton />
    </div>
  </header>
</template>
