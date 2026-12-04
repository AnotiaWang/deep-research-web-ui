<script setup lang="ts">
  const { locale: globalLocale, availableLocales, t, setLocale } = useI18n()

  const props = defineProps<{
    /** Override display locale */
    value?: Locale | ''
    /** If true, it will not change global locales */
    private?: boolean
    /** Allow clearing back to automatic / unset language selection */
    allowAuto?: boolean
    autoLabel?: string
    compact?: boolean
    disabled?: boolean
  }>()

  const emit = defineEmits<{
    (e: 'update', value: Locale | undefined): void
  }>()

  const localeOptions = computed(() => [
    ...(props.allowAuto ? [{ value: 'auto', label: props.autoLabel || 'Auto' }] : []),
    ...availableLocales.map((locale) => ({
      value: locale,
      label: t('language', {}, { locale }),
    })),
  ])

  const selectedValue = computed(() => {
    if (props.value) return props.value
    return props.allowAuto ? 'auto' : globalLocale.value
  })

  function changeLocale(l: string) {
    if (props.allowAuto && l === 'auto') {
      emit('update', undefined)
      return
    }
    const next = l as Locale
    emit('update', next)
    if (props.private) return
    setLocale(next)
  }
</script>

<template>
  <USelect
    icon="i-lucide-languages"
    :model-value="selectedValue"
    :items="localeOptions"
    :variant="compact ? 'ghost' : undefined"
    :size="compact ? 'xs' : undefined"
    :disabled="disabled"
    :aria-label="t('common.language')"
    :title="t('common.language')"
    @update:model-value="changeLocale(String($event))"
  />
</template>
