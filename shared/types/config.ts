export type ConfigAiProvider =
  | 'openai-compatible'
  | 'siliconflow'
  | '302-ai'
  | 'openrouter'
  | 'requesty'
  | 'deepseek'
  | 'ollama'
  | 'litellm'

export type ConfigWebSearchProvider =
  | 'tavily'
  | 'firecrawl'
  | 'crw'
  | 'google-pse'
  | 'youcom'
  | 'parallel'
  | 'serply'
  | 'keenable'
  | 'exa'
  | 'webrouter'

export type AiReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type AiApiProtocol = 'auto' | 'chat-completions' | 'responses'

export type OrchestratorExecutionMode = 'auto' | 'tools' | 'json'

export interface ConfigAi {
  provider: ConfigAiProvider
  apiKey?: string
  apiBase?: string
  model: string
  /** Optional lighter/faster model used for evidence extraction. Leave empty to reuse `model`. */
  extractorModel?: string
  protocol?: AiApiProtocol
  reasoningEffort?: AiReasoningEffort
  /** Leave unset to use the provider's default sampling temperature. */
  temperature?: number
  contextSize?: number
  /**
   * Hard cap on generated tokens. Whether this counts reasoning depends on the provider.
   * Unset leaves the limit to the provider.
   */
  maxOutputTokens?: number
  /**
   * Custom fetch implementation (server-only). Used to route AI provider
   * requests through an outbound proxy. Never set in the browser.
   */
  fetch?: typeof fetch
}

export interface ConfigWebSearch {
  provider: ConfigWebSearchProvider
  apiKey?: string
  /** API base. Currently only works with Firecrawl */
  apiBase?: string
  /** Force the LLM to generate serp queries in a certain language */
  searchLanguage?: string
  /** Limit the number of concurrent tasks globally */
  concurrencyLimit?: number
  /** Tavily: use advanced search to retrieve higher quality results */
  tavilyAdvancedSearch?: boolean
  /** Tavily: search topic. Defaults to `general` */
  tavilySearchTopic?: 'general' | 'news' | 'finance'
  googlePseId?: string // Google PSE ID
}

export interface Config {
  ai: ConfigAi
  webSearch: ConfigWebSearch
}

export interface ServerRuntimeConfig {
  aiProvider: ConfigAiProvider
  aiProtocol: string
  aiModel: string
  aiExtractorModel: string
  aiContextSize: number
  aiMaxOutputTokens: number
  aiReasoningEffort: string
  aiTemperature: string
  aiApiKey: string
  aiApiBase?: string
  webSearchProvider: ConfigWebSearchProvider
  webSearchApiKey: string
  webSearchApiBase?: string
  webSearchConcurrencyLimit: number
  webSearchSearchLanguage: string
  tavilyAdvancedSearch: boolean
  tavilySearchTopic: 'general' | 'news' | 'finance'
  googlePseId?: string
}

export interface PublicRuntimeConfig {
  serverMode: boolean
  aiProvider: ConfigAiProvider
  aiProtocol: string
  aiModel: string
  aiExtractorModel: string
  aiContextSize: number
  aiMaxOutputTokens: number
  aiReasoningEffort: string
  aiTemperature: string
  webSearchProvider: ConfigWebSearchProvider
  webSearchConcurrencyLimit: number
  webSearchSearchLanguage: string
  tavilyAdvancedSearch: boolean
  tavilySearchTopic: 'general' | 'news' | 'finance'
  googlePseId?: string
}
