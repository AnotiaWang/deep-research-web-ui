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

const siliconFlowEffortModels = new Set([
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

function getOpenAiModelId(model: string) {
  return model
    .replace(/^(openai|azure)\//, '')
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

export function parseAiReasoningEffort(value: unknown): AiReasoningEffort | undefined {
  return gatewayEfforts.find((effort) => effort === value)
}

export function parseAiTemperature(value: unknown): number | undefined {
  if (typeof value === 'string' && value.trim()) value = Number(value)
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function getAiModelSettings(config: Pick<ConfigAi, 'provider' | 'model'>) {
  const model = config.model?.trim().toLowerCase() ?? ''
  const openAiModel = getOpenAiModelId(model)
  const usesGpt6 = Object.hasOwn(gpt6Models, openAiModel)
  const openAiEfforts = getOpenAiEfforts(openAiModel)
  const openAiTools = /^(gpt-6(?:\.[12])?(?:-|$)|gpt-5(?:[.-]|$)|o3$|o4-mini$)/.test(openAiModel)
  const gatewayModel = model.replace(
    /^(?:openrouter\/)?(?:(?:anthropic|google|vertex_ai|vertex-ai|gemini)\/)?/,
    '',
  )
  const gatewayTools = openAiTools || /^(claude|gemini)-/.test(gatewayModel)
  const deepSeekModel = model.replace(/^(?:pro\/)?deepseek-ai\//, '')
  const deepSeekTools = /^deepseek-(v4(?:\.\d+)?(?:-|$)|flash(?:-|$))/.test(deepSeekModel)
  // Compatible endpoints can expose namespaced models regardless of the upstream family.
  const compatibleModel = model
    .split('/')
    .at(-1)!
    .replace(/[@:].*$/, '')
  const incompatibleModel =
    /^(?:o1-(?:mini|preview)|gpt-3\.5-turbo-(?:0301|instruct)|gpt-4-0314)(?:-|$)/.test(
      compatibleModel,
    ) ||
    /(?:^|-)(?:base|embedding|embed|reranker|rerank|search|realtime|tts|transcribe|distill)(?:-|$)/.test(
      compatibleModel,
    )
  const compatibleTools =
    !/(?:^|\/)ollama\//.test(model) &&
    !incompatibleModel &&
    /^(?:claude-(?:3|haiku|sonnet|opus)|gemini-(?:1\.5|2|3)|deepseek-(?:chat|reasoner|v[234]|r1|flash)|qwen[\d.]*|gpt-(?:3\.5-turbo|4o?|5|6)|o[134])(?:[.-]|$)/.test(
      compatibleModel,
    )

  switch (config.provider) {
    case 'deepseek':
      return {
        efforts: deepSeekEffortModels.has(model) ? (['none', 'low', 'high', 'max'] as const) : [],
        supportsNativeTools: deepSeekTools,
      }
    case 'siliconflow':
      return {
        efforts: siliconFlowEffortModels.has(model) ? (['high', 'max'] as const) : [],
        supportsNativeTools: deepSeekTools,
      }
    case 'ollama':
      return {
        efforts: /^gpt-oss(:|$)/.test(model) ? commonEfforts : optionalEfforts,
        supportsNativeTools: false,
      }
    case '302-ai':
      return {
        efforts:
          openAiModel === DEFAULT_AI_MODEL
            ? (['low', 'medium'] as const)
            : /^(o3|o3-mini|o4-mini)$/.test(openAiModel)
              ? commonEfforts
              : [],
        supportsNativeTools: openAiTools,
      }
    case 'openrouter':
    case 'requesty':
      return { efforts: openAiEfforts ?? gatewayEfforts, supportsNativeTools: gatewayTools }
    case 'openai-compatible':
    case 'litellm':
      return {
        efforts: openAiEfforts ?? gatewayEfforts,
        useCompletionTokenLimit: usesGpt6,
        supportsNativeTools: config.provider === 'litellm' ? gatewayTools : compatibleTools,
      }
    default:
      return { efforts: [], supportsNativeTools: false }
  }
}
