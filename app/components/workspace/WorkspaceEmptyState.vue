<script setup lang="ts">
  const examples = ['homeHeating', 'hybridWork', 'cityTrees'] as const

  defineProps<{ isServerMode: boolean; isConfigValid: boolean }>()
  const emit = defineEmits<{
    'open-settings': []
    'pick-example': [text: string]
  }>()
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
    <div
      v-if="!isServerMode && !isConfigValid"
      class="mt-5 flex items-center justify-between gap-3 rounded-xl border border-[var(--ws-accent-pending)]/25 bg-[var(--ws-accent-pending-soft)] px-3.5 py-2.5 text-xs text-[var(--ws-ink)]"
    >
      <span>{{ $t('index.missingConfigDescription') }}</span>
      <UButton
        class="shrink-0"
        size="xs"
        color="neutral"
        variant="ghost"
        @click="emit('open-settings')"
      >
        {{ $t('workspace.empty.configureNow') }}
      </UButton>
    </div>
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
