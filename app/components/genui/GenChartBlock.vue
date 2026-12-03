<script setup lang="ts">
  import { onClickOutside, useElementSize } from '@vueuse/core'
  import { computed, ref, useId, useTemplateRef } from 'vue'
  import CitationBadges from './CitationBadges.vue'
  import type { GenUIProps } from './context'

  const props = defineProps<{ data: GenUIProps<'ChartBlock'> }>()
  const { locale, t } = useI18n()
  const chartHost = useTemplateRef('chart-host')
  const tooltip = useTemplateRef('tooltip')
  const { width: hostWidth } = useElementSize(chartHost)
  const { width: tooltipWidth, height: tooltipHeight } = useElementSize(tooltip, undefined, {
    box: 'border-box',
  })
  const clipId = useId()
  const summaryId = useId()
  const hovered = ref<{ index: number; y: number }>()
  const pinned = ref<{ index: number; y: number }>()
  const hoveredSeries = ref<number>()
  const pinnedSeries = ref<number>()
  const active = computed(() => {
    const point = hovered.value ?? pinned.value
    return point && point.index < props.data.categories.length ? point : undefined
  })
  const activeSeries = computed(() => hoveredSeries.value ?? pinnedSeries.value)
  const legendVisible = computed(() => props.data.showLegend && props.data.series.length > 1)

  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max))
  const color = (series: number) => `var(--ws-chart-${series + 1})`
  const width = computed(() => hostWidth.value || 560)
  const numberFormat = computed(
    () => new Intl.NumberFormat(locale.value, { maximumSignificantDigits: 8 }),
  )
  const tickFormat = computed(
    () => new Intl.NumberFormat(locale.value, { notation: 'compact', maximumSignificantDigits: 3 }),
  )
  const scientificFormat = computed(
    () =>
      new Intl.NumberFormat(locale.value, { notation: 'scientific', maximumSignificantDigits: 3 }),
  )

  function tickLabel(value: number) {
    const magnitude = Math.abs(value)
    return (
      magnitude && (magnitude < 0.001 || magnitude >= 1e15) ? scientificFormat : tickFormat
    ).value.format(value)
  }

  function formatValue(value: number | null) {
    if (value === null) return t('workspace.genui.chartNoData')
    const formatted =
      Math.abs(value) >= 1e15 || (value !== 0 && Math.abs(value) < 0.001)
        ? scientificFormat.value.format(value)
        : numberFormat.value.format(value)
    return props.data.unit ? `${formatted} ${props.data.unit}` : formatted
  }

  const scale = computed(() => {
    const { series, categories, chartType, yMin, yMax } = props.data
    const values = series.flatMap(({ values }) => values.filter((value) => value !== null))
    // Work in a power-of-ten scale so sums and ranges stay finite, even for extreme inputs.
    const magnitude = Math.max(...values.map(Math.abs), Math.abs(yMin ?? 0), Math.abs(yMax ?? 0))
    const factor = 10 ** Math.floor(Math.log10(magnitude)) || magnitude || 1
    const scaled = values.map((value) => value / factor)
    const totals = categories.map((_, index) =>
      series.reduce((total, entry) => total + (entry.values[index] ?? 0) / factor, 0),
    )
    let low = Math.min(...scaled)
    let high = chartType === 'stacked-bar' ? Math.max(...totals) : Math.max(...scaled)
    if (chartType === 'line') {
      const pad = (high - low || Math.abs(high) || 1) * 0.1
      low = low > 0 && low <= pad ? 0 : low - pad
      high += pad
    } else {
      low = Math.min(0, low)
      high = Math.max(0, high)
      if (low === high) high = 1
    }

    const reversed = yMin !== undefined && yMax !== undefined && yMin >= yMax
    const exactMin = yMin !== undefined && !reversed
    const exactMax = yMax !== undefined && !reversed
    if (exactMin) low = yMin / factor
    if (exactMax) high = yMax / factor
    if (low >= high) {
      if (exactMin) high = low + (Math.abs(low) || 1) * 0.1
      else low = high - (Math.abs(high) || 1) * 0.1
    }

    const target = (high - low) / 4 || high - low
    const order = 10 ** Math.floor(Math.log10(target))
    const step =
      ([1, 2, 2.5, 5, 10].find((interval) => interval * order >= target) ?? 10) * order || target
    const min = exactMin ? low : Math.floor(low / step) * step
    const max = exactMax ? high : Math.ceil(high / step) * step
    const first = Math.ceil(min / step - 1e-9)
    const last = Math.floor(max / step + 1e-9)
    const ticks = Array.from({ length: last - first + 1 }, (_, index) => {
      const value = (first + index) * step
      const raw = value * factor
      return {
        value,
        label: tickLabel(Number.isFinite(raw) ? raw : Math.sign(raw) * Number.MAX_VALUE),
      }
    })
    return { min, max, factor, ticks, totals }
  })

  const plotLeft = computed(() =>
    clamp(Math.max(...scale.value.ticks.map(({ label }) => label.length)) * 7 + 14, 40, 72),
  )
  const plotWidth = computed(() => Math.max(1, width.value - 16 - plotLeft.value))
  const slotWidth = computed(() => plotWidth.value / props.data.categories.length)
  const glyphWidth = (character: string) => (character.codePointAt(0)! >= 0x2e80 ? 11 : 6)
  const labelWidth = (label: string) => [...label].reduce((sum, char) => sum + glyphWidth(char), 0)
  const widestLabel = computed(() => Math.max(...props.data.categories.map(labelWidth)))
  const rotated = computed(() => widestLabel.value + 8 > slotWidth.value)
  const height = computed(() => (rotated.value ? 268 : 240))
  const plot = computed(() => {
    const top = 16
    const bottom = height.value - (rotated.value ? 58 : 34)
    return {
      left: plotLeft.value,
      top,
      right: plotLeft.value + plotWidth.value,
      bottom,
      width: plotWidth.value,
      height: bottom - top,
    }
  })
  const xAt = (index: number) => plot.value.left + (index + 0.5) * slotWidth.value
  const yAt = (value: number) => {
    const { min, max } = scale.value
    const fraction = clamp((value - min) / (max - min), -1e6, 1e6)
    return plot.value.bottom - fraction * plot.value.height
  }
  const baseline = computed(() => yAt(clamp(0, scale.value.min, scale.value.max)))
  const labels = computed(() => {
    const stride = rotated.value ? Math.max(1, Math.ceil(26 / slotWidth.value)) : 1
    return props.data.categories.flatMap((label, index) => {
      if (index % stride !== 0) return []
      const available = rotated.value
        ? Math.min(82, (xAt(index) - 3) / Math.cos(Math.PI / 6), slotWidth.value * stride * 1.8)
        : slotWidth.value - 4
      if (labelWidth(label) <= available) return [{ index, text: label }]
      let text = ''
      let remaining = available - glyphWidth('…')
      for (const char of label) {
        remaining -= glyphWidth(char)
        if (remaining < 0) break
        text += char
      }
      return [{ index, text: `${text}…` }]
    })
  })

  function barPath(x: number, start: number, end: number, width: number, rounded: boolean) {
    const bottom = Math.max(start, end)
    const top = Math.min(start, end)
    const right = x + width
    const radius = rounded ? Math.min(2.5, width / 2, bottom - top) : 0
    return end < start
      ? `M${x},${bottom}V${top + radius}Q${x},${top} ${x + radius},${top}H${right - radius}Q${right},${top} ${right},${top + radius}V${bottom}Z`
      : `M${x},${top}H${right}V${bottom - radius}Q${right},${bottom} ${right - radius},${bottom}H${x + radius}Q${x},${bottom} ${x},${bottom - radius}Z`
  }

  const bars = computed(() => {
    if (props.data.chartType === 'line') return []
    const { categories, series, chartType } = props.data
    const { factor, min, max } = scale.value
    const stacked = chartType === 'stacked-bar'
    const groupWidth = slotWidth.value * 0.72
    const laneWidth = groupWidth / series.length
    const barWidth = stacked
      ? Math.min(slotWidth.value, clamp(slotWidth.value * 0.54, 10, 44))
      : Math.min(laneWidth, clamp(laneWidth - 2, 4, 36))
    return categories.flatMap((_, index) => {
      let sum = 0
      const topSeries = series.findLastIndex(({ values }) => (values[index] ?? 0) > 0)
      return series.flatMap(({ values }, seriesIndex) => {
        const value = values[index]
        if (value == null || value === 0) return []
        const start = stacked ? sum : 0
        const end = start + value / factor
        if (stacked) sum = end
        const from = yAt(clamp(start, min, max))
        const to = yAt(clamp(end, min, max))
        if (from === to) return []
        const x = stacked
          ? xAt(index) - barWidth / 2
          : xAt(index) - groupWidth / 2 + (seriesIndex + 0.5) * laneWidth - barWidth / 2
        return [
          {
            index,
            seriesIndex,
            path: barPath(x, from, to, barWidth, !stacked || seriesIndex === topSeries),
          },
        ]
      })
    })
  })

  const lines = computed(() => {
    if (props.data.chartType !== 'line') return []
    return props.data.series.map(({ values }) => {
      const points = values.flatMap((value, index) =>
        value === null ? [] : [{ index, x: xAt(index), y: yAt(value / scale.value.factor) }],
      )
      const segments: (typeof points)[] = []
      for (const point of points) {
        const last = segments.at(-1)
        if (last?.at(-1)?.index === point.index - 1) last.push(point)
        else segments.push([point])
      }
      const paths = segments.map((segment) => {
        const path = segment.map(({ x, y }, index) => `${index ? 'L' : 'M'}${x},${y}`).join('')
        const first = segment[0]!
        const last = segment.at(-1)!
        return { path, area: `${path}L${last.x},${plot.value.bottom}H${first.x}Z` }
      })
      return { points, paths }
    })
  })

  function seriesOpacity(index: number) {
    return activeSeries.value === undefined || activeSeries.value === index ? 1 : 0.25
  }

  function toggleSeries(index: number) {
    pinnedSeries.value = pinnedSeries.value === index ? undefined : index
    hoveredSeries.value = undefined
  }

  function pointAt(index: number, event: MouseEvent) {
    return { index, y: event.clientY - (chartHost.value?.getBoundingClientRect().top ?? 0) }
  }

  function movePointer(index: number, event: PointerEvent) {
    if (event.pointerType !== 'touch') hovered.value = pointAt(index, event)
  }

  function togglePoint(index: number, event: MouseEvent) {
    hovered.value = undefined
    pinned.value = pinned.value?.index === index ? undefined : pointAt(index, event)
  }

  onClickOutside(chartHost, () => {
    pinned.value = undefined
  })

  const tooltipPosition = computed(() => {
    if (!active.value) return {}
    const x = xAt(active.value.index)
    const panelWidth = tooltipWidth.value || width.value - 16
    const left = x > width.value * 0.6 ? x - panelWidth - 12 : x + 12
    return {
      left: `${clamp(left, 8, width.value - panelWidth - 8)}px`,
      top: `${clamp(active.value.y - 12, 8, height.value - tooltipHeight.value - 8)}px`,
      visibility:
        tooltipWidth.value && tooltipHeight.value ? ('visible' as const) : ('hidden' as const),
    }
  })
