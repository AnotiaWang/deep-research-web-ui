<script setup lang="ts">
  import { splitMixedMarkdownAndSpecs } from '~~/shared/genui/index'
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import GenUIRenderer from '~/components/genui/GenUIRenderer.vue'
  import { getCitationIndex, renderSafeMarkdown } from '~/utils/markdown'

  const props = defineProps<{
    markdown: string
    learnings: ReadonlyArray<ResearchLearning>
    streaming?: boolean
  }>()
  const emit = defineEmits<{ 'inspect-citation': [learningIndex: number] }>()
  const segments = computed(() =>
    splitMixedMarkdownAndSpecs(props.markdown, { streaming: props.streaming }).map((segment) =>
      segment.type === 'markdown'
        ? { ...segment, html: renderSafeMarkdown(segment.markdown, props.learnings) }
        : segment,
    ),
  )

  function onClick(event: MouseEvent) {
    const index = getCitationIndex(event, props.learnings)
    if (index !== undefined) emit('inspect-citation', index)
  }
</script>

<template>
  <ClientOnly>
    <template v-for="segment in segments" :key="segment.id">
      <div
        v-if="segment.type === 'markdown'"
        class="ws-prose-chat prose prose-sm my-2 max-w-none break-words text-[14.5px] leading-[1.7] text-[var(--ws-ink)] dark:prose-invert"
        v-html="segment.html"
        @click="onClick"
      />
      <GenUIRenderer
        v-else
        :spec="segment.spec"
        :learnings="learnings"
        surface="chat"
        :streaming="streaming && !segment.closed"
        :pending="segment.pending"
        @inspect-citation="emit('inspect-citation', $event)"
      />
    </template>
  </ClientOnly>
</template>
