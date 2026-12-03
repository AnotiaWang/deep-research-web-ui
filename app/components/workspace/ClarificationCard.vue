<script setup lang="ts">
  import type { ClarificationQuestion } from '~~/shared/types/agent-thread'
  import type { ClarificationAnswerPayload } from '~/composables/useAgentHarness'

  const props = defineProps<{
    requestId: string
    questions: ReadonlyArray<ClarificationQuestion>
    intro?: string
    answered?: boolean
    submittedAnswers?: ClarificationAnswerPayload['answers']
    skipped?: boolean
    disabled?: boolean
  }>()
  const emit = defineEmits<{ submit: [payload: ClarificationAnswerPayload] }>()
  const draft = ref(new Map<string, { options: string[]; text: string }>())
  const lastSubmission = shallowRef<ClarificationAnswerPayload>()
  const summaryOpen = ref(false)
  watch(
    () => props.requestId,
    () => {
      draft.value.clear()
      lastSubmission.value = undefined
      summaryOpen.value = false
    },
  )

  const answers = computed(() =>
    props.questions.map((question) => {
      const value = draft.value.get(question.id)
      return {
        questionId: question.id,
        selectedOptions: value?.options ?? [],
        customText: value?.text.trim() ?? '',
      }
    }),
  )
  const hasAnswer = computed(() =>
    answers.value.some(({ selectedOptions, customText }) => selectedOptions.length || customText),
  )
  const summary = computed(() => props.submittedAnswers ?? lastSubmission.value?.answers ?? [])
  const wasSkipped = computed(() =>
    props.submittedAnswers === undefined ? lastSubmission.value?.skipped : props.skipped,
  )

  function select(question: ClarificationQuestion, option: string) {
    const value = draft.value.get(question.id) ?? { options: [], text: '' }
    const options = value.options.includes(option)
      ? value.options.filter((item) => item !== option)
      : question.kind === 'multi'
        ? [...value.options, option]
        : [option]
    draft.value.set(question.id, { ...value, options })
  }

  function setText(questionId: string, event: Event) {
    const text = (event.target as HTMLInputElement).value
    draft.value.set(questionId, { options: draft.value.get(questionId)?.options ?? [], text })
  }

  function submit(skipped = false) {
    if (props.disabled || (!skipped && !hasAnswer.value)) return
    const payload = {
      requestId: props.requestId,
      answers: skipped ? [] : answers.value,
      ...(skipped && { skipped }),
    }
    lastSubmission.value = payload
    emit('submit', payload)
  }
</script>

<template>
  <div
    v-if="answered"
    class="my-2 rounded-lg border border-[var(--ws-border)] bg-[var(--ws-surface-subtle)]/60 px-3.5 py-2.5 text-xs text-[var(--ws-ink-secondary)]"
  >
    <button
      type="button"
      class="flex items-center gap-2 font-medium disabled:cursor-default"
      :disabled="!summary.length"
      :aria-expanded="summaryOpen"
      @click="summaryOpen = !summaryOpen"
    >
      <UIcon name="i-lucide-check" class="size-3.5 text-[var(--ws-accent-verified)]" />
      {{ $t(wasSkipped ? 'workspace.clarification.skipped' : 'workspace.clarification.answered') }}
      <UIcon
        v-if="summary.length"
        name="i-lucide-chevron-right"
        class="size-3.5 transition-transform"
        :class="summaryOpen && 'rotate-90'"
      />
    </button>
    <dl v-if="summaryOpen" class="mt-2 space-y-1 pl-5">
      <template v-for="answer in summary" :key="answer.questionId">
        <div v-if="answer.selectedOptions.length || answer.customText">
          <dt class="font-medium">{{
            questions.find(({ id }) => id === answer.questionId)?.question
          }}</dt>
          <dd class="break-words">{{
            [...answer.selectedOptions, answer.customText].filter(Boolean).join(' · ')
          }}</dd>
        </div>
      </template>
    </dl>
  </div>

  <form
    v-else
    class="my-3 space-y-4 rounded-xl border border-[var(--ws-border-strong)] bg-[var(--ws-surface)] p-4"
    @submit.prevent="submit()"
  >
    <div class="flex items-center gap-2 text-xs font-medium text-[var(--ws-ink)]">
      <span class="size-2 rounded-full bg-[var(--ws-accent-pending)]" />
      {{ $t('workspace.clarification.title') }}
    </div>
    <p v-if="intro" class="text-xs text-[var(--ws-ink-secondary)]">{{ intro }}</p>
    <fieldset v-for="question in questions" :key="question.id" :disabled="disabled">
      <legend class="mb-2 text-[13.5px] font-medium text-[var(--ws-ink)]">{{
        question.question
      }}</legend>
      <div
        v-if="question.kind !== 'text' && question.options?.length"
        class="flex flex-wrap gap-1.5"
      >
        <button
          v-for="option in question.options"
          :key="option"
          type="button"
          class="inline-flex items-center gap-1.5 border px-3 py-1.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-[var(--ws-accent-run)] disabled:opacity-50"
          :class="[
            question.kind === 'multi' ? 'rounded-md' : 'rounded-full',
            draft.get(question.id)?.options.includes(option)
              ? 'border-transparent bg-[var(--ws-ink)] font-medium text-[var(--ws-ink-inverted)]'
              : 'border-transparent bg-[var(--ws-surface-subtle)] text-[var(--ws-ink-secondary)] hover:border-[var(--ws-border-strong)] hover:text-[var(--ws-ink)]',
          ]"
          :aria-pressed="draft.get(question.id)?.options.includes(option) ?? false"
          @click="select(question, option)"
        >
          <UIcon
            :name="
              question.kind === 'multi'
                ? draft.get(question.id)?.options.includes(option)
                  ? 'i-lucide-square-check'
                  : 'i-lucide-square'
                : draft.get(question.id)?.options.includes(option)
                  ? 'i-lucide-circle-dot'
                  : 'i-lucide-circle'
            "
            class="size-3.5 shrink-0"
            aria-hidden="true"
          />
          {{ option }}
        </button>
      </div>
      <input
        v-if="question.kind === 'text' || question.allowCustom !== false"
        :value="draft.get(question.id)?.text ?? ''"
        :placeholder="$t('workspace.clarification.customPlaceholder')"
        :aria-label="question.question"
        class="mt-2 h-8 w-full rounded-lg border border-[var(--ws-border)] bg-[var(--ws-canvas)] px-3 text-xs focus:border-[var(--ws-ink)]/40 focus:outline-none disabled:opacity-50"
        @input="setText(question.id, $event)"
      />
    </fieldset>
    <div class="flex items-center justify-end gap-2 border-t border-[var(--ws-border)] pt-2">
      <UButton
        type="button"
        variant="ghost"
        color="neutral"
        size="xs"
        :disabled="disabled"
        @click="submit(true)"
      >
        {{ $t('workspace.clarification.skip') }}
      </UButton>
      <UButton
        type="submit"
        color="primary"
        size="xs"
        icon="i-lucide-arrow-right"
        :disabled="disabled || !hasAnswer"
      >
        {{ $t('workspace.clarification.confirm') }}
      </UButton>
    </div>
  </form>
</template>
