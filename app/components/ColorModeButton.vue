<script setup lang="ts">
  const colorMode = useColorMode()
  const { t } = useI18n()
  const isDark = computed(() => !colorMode.unknown && colorMode.value === 'dark')

  const toggleColorMode = () => {
    colorMode.preference = isDark.value ? 'light' : 'dark'
  }

  const toggleLabel = computed(() =>
    isDark.value ? t('common.useLightTheme') : t('common.useDarkTheme'),
  )
</script>

<template>
  <UButton
    :icon="isDark ? 'i-lucide-sun' : 'i-lucide-moon'"
    color="neutral"
    variant="ghost"
    size="sm"
    square
    :ui="{ leadingIcon: 'size-[15px]' }"
    :aria-label="toggleLabel"
    :title="toggleLabel"
    @click="toggleColorMode"
  />
</template>
