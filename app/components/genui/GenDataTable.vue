<script setup lang="ts">
  import { computed, ref } from 'vue'
  import CitationBadges from './CitationBadges.vue'
  import type { GenUIProps } from './context'

  const props = defineProps<{ data: GenUIProps<'DataTable'> }>()
  type Row = GenUIProps<'DataTable'>['rows'][number]
  type Column = GenUIProps<'DataTable'>['columns'][number]
  type Cell = Row['cells'][string] | undefined
  type Sort = NonNullable<GenUIProps<'DataTable'>['defaultSort']>

  const { locale, t } = useI18n()
  const scrolled = ref(false)
  const collator = computed(
    () => new Intl.Collator(locale.value, { numeric: true, sensitivity: 'base' }),
  )
  const selectedSort = ref<Sort | null>()
  const sort = computed(() => {
    const candidate = selectedSort.value === undefined ? props.data.defaultSort : selectedSort.value
    return candidate && props.data.columns.some(({ key }) => key === candidate.key)
      ? candidate
      : null
  })

  function cellValue(row: Row, key: string): Cell {
    return Object.hasOwn(row.cells, key) ? row.cells[key] : undefined
  }

  function isEmpty(value: Cell) {
    return value == null || (typeof value === 'string' && ['', '—'].includes(value.trim()))
  }

  function toNumber(value: Cell): number | undefined {
    if (typeof value === 'number') return value
    if (typeof value !== 'string') return
    const stripped = value.replace(/[\p{Sc},%\s]/gu, '').replace(/^−/, '-')
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(stripped)) return
    const number = Number(stripped)
    if (Number.isFinite(number)) return number
  }

  const alignmentClass = { left: 'text-left', center: 'text-center', right: 'text-right' }
  const columns = computed(() =>
    props.data.columns.map((column) => {
      const values = props.data.rows
        .map((row) => cellValue(row, column.key))
        .filter((value) => !isEmpty(value))
      const numeric =
        Boolean(column.format && column.format !== 'text') ||
        values.filter((value) => toNumber(value) !== undefined).length > values.length * 0.6
      return {
        ...column,
        numeric,
        alignment: alignmentClass[column.align ?? (numeric ? 'right' : 'left')],
      }
    }),
  )

  const sortedRows = computed(() => {
    const rows = props.data.rows.map((row, index) => ({ row, index }))
    if (!sort.value) return rows
    const { key, direction } = sort.value
    return rows.sort((a, b) => {
      const left = cellValue(a.row, key)
      const right = cellValue(b.row, key)
      if (isEmpty(left)) return isEmpty(right) ? 0 : 1
      if (isEmpty(right)) return -1
      const leftNumber = toNumber(left)
      const rightNumber = toNumber(right)
      const difference =
        leftNumber !== undefined && rightNumber !== undefined
          ? leftNumber - rightNumber
          : collator.value.compare(String(left), String(right))
      return direction === 'asc' ? difference : -difference
    })
  })

  function sortDirection(key: string) {
    return sort.value?.key === key ? sort.value.direction : undefined
  }

  function nextSortLabel(column: Column) {
    const direction = sortDirection(column.key)
    const label =
      direction === 'desc' ? 'sortAscending' : direction === 'asc' ? 'sortReset' : 'sortDescending'
    return t(`workspace.genui.${label}`, { column: column.label })
  }

  function toggleSort(key: string) {
    const direction = sortDirection(key)
    selectedSort.value =
      direction === 'asc' ? null : { key, direction: direction === 'desc' ? 'asc' : 'desc' }
  }

  function trackScroll(event: Event) {
    scrolled.value = Math.abs((event.currentTarget as HTMLElement).scrollLeft) > 1
  }
</script>

