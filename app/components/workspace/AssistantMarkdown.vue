<script setup lang="ts">
  import { splitMixedMarkdownAndSpecs } from '~~/shared/genui/index'
  import type { ResearchLearning } from '~~/shared/types/research-session'
  import GenUIRenderer from '~/components/genui/GenUIRenderer.vue'
  import {
    getCitationIndex,
    learningsSignature,
    renderSafeMarkdown,
    splitStreamingMarkdownBlocks,
  } from '~/utils/markdown'

  const props = defineProps<{
    markdown: string
    learnings: ReadonlyArray<ResearchLearning>
    citationSignature?: string
    streaming?: boolean
  }>()
  const emit = defineEmits<{ 'inspect-citation': [learningIndex: number] }>()
  const signature = computed(() => props.citationSignature ?? learningsSignature(props.learnings))
  const parsed = computed(() =>
    splitMixedMarkdownAndSpecs(props.markdown, { streaming: props.streaming }),
  )

  type ParsedBlocks = ReturnType<typeof splitStreamingMarkdownBlocks>
  type RenderedBlock = { id: number; html: string }
  type MarkdownSegmentCache = {
    parsed: ParsedBlocks
    cache: Map<string, string>
    blocks: RenderedBlock[]
  }
  type RenderedSegment =
    | (Extract<(typeof parsed.value)[number], { type: 'markdown' }> & {
        blocks: RenderedBlock[]
      })
    | Extract<(typeof parsed.value)[number], { type: 'spec' }>
  type RenderedState = {
    input: typeof parsed.value
    signature: string
    streaming: boolean
    markdownStates: Map<string, MarkdownSegmentCache>
    segments: RenderedSegment[]
  }

  const rendered = computed<RenderedState>((previous) => {
    const input = parsed.value
    const currentSignature = signature.value
    const streaming = Boolean(props.streaming)
    if (
      previous?.input === input &&
      previous.signature === currentSignature &&
      previous.streaming === streaming
    )
      return previous

    const reusable = previous?.signature === currentSignature ? previous.markdownStates : undefined
    const markdownStates = new Map<string, MarkdownSegmentCache>()
    const segments: RenderedSegment[] = input.map((segment, index) => {
      if (segment.type !== 'markdown') return segment

      const isTailSegment = streaming && index === input.length - 1
      const previousState = reusable?.get(segment.id)
      if (!isTailSegment && previousState?.parsed.source === segment.markdown) {
        markdownStates.set(segment.id, previousState)
        return { ...segment, blocks: previousState.blocks }
      }

      const nextParsed = splitStreamingMarkdownBlocks(
        segment.markdown,
        isTailSegment ? previousState?.parsed : undefined,
      )
      const blockCache =
        previousState && previousState.parsed.definitions === nextParsed.definitions
          ? previousState.cache
          : undefined
      const cache = new Map<string, string>()
      const blocks: RenderedBlock[] = []
      for (let blockIndex = 0; blockIndex < nextParsed.blocks.length; blockIndex++) {
        const { id, token } = nextParsed.blocks[blockIndex]!
        const tailBlock = isTailSegment && blockIndex === nextParsed.blocks.length - 1
        const key = `${token.type}:${token.raw}`
        const html =
          (!tailBlock ? (cache.get(key) ?? blockCache?.get(key)) : undefined) ??
          renderSafeMarkdown([token], props.learnings)
        if (!tailBlock) cache.set(key, html)
        blocks.push({ id, html })
      }
      const nextState: MarkdownSegmentCache = { parsed: nextParsed, cache, blocks }
      markdownStates.set(segment.id, nextState)
      return { ...segment, blocks }
    })

    return { input, signature: currentSignature, streaming, markdownStates, segments }
  })
  const segments = computed(() => rendered.value.segments)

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
        class="ws-prose-chat prose prose-sm my-2 max-w-none break-words text-[14.5px] leading-[1.7] text-[var(--ws-ink)] dark:prose-invert [&>:first-child>:first-child]:mt-0 [&>:last-child>:last-child]:mb-0"
        @click="onClick"
      >
        <div v-for="block in segment.blocks" :key="block.id" v-html="block.html" />
      </div>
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
