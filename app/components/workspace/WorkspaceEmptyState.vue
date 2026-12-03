<script setup lang="ts">
  import type { ConfigManagerSection } from '~/stores/config'

  const examples = ['homeHeating', 'hybridWork', 'cityTrees'] as const

  defineProps<{ isServerMode: boolean; isConfigValid: boolean }>()
  const emit = defineEmits<{
    'open-settings': []
    'pick-example': [text: string]
  }>()

  const config = useConfigStore()
  const setupSteps = computed(
    () =>
      [
        {
          section: 'ai',
          label: 'workspace.empty.readiness.configureAi',
          ready: config.isAiConfigValid,
        },
        {
          section: 'web-search',
          label: 'workspace.empty.readiness.configureSearch',
          ready: config.isWebSearchConfigValid,
        },
      ] as const,
  )

  function openSettings(section: ConfigManagerSection) {
    config.configManagerSection = section
    emit('open-settings')
  }
</script>

<template>
  <div class="mx-auto flex max-w-[640px] flex-col pb-2">
    <h2
      class="ws-font-serif text-[28px] font-semibold tracking-[-0.02em] text-[var(--ws-ink)] sm:text-[32px]"
    >
      {{ $t('workspace.empty.heading') }}
    </h2>
    <p class="mt-2 text-sm leading-relaxed text-[var(--ws-ink-secondary)]">
      {{ $t('workspace.empty.subtitle') }}
    </p>
    <p
      v-if="isServerMode"
      class="mt-5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl bg-[var(--ws-surface-subtle)] px-3.5 py-2.5 text-xs text-[var(--ws-ink-secondary)]"
    >
      <span>
        {{
          $t('workspace.empty.hosted.summary', {
            model: config.config.ai.model,
            searchProvider: config.config.webSearch.provider,
          })
        }}
      </span>
      <span aria-hidden="true">·</span>
      <span role="status">{{ $t(`workspace.empty.hosted.${config.serverAccessStatus}`) }}</span>
    </p>
    <section
      v-else-if="!isConfigValid"
      class="mt-5 rounded-xl bg-[var(--ws-surface-subtle)] px-3.5 py-2.5 text-sm text-[var(--ws-ink)]"
    >
      <h3 class="font-medium">{{ $t('workspace.empty.readiness.title') }}</h3>
      <ol class="mt-2 grid gap-2 sm:grid-cols-2">
        <li v-for="(step, index) in setupSteps" :key="step.section">
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-lg border px-2.5 py-2 text-start text-xs focus-visible:outline-2"
            :class="
              step.ready
                ? 'border-transparent bg-[var(--ws-surface)] text-[var(--ws-ink-secondary)]'
                : 'border-[var(--ws-accent-pending)]/30 bg-[var(--ws-accent-pending-soft)]'
            "
            @click="openSettings(step.section)"
          >
            <UIcon v-if="step.ready" name="i-lucide-check" class="size-4 shrink-0 text-success" />
            <span v-else class="shrink-0" aria-hidden="true">{{ index === 0 ? '①' : '②' }}</span>
            <span>{{ $t(step.label) }}</span>
            <span class="sr-only">
              {{ $t(step.ready ? 'settings.readiness.ready' : 'settings.readiness.incomplete') }}
            </span>
          </button>
        </li>
      </ol>
    </section>
    <div class="mt-6 flex flex-wrap gap-2">
      <button
        v-for="example in examples"
        :key="example"
        type="button"
        class="rounded-full border border-[var(--ws-border-strong)] bg-[var(--ws-surface)] px-3 py-1.5 text-xs text-[var(--ws-ink-secondary)] transition-colors hover:border-[var(--ws-ink)]/30 hover:text-[var(--ws-ink)]"
        @click="emit('pick-example', $t(`researchTopic.examples.${example}.prompt`))"
      >
        {{ $t(`researchTopic.examples.${example}.label`) }}
      </button>
    </div>
  </div>
</template>
