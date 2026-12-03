<script setup lang="ts">
  import { computed } from 'vue'
  import CitationBadges from './CitationBadges.vue'
  import type { GenUIProps } from './context'

  const props = defineProps<{ data: GenUIProps<'ProsCons'> }>()
  const { t } = useI18n()
  const groups = computed(() => [
    {
      label: props.data.prosLabel ?? t('workspace.genui.pros'),
      items: props.data.pros,
      color: 'text-[var(--ws-accent-verified)]',
      icon: 'i-lucide-circle-plus',
      itemIcon: 'i-lucide-check',
    },
    {
      label: props.data.consLabel ?? t('workspace.genui.cons'),
      items: props.data.cons,
      color: 'text-[var(--ws-accent-error)]',
      icon: 'i-lucide-circle-minus',
      itemIcon: 'i-lucide-x',
    },
  ])
</script>

<template>
  <section
    class="@container min-w-0 overflow-hidden rounded-xl border border-[var(--ws-border)] bg-[var(--ws-genui-card)]"
  >
    <header
      v-if="data.title || data.citations?.length"
      class="flex items-baseline justify-between gap-2 border-b border-[var(--ws-border)] px-4 py-3"
    >
      <h3 v-if="data.title" class="ws-genui-title wrap-anywhere">{{ data.title }}</h3>
      <CitationBadges :citations="data.citations" />
    </header>
    <div
      class="grid grid-cols-1 divide-y divide-[var(--ws-border)] @md:grid-cols-2 @md:divide-x @md:divide-y-0"
    >
      <div v-for="(group, index) in groups" :key="index" class="min-w-0 p-4">
        <h4
          class="mb-2.5 flex items-center gap-1.5 text-xs font-semibold wrap-anywhere"
          :class="group.color"
        >
          <UIcon :name="group.icon" class="size-3.5 shrink-0" aria-hidden="true" />
          {{ group.label }}
        </h4>
        <ul class="space-y-2.5">
          <li
            v-for="(item, itemIndex) in group.items"
            :key="itemIndex"
            class="flex items-start gap-1.5"
          >
            <UIcon
              :name="group.itemIcon"
              class="mt-0.5 size-3.5 shrink-0"
              :class="group.color"
              aria-hidden="true"
            />
            <div class="min-w-0 wrap-anywhere">
              <span class="text-[13.5px] font-medium text-[var(--ws-ink)]">{{ item.text }}</span>
              <CitationBadges :citations="item.citations" class="ml-1" />
              <p
                v-if="item.detail"
                class="mt-0.5 text-xs leading-relaxed text-[var(--ws-ink-secondary)]"
                >{{ item.detail }}</p
              >
            </div>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>
