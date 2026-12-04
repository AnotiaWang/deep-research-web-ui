<template>
  <UApp :locale="uiLocale">
    <NuxtLayout>
      <NuxtPage />
    </NuxtLayout>
  </UApp>
</template>

<script setup lang="ts">
  import { en, ko, nl, zh_cn } from '@nuxt/ui/locale'

  const { locale } = useI18n()
  const uiLocales = { en, ko, nl, zh: zh_cn } as const
  const uiLocale = computed(() => uiLocales[locale.value as keyof typeof uiLocales] ?? en)

  useHead({
    htmlAttrs: {
      lang: () => uiLocale.value.code,
    },
    title: 'DeepFolio',
    meta: [{ name: 'description', content: 'DeepFolio — Open-source Deep Research Workbench' }],
    link: [
      { rel: 'icon', type: 'image/x-icon', href: '/favicon.ico' },
      { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg', sizes: 'any' },
      { rel: 'apple-touch-icon', sizes: '180x180', href: '/apple-touch-icon.png' },
    ],
    script: [
      // Anonymous analytics
      {
        defer: true,
        src: 'https://umami.ataw.top/script.js',
        'data-website-id': '8479d775-7ce4-4300-a8bb-6d83b2579e41',
        'data-tag': useRuntimeConfig().public.version,
      },
    ],
  })
</script>
