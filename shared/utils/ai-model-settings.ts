import type { AiReasoningEffort, ConfigAi } from '../types/config'

export const DEFAULT_AI_MODEL = 'gpt-6-luna'

const commonEfforts = ['low', 'medium', 'high'] as const
const optionalEfforts = ['none', ...commonEfforts] as const
const gpt6Efforts = [...commonEfforts, 'xhigh', 'max'] as const
const gpt6OptionalEfforts = ['none', ...gpt6Efforts] as const
const gatewayEfforts = ['none', 'minimal', ...gpt6Efforts] as const

const gpt6Models: Record<string, readonly AiReasoningEffort[]> = {
  'gpt-6-luna': gpt6OptionalEfforts,
  'gpt-6-sol': gpt6OptionalEfforts,
  'gpt-6-astra': gpt6Efforts,
  'gpt-6.1-terra': gpt6OptionalEfforts,
  'gpt-6.1-sol': gpt6Efforts,
  'gpt-6.2-sol': gpt6Efforts,
  'gpt-6.2-astra': gpt6Efforts,
}

const siliconFlowNumericEffortModels = new Set([
  'pro/deepseek-ai/deepseek-v4',
  'deepseek-ai/deepseek-v4-flash',
  'pro/zai-org/glm-5.2',
])

const deepSeekEffortModels = new Set([
  'deepseek-flash',
  'deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp',
  'deepseek-v4-pro',
])

