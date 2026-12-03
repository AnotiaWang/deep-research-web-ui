<script setup lang="ts">
  import { useTextareaAutosize } from '@vueuse/core'
  import SteeringQueueBar from './SteeringQueueBar.vue'
  import {
    AGENT_BUDGET_PRESETS,
    type AgentBudgetPreset,
    type QueuedSteeringMessage,
    type ResearchThread,
    type ThreadStatus,
  } from '~~/shared/types/agent-thread'

  export interface ComposerBudgetUsage {
    usedSearches: number
    maxSearches: number
    usedReads: number
    maxReads: number
    verifiedLearnings: number
  }

  const modelValue = defineModel<string>({ default: '' })
  const props = defineProps<{
    threadStatus: ThreadStatus
    steeringQueue: ReadonlyArray<QueuedSteeringMessage>
    settings: ResearchThread['settings']
    budgetUsage: ComposerBudgetUsage
    hasStarted: boolean
    disabled?: boolean
    remoteRunning?: boolean
    stopPending?: boolean
    showResume?: boolean
  }>()
  const emit = defineEmits<{
    send: [text: string]
    stop: []
    resume: []
    'interrupt-and-steer': [queueItemId?: string]
    'edit-queue-item': [payload: { id: string; content: string }]
    'remove-queue-item': [id: string]
    'update-settings': [settings: ResearchThread['settings']]
  }>()
  const { t } = useI18n()
  const textarea = useTemplateRef<HTMLTextAreaElement>('textarea')
  const budgetOpen = ref(false)
  const customOpen = ref(false)
  const maxSearches = ref<number | ''>(props.settings.maxSearches)
  const maxReads = ref<number | ''>(props.settings.maxReads)
  const running = computed(() => props.threadStatus === 'running')
  const inputDisabled = computed(() => props.disabled || props.remoteRunning)
  const searchesExhausted = computed(
    () =>
      props.budgetUsage.maxSearches > 0 &&
      props.budgetUsage.usedSearches >= props.budgetUsage.maxSearches,
  )
  const readsExhausted = computed(
    () =>
      props.budgetUsage.maxReads > 0 && props.budgetUsage.usedReads >= props.budgetUsage.maxReads,
  )
  const budgetUsageLabel = computed(() =>
    t('workspace.composer.budgetUsage', {
      usedS: props.budgetUsage.usedSearches,
      maxS: props.budgetUsage.maxSearches,
      usedR: props.budgetUsage.usedReads,
      maxR: props.budgetUsage.maxReads,
      evidence: props.budgetUsage.verifiedLearnings,
    }),
  )
  const text = computed(() => modelValue.value.trim())
  const placeholder = computed(() => {
    if (running.value) return t('workspace.composer.placeholderRunning')
    if (props.threadStatus === 'awaiting_user')
      return t('workspace.composer.placeholderClarification')
    return t(
      props.hasStarted
        ? 'workspace.composer.placeholderDone'
        : 'workspace.composer.placeholderIdle',
    )
  })
  const { triggerResize } = useTextareaAutosize({ element: textarea, input: modelValue })
  watch(placeholder, triggerResize, { flush: 'post' })

  const presets = Object.keys(AGENT_BUDGET_PRESETS) as Exclude<AgentBudgetPreset, 'custom'>[]
  const budgetOption =
    'group flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors'
  const selectedOption =
    'bg-[var(--ws-surface-subtle)] ring-1 ring-inset ring-[var(--ws-border-strong)]'
  const unselectedOption = 'hover:bg-[var(--ws-surface-subtle)]/65'
  const budgetLabel = 'text-[13px] font-medium leading-tight text-[var(--ws-ink)]'
  const budgetQuota =
    'shrink-0 whitespace-nowrap font-mono text-[11px] tabular-nums text-[var(--ws-ink-muted)]'
  const budgetInput =
    'mt-auto h-8 w-full rounded-md border border-[var(--ws-border-strong)] bg-[var(--ws-surface)] px-2.5 font-mono text-xs tabular-nums'
  const customPanelId = useId()
  const customValid = computed(
    () =>
      typeof maxSearches.value === 'number' &&
      Number.isInteger(maxSearches.value) &&
      maxSearches.value >= 1 &&
      maxSearches.value <= 30 &&
      typeof maxReads.value === 'number' &&
      Number.isInteger(maxReads.value) &&
      maxReads.value >= 0 &&
      maxReads.value <= 16,
  )

  function updateBudgetOpen(open: boolean) {
    budgetOpen.value = open
    if (open) {
      maxSearches.value = props.settings.maxSearches
      maxReads.value = props.settings.maxReads
      customOpen.value = props.settings.preset === 'custom'
    }
  }

  function choosePreset(preset: Exclude<AgentBudgetPreset, 'custom'>) {
    emit('update-settings', { ...props.settings, preset, ...AGENT_BUDGET_PRESETS[preset] })
    budgetOpen.value = false
  }

  function applyCustom() {
    if (!customValid.value || props.disabled) return
    emit('update-settings', {
      ...props.settings,
      preset: 'custom',
      maxSearches: Number(maxSearches.value),
      maxReads: Number(maxReads.value),
    })
    budgetOpen.value = false
  }

  function submit() {
    if (!inputDisabled.value && text.value) emit('send', text.value)
  }

  function handleEnter(event: KeyboardEvent) {
    if (event.shiftKey || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    if (!event.repeat) submit()
  }

  defineExpose({ focus: () => textarea.value?.focus() })
</script>

<template>
  <div
    class="pointer-events-none sticky bottom-0 z-20 bg-gradient-to-t from-[var(--ws-canvas)] via-[var(--ws-canvas)]/95 to-transparent px-4 pt-6 pb-4 sm:px-8"
  >
    <div
      class="pointer-events-auto mx-auto max-w-[680px] overflow-hidden rounded-2xl border border-[var(--ws-border-strong)] bg-[var(--ws-surface)] shadow-[0_2px_12px_rgba(0,0,0,0.04)] transition-colors focus-within:border-[var(--ws-ink)]/35 dark:shadow-[0_2px_16px_rgba(0,0,0,0.32)]"
    >
      <SteeringQueueBar
        :steering-queue="steeringQueue"
        :disabled="inputDisabled"
        @interrupt-and-steer="emit('interrupt-and-steer', $event)"
        @edit-queue-item="emit('edit-queue-item', $event)"
        @remove-queue-item="emit('remove-queue-item', $event)"
      />
      <textarea
        ref="textarea"
        v-model="modelValue"
        rows="1"
        :placeholder="placeholder"
        :aria-label="placeholder"
        :disabled="inputDisabled"
        class="block max-h-[160px] w-full resize-none overflow-y-auto bg-transparent px-4 pt-3 pb-1.5 text-[14.5px] leading-relaxed text-[var(--ws-ink)] placeholder:text-[var(--ws-ink-secondary)] placeholder:opacity-100 focus:outline-none"
        @keydown.enter="handleEnter"
      />
      <div class="flex items-center justify-between gap-2 px-3 pt-1 pb-2.5">
        <div class="flex min-w-0 flex-wrap items-center gap-1 sm:gap-2">
          <UButton
            v-if="showResume"
            icon="i-lucide-play"
            size="xs"
            color="neutral"
            variant="ghost"
            :disabled="disabled"
            @click="emit('resume')"
          >
            {{ $t('workspace.checkpoint.resume') }}
          </UButton>
          <UPopover
            :open="budgetOpen"
            :content="{ align: 'start', sideOffset: 8 }"
            @update:open="updateBudgetOpen"
          >
            <button
              type="button"
              class="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs text-[var(--ws-ink-secondary)] hover:bg-[var(--ws-surface-subtle)] disabled:opacity-40"
              :aria-label="$t('workspace.composer.budgetLabel')"
              :disabled="disabled || running"
            >
              <UIcon name="i-lucide-gauge" class="size-3.5" />
              {{
                settings.preset === 'custom'
                  ? $t('workspace.composer.custom')
                  : $t(`researchTopic.presets.${settings.preset}.label`)
              }}
            </button>
            <template #content>
              <div class="w-[min(308px,calc(100vw-2rem))] p-2">
                <p class="px-2.5 pt-1 pb-2 text-xs font-medium text-[var(--ws-ink-secondary)]">
                  {{ $t('workspace.composer.budgetLabel') }}
                </p>
                <div class="space-y-0.5">
                  <button
                    v-for="preset in presets"
                    :key="preset"
                    type="button"
                    :class="[
                      budgetOption,
                      preset === settings.preset ? selectedOption : unselectedOption,
                    ]"
                    :aria-pressed="preset === settings.preset"
                    @click="choosePreset(preset)"
                  >
                    <span class="min-w-0 flex-1">
                      <span class="flex items-baseline justify-between gap-2">
                        <span :class="budgetLabel">{{
                          $t(`researchTopic.presets.${preset}.label`)
                        }}</span>
                        <span :class="budgetQuota">{{
                          $t('workspace.composer.presetBudget', AGENT_BUDGET_PRESETS[preset])
                        }}</span>
                      </span>
                      <span
                        class="mt-0.5 -me-[26px] block text-[11.5px] leading-snug text-[var(--ws-ink-secondary)] max-[350px]:tracking-tight"
                        >{{ $t(`workspace.composer.presetHints.${preset}`) }}</span
                      >
                    </span>
                    <span
                      class="mt-0.5 flex size-4 shrink-0 items-center justify-center"
                      aria-hidden="true"
                    >
                      <UIcon
                        v-if="preset === settings.preset"
                        name="i-lucide-check"
                        class="size-3.5 text-[var(--ws-ink)]"
                      />
                    </span>
                  </button>
                </div>
                <div class="mt-1.5 border-t border-[var(--ws-border)] pt-1.5">
                  <button
                    type="button"
                    :class="[
                      budgetOption,
                      settings.preset === 'custom' ? selectedOption : unselectedOption,
                    ]"
                    :aria-expanded="customOpen"
                    :aria-controls="customOpen ? customPanelId : undefined"
                    @click="customOpen = !customOpen"
                  >
                    <span class="flex min-w-0 flex-1 items-baseline justify-between gap-2">
                      <span
                        class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap"
                        :class="budgetLabel"
                      >
                        <UIcon
                          name="i-lucide-chevron-right"
                          class="size-3.5 shrink-0 transition-transform motion-reduce:transition-none"
                          :class="customOpen && 'rotate-90'"
                          aria-hidden="true"
                        />
                        {{ $t('workspace.composer.custom') }}
                      </span>
                      <span
                        v-if="settings.preset === 'custom'"
                        class="max-[350px]:text-[10px] max-[350px]:tracking-tight"
                        :class="budgetQuota"
                        >{{
                          $t('workspace.composer.presetBudget', {
                            maxSearches: settings.maxSearches,
                            maxReads: settings.maxReads,
                          })
                        }}</span
                      >
                    </span>
                    <span
                      class="mt-0.5 flex size-4 shrink-0 items-center justify-center"
                      aria-hidden="true"
                    >
                      <UIcon
                        v-if="settings.preset === 'custom'"
                        name="i-lucide-check"
                        class="size-3.5 text-[var(--ws-ink)]"
                      />
                    </span>
                  </button>
                  <form
                    v-if="customOpen"
                    :id="customPanelId"
                    class="mt-1.5 grid grid-cols-2 gap-2.5 rounded-lg border border-[var(--ws-border)] bg-[var(--ws-surface-subtle)]/55 p-2.5"
                    @submit.prevent="applyCustom"
                  >
                    <label
                      class="flex min-w-0 flex-col gap-1 text-[11px] text-[var(--ws-ink-secondary)]"
                    >
                      <span class="flex items-baseline justify-between gap-1">
                        {{ $t('workspace.composer.maxSearches') }}
                        <span class="shrink-0 font-mono text-[10px] text-[var(--ws-ink-muted)]"
                          >1–30</span
                        >
                      </span>
                      <input
                        v-model.number="maxSearches"
                        type="number"
                        min="1"
                        max="30"
                        required
                        :class="budgetInput"
                      />
                    </label>
                    <label
                      class="flex min-w-0 flex-col gap-1 text-[11px] text-[var(--ws-ink-secondary)]"
                    >
                      <span class="flex items-baseline justify-between gap-1">
                        {{ $t('workspace.composer.maxReads') }}
                        <span class="shrink-0 font-mono text-[10px] text-[var(--ws-ink-muted)]"
                          >0–16</span
                        >
                      </span>
                      <input
                        v-model.number="maxReads"
                        type="number"
                        min="0"
                        max="16"
                        required
                        :class="budgetInput"
                      />
                    </label>
                    <UButton
                      type="submit"
                      color="primary"
                      size="xs"
                      class="col-span-2 justify-self-end"
                      :disabled="!customValid || disabled"
                      >{{ $t('settings.save') }}</UButton
                    >
                  </form>
                </div>
              </div>
            </template>
          </UPopover>
          <span
            v-if="hasStarted"
            class="min-w-0 font-mono text-[11px] tabular-nums text-[var(--ws-ink-muted)]"
            :title="
              searchesExhausted || readsExhausted
                ? `${budgetUsageLabel} · ${$t('workspace.composer.budgetExhausted')}`
                : budgetUsageLabel
            "
          >
            <span class="sr-only">
              {{ budgetUsageLabel }}
              <template v-if="searchesExhausted || readsExhausted">
                · {{ $t('workspace.composer.budgetExhausted') }}
              </template>
            </span>
            <span
              aria-hidden="true"
              class="hidden truncate sm:block"
              :class="(searchesExhausted || readsExhausted) && 'text-[var(--ws-accent-pending)]'"
              >{{ budgetUsageLabel }}</span
            >
            <span aria-hidden="true" class="flex flex-wrap gap-x-1.5 sm:hidden">
              <span :class="searchesExhausted && 'text-[var(--ws-accent-pending)]'">
                S {{ budgetUsage.usedSearches }}/{{ budgetUsage.maxSearches }}
              </span>
              <span :class="readsExhausted && 'text-[var(--ws-accent-pending)]'">
                R {{ budgetUsage.usedReads }}/{{ budgetUsage.maxReads }}
              </span>
            </span>
          </span>
        </div>
        <div class="flex shrink-0 items-center gap-1.5">
          <button
            v-if="running && text && !remoteRunning"
            type="button"
            class="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--ws-ink)] px-2.5 text-xs font-medium text-[var(--ws-ink-inverted)] disabled:opacity-30"
            :disabled="disabled"
            @click="submit"
          >
            <UIcon name="i-lucide-list-plus" class="size-3.5" />
            {{ $t('workspace.composer.queue') }}
          </button>
          <button
            v-if="running"
            type="button"
            class="inline-flex h-7 items-center justify-center gap-1.5 rounded-lg border border-[var(--ws-border-strong)] text-xs text-[var(--ws-ink)] hover:bg-[var(--ws-surface-subtle)]"
            :class="text && !remoteRunning ? 'w-7' : 'px-2.5'"
            :aria-label="
              $t(stopPending ? 'workspace.remoteRun.stopPending' : 'workspace.composer.stop')
            "
            :aria-busy="stopPending"
            :disabled="disabled || stopPending"
            @click="emit('stop')"
          >
            <UIcon
              :name="stopPending ? 'i-lucide-loader-circle' : 'i-lucide-square'"
              class="size-3.5"
              :class="stopPending && 'motion-safe:animate-spin'"
            />
            <span v-if="!text || remoteRunning">{{ $t('workspace.composer.stop') }}</span>
          </button>
          <button
            v-else
            type="button"
            class="flex size-7 items-center justify-center rounded-lg bg-[var(--ws-ink)] text-[var(--ws-ink-inverted)] transition-opacity disabled:opacity-30"
            :aria-label="$t('workspace.composer.send')"
            :disabled="disabled || !text"
            @click="submit"
          >
            <UIcon name="i-lucide-arrow-up" class="size-4" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
