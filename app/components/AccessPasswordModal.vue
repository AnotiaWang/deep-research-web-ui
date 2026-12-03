<script setup lang="ts">
  const { password, promptOpen, checkAccess } = useAccessPassword()
  const { serverAccessStatus } = storeToRefs(useConfigStore())
  const { t } = useI18n()
  const toast = useToast()

  const candidate = ref('')
  const checking = ref(false)
  const error = ref('')

  async function submit() {
    if (!candidate.value || checking.value) return
    checking.value = true
    error.value = ''
    const submittedPassword = candidate.value
    try {
      const status = await checkAccess(submittedPassword)
      if (!status.authorized) {
        error.value = t('accessPassword.invalid')
        return
      }
      password.value = submittedPassword
      serverAccessStatus.value = status.required ? 'unlocked' : 'notRequired'
      promptOpen.value = false
      toast.add({ title: t('accessPassword.success'), color: 'success' })
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      checking.value = false
    }
  }

  watch(
    promptOpen,
    (open) => {
      if (!open) return
      serverAccessStatus.value = 'locked'
      candidate.value = password.value
      error.value = ''
    },
    { immediate: true, flush: 'sync' },
  )

  onMounted(async () => {
    if (promptOpen.value) return
    serverAccessStatus.value = 'checking'
    try {
      const status = await checkAccess()
      // A newer 401 or password submission may have already changed the status.
      if (serverAccessStatus.value !== 'checking') return
      if (!status.authorized) promptOpen.value = true
      else serverAccessStatus.value = status.required ? 'unlocked' : 'notRequired'
    } catch {
      if (serverAccessStatus.value === 'checking') serverAccessStatus.value = 'unknown'
    }
  })
</script>

<template>
  <UModal
    v-model:open="promptOpen"
    :dismissible="false"
    :close="false"
    :title="$t('accessPassword.title')"
    :description="$t('accessPassword.description')"
  >
    <template #body>
      <form class="flex flex-col gap-y-3" @submit.prevent="submit">
        <UFormField :label="$t('accessPassword.label')" :error="error || undefined">
          <PasswordInput
            v-model="candidate"
            class="w-full"
            autofocus
            :disabled="checking"
            :placeholder="$t('accessPassword.label')"
          />
        </UFormField>
        <div class="flex justify-end">
          <UButton
            type="submit"
            icon="i-lucide-lock-open"
            :loading="checking"
            :disabled="!candidate"
          >
            {{ $t('accessPassword.submit') }}
          </UButton>
        </div>
      </form>
    </template>
  </UModal>
</template>
