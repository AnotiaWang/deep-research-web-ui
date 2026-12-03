<script setup lang="ts">
  import type { PlanStep, PlanStepStatus } from '~~/shared/types/agent-thread'

  defineProps<{ steps: ReadonlyArray<PlanStep>; goal?: string; active?: boolean }>()
  const open = ref(true)
  const icons: Record<PlanStepStatus, { name: string; class: string }> = {
    pending: { name: 'i-lucide-circle', class: 'text-[var(--ws-ink-muted)]' },
    in_progress: {
      name: 'i-lucide-circle-dot',
      class: 'text-[var(--ws-accent-run)]',
    },
    completed: { name: 'i-lucide-check', class: 'text-[var(--ws-accent-verified)]' },
    skipped: { name: 'i-lucide-minus', class: 'text-[var(--ws-ink-muted)]' },
  }
</script>

<template>
  <div class="relative py-1">
    <UIcon
      name="i-lucide-list-checks"
      class="absolute -left-5 top-1.5 size-3.5 bg-[var(--ws-canvas)] text-[var(--ws-ink-muted)]"
    />
    <button
      type="button"
      class="flex items-center gap-1.5 text-xs font-medium text-[var(--ws-ink-secondary)] hover:text-[var(--ws-ink)]"
      :aria-expanded="open"
      @click="open = !open"
    >
      {{ $t('workspace.activity.planTitle') }}
      <UIcon
        name="i-lucide-chevron-right"
        class="size-3.5 transition-transform"
        :class="open && 'rotate-90'"
      />
    </button>
    <div v-if="open" class="mt-1">
      <p v-if="goal" class="mb-1 text-xs text-[var(--ws-ink-secondary)]">{{ goal }}</p>
      <ul>
        <li v-for="step in steps" :key="step.id" class="flex items-start gap-2 py-0.5 text-[13px]">
          <UIcon
            :name="
              active && step.status === 'in_progress'
                ? 'i-lucide-loader-circle'
                : icons[step.status].name
            "
            class="mt-0.5 size-3.5 shrink-0"
            :class="[
              icons[step.status].class,
              active && step.status === 'in_progress' && 'motion-safe:animate-spin',
            ]"
          />
          <div class="min-w-0 break-words">
            <span
              :class="
                step.status === 'completed' &&
                'text-[var(--ws-ink-secondary)] line-through decoration-current/40'
              "
              >{{ step.title }}</span
            >
            <p v-if="step.note" class="text-xs text-[var(--ws-ink-secondary)]">{{ step.note }}</p>
          </div>
        </li>
      </ul>
    </div>
  </div>
</template>