<template>
  <section
    class="min-w-0 overflow-hidden rounded-xl border border-[var(--ws-border)] bg-[var(--ws-genui-card)]"
  >
    <header
      v-if="data.title || data.caption || data.citations?.length"
      class="flex items-baseline justify-between gap-2 border-b border-[var(--ws-border)] px-4 py-3"
    >
      <div v-if="data.title || data.caption" class="min-w-0 wrap-anywhere">
        <h3 v-if="data.title" class="ws-genui-title">{{ data.title }}</h3>
        <p v-if="data.caption" class="mt-0.5 text-xs text-[var(--ws-ink-secondary)]">{{
          data.caption
        }}</p>
      </div>
      <CitationBadges :citations="data.citations" />
    </header>
    <div
      class="ws-genui-table-scroll overflow-x-auto"
      :data-scrolled="scrolled || undefined"
      @scroll.passive="trackScroll"
    >
      <table class="ws-genui-table w-full border-collapse text-[13px]">
        <caption v-if="data.title || data.caption" class="sr-only">{{
          [data.title, data.caption].filter(Boolean).join(' — ')
        }}</caption>
        <thead class="border-b border-[var(--ws-border)] bg-[var(--ws-surface-subtle)]/70">
          <tr>
            <th
              v-for="column in columns"
              :key="column.key"
              scope="col"
              :aria-sort="
                sortDirection(column.key) === 'desc'
                  ? 'descending'
                  : sortDirection(column.key) === 'asc'
                    ? 'ascending'
                    : 'none'
              "
              class="px-3.5 py-2.5 text-[11.5px] font-medium whitespace-nowrap text-[var(--ws-ink-secondary)]"
              :class="column.alignment"
            >
              <button
                v-if="column.sortable"
                type="button"
                :aria-label="nextSortLabel(column)"
                class="inline-flex items-center gap-1 hover:text-[var(--ws-ink)] focus-visible:underline focus-visible:outline-none"
                @click="toggleSort(column.key)"
              >
                {{ column.label }}
                <UIcon
                  :name="
                    sortDirection(column.key) === 'desc'
                      ? 'i-lucide-chevron-down'
                      : sortDirection(column.key) === 'asc'
                        ? 'i-lucide-chevron-up'
                        : 'i-lucide-chevrons-up-down'
                  "
                  class="size-3"
                  :class="sortDirection(column.key) ? 'text-[var(--ws-ink)]' : 'opacity-45'"
                  aria-hidden="true"
                />
              </button>
              <template v-else>{{ column.label }}</template>
            </th>
          </tr>
        </thead>
        <tbody class="divide-y divide-[var(--ws-border)]">
          <tr
            v-for="{ row, index } in sortedRows"
            :key="index"
            class="transition-colors hover:bg-[var(--ws-surface-subtle)]/50"
            :class="
              row.highlight &&
              'ws-genui-table-highlight bg-[var(--ws-accent-verified-soft)]/50 font-medium'
            "
          >
            <td
              v-for="(column, columnIndex) in columns"
              :key="column.key"
              class="min-w-20 px-3.5 py-2.5 align-top leading-relaxed wrap-anywhere text-[var(--ws-ink)] first:font-medium"
              :class="[
                column.alignment,
                column.numeric && 'font-(family-name:--ws-font-mono) tabular-nums',
              ]"
            >
              <span v-if="isEmpty(cellValue(row, column.key))" class="text-[var(--ws-ink-muted)]"
                >—</span
              >
              <template v-else>{{ cellValue(row, column.key) }}</template>
              <CitationBadges
                v-if="columnIndex === columns.length - 1"
                :citations="row.citations"
                class="ml-1.5"
              />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
  .ws-genui-table :is(th, td):first-child {
    position: sticky;
    left: 0;
    z-index: 1;
    background: var(--ws-genui-card);
  }
  .ws-genui-table th:first-child {
    background: var(--ws-surface-subtle);
  }
  .ws-genui-table .ws-genui-table-highlight > td:first-child {
    background: color-mix(in srgb, var(--ws-accent-verified-soft) 50%, var(--ws-genui-card));
  }
  .ws-genui-table tbody tr:hover > td:first-child {
    background: color-mix(in srgb, var(--ws-surface-subtle) 50%, var(--ws-genui-card));
  }
  .ws-genui-table-scroll[data-scrolled] :is(th, td):first-child {
    box-shadow: 5px 0 6px -6px var(--ws-ink-secondary);
  }
</style>