export function getOpenAiModelId(model: string) {
  return model
    .replace(/^(openai|openai-responses|azure)\//, '')
    .replace(/[@:].*$/, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
}

function getOpenAiEfforts(model: string): readonly AiReasoningEffort[] | undefined {
  if (Object.hasOwn(gpt6Models, model)) return gpt6Models[model]
  if (/^(o1|o3|o3-mini|o4-mini)$/.test(model)) return commonEfforts
  if (/^gpt-5(-mini|-nano)?$/.test(model)) return ['minimal', ...commonEfforts]
  if (model === 'gpt-5.1') return optionalEfforts
  if (model === 'gpt-5.2') return [...optionalEfforts, 'xhigh']
  if (/^(gpt-(3|4)([.o-]|$)|o1-(mini|preview)$)/.test(model)) return []
}

export function getSiliconFlowThinkingSettings(model: string, effort: AiReasoningEffort) {
  return {
    enable_thinking: effort !== 'none',
    ...(effort !== 'none' &&
      siliconFlowNumericEffortModels.has(model.trim().toLowerCase()) && {
        reasoning_effort: /^(xhigh|max)$/.test(effort) ? 'max' : 'high',
      }),
  }
}

export function parseAiReasoningEffort(value: unknown): AiReasoningEffort | undefined {
  return gatewayEfforts.find((effort) => effort === value)
}

export function parseAiTemperature(value: unknown): number | undefined {
  if (typeof value === 'string' && value.trim()) value = Number(value)
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

type ReasoningReplay = 'all' | 'tool-calls' | 'tool-turn'

export function getAiModelSettings(config: Pick<ConfigAi, 'provider' | 'model'>): {
  efforts: readonly AiReasoningEffort[]
  supportsNativeTools: boolean
  useCompletionTokenLimit?: boolean
  reasoningReplay?: ReasoningReplay
} {
  const model = config.model?.trim().toLowerCase() ?? ''
  const openAiModel = getOpenAiModelId(model)
  const openAiEfforts = getOpenAiEfforts(openAiModel)
  const family = (model.split('/').at(-1) ?? '').replace(/[@:].*$/, '')
  const deepSeekV4 = /^deepseek-(?:v[4-9](?=[.-]|$)|flash(?:-|$))/.test(family)
  const deepSeekChat = /^deepseek-(?:chat|reasoner|v\d|r1|flash)(?=[.-]|$)/.test(family)
  const incompatibleModel =
    /^(?:o1-(?:mini|preview)|gpt-3\.5-turbo-(?:0301|instruct)|gpt-4-0314)(?:-|$)/.test(family) ||
    /(?:^|-)(?:base|embedding|embed|reranker|rerank|search|realtime|tts|transcribe|distill)(?:-|$)/.test(
      family,
    )
  const optimisticTools = Boolean(family) && !incompatibleModel
  const siliconFlowThinking =
    !incompatibleModel &&
    (siliconFlowNumericEffortModels.has(model) ||
      /^(?:deepseek-(?:r1|reasoner|v3\.2|v[4-9]|flash)|qwen3|qwq|glm-(?:4\.[5-9]|5)|kimi-(?:k2|thinking)|minimax-m2|step-3|gpt-oss)(?:[.-]|$)/.test(
        family,
      ))
  // DeepSeek's current tool protocol requires reasoning on all assistant messages.
  // Other SiliconFlow thinking models use it for the tool-calling turns that produced it.
  const reasoningReplay: ReasoningReplay | undefined =
    deepSeekV4 && (config.provider === 'deepseek' || config.provider === 'siliconflow')
      ? 'all'
      : config.provider === 'siliconflow' && siliconFlowThinking
        ? 'tool-calls'
        : config.provider === 'deepseek' || (deepSeekChat && config.provider !== 'openrouter')
          ? 'tool-turn'
          : undefined

  switch (config.provider) {
    case 'deepseek':
      return {
        efforts:
          deepSeekV4 || deepSeekEffortModels.has(model)
            ? (['none', 'low', 'high', 'max'] as const)
            : [],
        supportsNativeTools: optimisticTools,
        reasoningReplay,
      }
    case 'siliconflow':
      return {
        efforts: !siliconFlowThinking
          ? []
          : siliconFlowNumericEffortModels.has(model)
            ? gpt6OptionalEfforts
            : optionalEfforts,
        supportsNativeTools: optimisticTools,
        reasoningReplay,
      }
    case 'ollama':
      return {
        efforts: /^gpt-oss(:|$)/.test(model) ? commonEfforts : optionalEfforts,
        supportsNativeTools: optimisticTools,
      }
    case '302-ai':
      return {
        efforts: openAiEfforts ?? (optimisticTools ? gatewayEfforts : []),
        supportsNativeTools: optimisticTools,
        reasoningReplay,
      }
    case 'openrouter':
    case 'requesty':
      return {
        efforts: openAiEfforts ?? gatewayEfforts,
        supportsNativeTools: optimisticTools,
        reasoningReplay,
      }
    case 'openai-compatible':
    case 'litellm':
      return {
        efforts: openAiEfforts ?? gatewayEfforts,
        useCompletionTokenLimit: !model.includes('/') && Object.hasOwn(gpt6Models, openAiModel),
        supportsNativeTools: optimisticTools && !/(?:^|\/)ollama\//.test(model),
        reasoningReplay,
      }
    default:
      return { efforts: [], supportsNativeTools: false }
  }
}

const lowExtractorEfforts = new Set<AiReasoningEffort>(['none', 'minimal', 'low'])

/** Resolve the model and capped low reasoning effort used by evidence extraction workers. */
export function resolveExtractorAiConfig(config: ConfigAi): ConfigAi {
  const model = config.extractorModel?.trim() || config.model
  const { efforts } = getAiModelSettings({ provider: config.provider, model })
  let reasoningEffort: AiReasoningEffort | undefined
  if (efforts.length) {
    if (
      config.reasoningEffort &&
      lowExtractorEfforts.has(config.reasoningEffort) &&
      efforts.includes(config.reasoningEffort)
    ) {
      reasoningEffort = config.reasoningEffort
    } else {
      reasoningEffort =
        efforts.find((effort) => effort === 'low') ??
        efforts.find((effort) => effort === 'minimal') ??
        efforts[0]
    }
  }
  return {
    ...config,
    model,
    reasoningEffort,
  }
}
