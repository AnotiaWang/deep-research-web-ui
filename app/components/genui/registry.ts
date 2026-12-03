import { defineRegistry } from '@json-render/vue'
import { h } from 'vue'
import { genuiCatalog } from '~~/shared/genui/catalog'
import GenCallout from './GenCallout.vue'
import GenChartBlock from './GenChartBlock.vue'
import GenDataTable from './GenDataTable.vue'
import GenEntityCard from './GenEntityCard.vue'
import GenGrid from './GenGrid.vue'
import GenKeyValue from './GenKeyValue.vue'
import GenMetricCard from './GenMetricCard.vue'
import GenMetricGrid from './GenMetricGrid.vue'
import GenProsCons from './GenProsCons.vue'
import GenStack from './GenStack.vue'
import GenTimeline from './GenTimeline.vue'

export const { registry: genuiRegistry } = defineRegistry(genuiCatalog, {
  components: {
    // defineRegistry already evaluated the default slot to obtain children.
    Stack: ({ props, children }) => h(GenStack, { data: props }, { default: () => children }),
    Grid: ({ props, children }) => h(GenGrid, { data: props }, { default: () => children }),
    MetricGrid: ({ props, children }) =>
      h(GenMetricGrid, { data: props }, { default: () => children }),
    MetricCard: ({ props }) => h(GenMetricCard, { data: props }),
    DataTable: ({ props }) => h(GenDataTable, { data: props }),
    ChartBlock: ({ props }) => h(GenChartBlock, { data: props }),
    Timeline: ({ props }) => h(GenTimeline, { data: props }),
    ProsCons: ({ props }) => h(GenProsCons, { data: props }),
    Callout: ({ props }) => h(GenCallout, { data: props }),
    EntityCard: ({ props }) => h(GenEntityCard, { data: props }),
    KeyValue: ({ props }) => h(GenKeyValue, { data: props }),
  },
})