</script>

<template>
  <figure class="ws-genui-chart">
    <figcaption>
      <div>
        <h3 class="ws-genui-title">
          {{ data.title }} <CitationBadges :citations="data.citations" />
        </h3>
        <p v-if="data.subtitle">{{ data.subtitle }}</p>
      </div>
      <span v-if="data.unit">
        {{ $t('workspace.genui.chartUnit', { unit: data.unit }) }}
      </span>
    </figcaption>
    <ul v-if="legendVisible" class="ws-genui-chart-legend">
      <li
        v-for="(entry, index) in data.series"
        :key="index"
        :style="{ opacity: seriesOpacity(index) }"
      >
        <button
          type="button"
          :aria-pressed="pinnedSeries === index"
          @pointerenter="hoveredSeries = index"
          @pointerleave="hoveredSeries = undefined"
          @click="toggleSeries(index)"
        >
          <span
            class="ws-genui-chart-swatch"
            :style="{ backgroundColor: color(index) }"
            aria-hidden="true"
          />
          <span class="wrap-anywhere">{{ entry.name }}</span>
        </button>
        <CitationBadges :citations="entry.citations" />
      </li>
    </ul>
    <CitationBadges
      v-else
      :citations="data.series.flatMap(({ citations }) => citations ?? [])"
      class="mt-1"
    />
    <div ref="chart-host" class="relative mt-2 min-w-0">
      <svg
        :viewBox="`0 0 ${width} ${height}`"
        :height="height"
        role="img"
        :aria-label="data.title"
        :aria-describedby="summaryId"
        class="block w-full"
        @pointerleave="hovered = undefined"
      >
        <defs>
          <clipPath :id="clipId">
            <rect :x="plot.left" :y="plot.top - 6" :width="plot.width" :height="plot.height + 12" />
          </clipPath>
        </defs>
        <g v-for="{ value, label } in scale.ticks" :key="value">
          <line
            :x1="plot.left"
            :x2="plot.right"
            :y1="yAt(value)"
            :y2="yAt(value)"
            :stroke="value === 0 ? 'var(--ws-chart-axis)' : 'var(--ws-chart-grid)'"
            :stroke-dasharray="value === 0 ? undefined : '2 3'"
          />
          <text
            :x="plot.left - 8"
            :y="yAt(value)"
            dy=".35em"
            text-anchor="end"
            class="ws-genui-chart-axis-y"
          >
            {{ label }}
          </text>
        </g>
        <line
          v-if="data.chartType !== 'line' && (scale.min > 0 || scale.max < 0)"
          :x1="plot.left"
          :x2="plot.right"
          :y1="baseline"
          :y2="baseline"
          stroke="var(--ws-chart-axis)"
        />
        <g :clip-path="`url(#${clipId})`">
          <line
            v-if="active && data.chartType === 'line'"
            :x1="xAt(active.index)"
            :x2="xAt(active.index)"
            :y1="plot.top"
            :y2="plot.bottom"
            stroke="var(--ws-border-strong)"
            stroke-dasharray="3 3"
          />
          <path
            v-for="bar in bars"
            :key="`${bar.index}-${bar.seriesIndex}`"
            :d="bar.path"
            :fill="color(bar.seriesIndex)"
            :stroke="data.chartType === 'stacked-bar' ? 'var(--ws-genui-card)' : undefined"
            :opacity="
              seriesOpacity(bar.seriesIndex) * (active && bar.index !== active.index ? 0.72 : 1)
            "
          />
          <g v-for="(line, index) in lines" :key="index" :opacity="seriesOpacity(index)">
            <g v-for="({ path, area }, segmentIndex) in line.paths" :key="segmentIndex">
              <path
                v-if="lines.length === 1"
                :d="area"
                :fill="color(index)"
                fill-opacity="var(--ws-chart-area-opacity)"
              />
              <path
                :d="path"
                fill="none"
                :stroke="color(index)"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </g>
            <circle
              v-for="point in line.points"
              :key="point.index"
              :cx="point.x"
              :cy="point.y"
              :r="active?.index === point.index ? 4.5 : 3"
              fill="var(--ws-genui-card)"
              :stroke="color(index)"
              stroke-width="2"
            />
          </g>
        </g>
        <text
          v-for="{ text, index } in labels"
          :key="index"
          :x="xAt(index)"
          :y="plot.bottom + 15"
          :transform="rotated ? `rotate(-30 ${xAt(index)} ${plot.bottom + 15})` : undefined"
          :text-anchor="rotated ? 'end' : 'middle'"
          class="ws-genui-chart-axis-x"
        >
          {{ text }}
        </text>
        <rect
          v-for="(_, index) in data.categories"
          :key="index"
          :x="plot.left + index * slotWidth"
          :y="plot.top"
          :width="slotWidth"
          :height="height - plot.top"
          fill="transparent"
          class="cursor-pointer"
          @pointerenter="movePointer(index, $event)"
          @pointermove="movePointer(index, $event)"
          @click.stop="togglePoint(index, $event)"
        />
      </svg>
      <div
        v-if="active"
        ref="tooltip"
        aria-hidden="true"
        class="ws-genui-chart-tooltip"
        :style="{ ...tooltipPosition, maxHeight: `${height - 16}px` }"
      >
        <div>{{ data.categories[active.index] }}</div>
        <div v-for="(entry, index) in data.series" :key="index">
          <span>
            <span class="ws-genui-chart-swatch mr-1" :style="{ backgroundColor: color(index) }" />
            {{ entry.name }}
          </span>
          <span class="ws-genui-chart-value">{{
            formatValue(entry.values[active.index] ?? null)
          }}</span>
        </div>
        <div v-if="data.chartType === 'stacked-bar'" class="ws-genui-chart-total">
          <span>{{ $t('workspace.genui.chartTotal') }}</span>
          <span class="ws-genui-chart-value">{{
            formatValue((scale.totals[active.index] ?? 0) * scale.factor)
          }}</span>
        </div>
      </div>
    </div>
    <span :id="summaryId" class="sr-only">
      <template v-for="(category, index) in data.categories" :key="index">
        {{ category }}:
        {{
          data.series
            .map((entry) => `${entry.name} ${formatValue(entry.values[index] ?? null)}`)
            .join(', ')
        }}.
      </template>
    </span>
  </figure>
</template>
