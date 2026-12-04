import { version as projVersion } from './public/version.json'
import { DEFAULT_AI_MODEL } from './shared/utils/ai-model-settings'

function positiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number.parseInt(value ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  modules: ['@pinia/nuxt', '@nuxt/ui', '@nuxtjs/color-mode', '@vueuse/nuxt', '@nuxtjs/i18n'],

  runtimeConfig: {
    public: {
      version: projVersion,
      serverMode: process.env.NUXT_PUBLIC_SERVER_MODE === 'true',
      // Server mode configuration - exposed to frontend
      aiProvider: process.env.NUXT_PUBLIC_AI_PROVIDER || 'openai-compatible',
      aiProtocol: process.env.NUXT_PUBLIC_AI_PROTOCOL || '',
      aiModel: process.env.NUXT_PUBLIC_AI_MODEL || DEFAULT_AI_MODEL,
      aiExtractorModel: process.env.NUXT_PUBLIC_AI_EXTRACTOR_MODEL || '',
      aiContextSize: parseInt(process.env.NUXT_PUBLIC_AI_CONTEXT_SIZE || '256000'),
      // 0 = unset: the provider decides the output limit
      aiMaxOutputTokens: positiveInteger(process.env.NUXT_PUBLIC_AI_MAX_OUTPUT_TOKENS, 0),
      aiReasoningEffort: process.env.NUXT_PUBLIC_AI_REASONING_EFFORT || '',
      aiTemperature: process.env.NUXT_PUBLIC_AI_TEMPERATURE || '',
      webSearchProvider: process.env.NUXT_PUBLIC_WEB_SEARCH_PROVIDER || 'tavily',
      webSearchConcurrencyLimit: positiveInteger(
        process.env.NUXT_PUBLIC_WEB_SEARCH_CONCURRENCY_LIMIT,
        2,
      ),
      webSearchSearchLanguage: process.env.NUXT_PUBLIC_WEB_SEARCH_SEARCH_LANGUAGE || '',
      tavilyAdvancedSearch: process.env.NUXT_PUBLIC_TAVILY_ADVANCED_SEARCH === 'true',
      tavilySearchTopic: process.env.NUXT_PUBLIC_TAVILY_SEARCH_TOPIC || 'general',
      googlePseId: process.env.NUXT_PUBLIC_GOOGLE_PSE_ID,
      agentTurnTimeoutMs: positiveInteger(
        process.env.NUXT_PUBLIC_AGENT_TURN_TIMEOUT_MS,
        positiveInteger(process.env.NUXT_PUBLIC_RESEARCH_FEEDBACK_TIMEOUT_MS, 120_000),
      ),
      agentToolTimeoutMs: positiveInteger(
        process.env.NUXT_PUBLIC_AGENT_TOOL_TIMEOUT_MS,
        positiveInteger(process.env.NUXT_PUBLIC_RESEARCH_RESEARCH_TIMEOUT_MS, 300_000),
      ),
    },
    // Private server-only configuration
    aiApiKey: process.env.NUXT_AI_API_KEY,
    aiApiBase: process.env.NUXT_AI_API_BASE,
    webSearchApiKey: process.env.NUXT_WEB_SEARCH_API_KEY,
    webSearchApiBase: process.env.NUXT_WEB_SEARCH_API_BASE,
    // Optional password guarding the /api routes (server mode)
    accessPassword: process.env.NUXT_ACCESS_PASSWORD,
    // Outbound proxy (server-only). Supports http/https/socks5/socks5h/socks,
    // e.g. NUXT_PROXY_URL=socks5h://user:pass@gate.example.com:7777
    proxyUrl: process.env.NUXT_PROXY_URL,
    // Hosts bypassing the proxy (default: localhost,127.0.0.1,::1)
    noProxy: process.env.NUXT_NO_PROXY,
  },

  routeRules: {
    '/version.json': {
      cors: true,
      cache: false,
    },
  },

  i18n: {
    vueI18n: './i18n.config.ts',
    strategy: 'no_prefix',
    locales: ['en', 'zh', 'nl', 'ko'],
    detectBrowserLanguage: {
      alwaysRedirect: true,
      useCookie: true,
      cookieKey: 'i18n_redirected',
      redirectOn: 'root',
    },
  },

  colorMode: {
    preference: 'light',
    fallback: 'light',
    dataValue: 'theme',
    classSuffix: '',
    storage: 'cookie',
  },

  vite: {
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('js-tiktoken')) {
              return 'tiktoken'
            }
          },
        },
      },
    },
  },

  nitro: {
    compressPublicAssets: { brotli: true, gzip: true },
    // Nitro 2.12 follows pnpm peer-dependency symlinks while printing the output tree.
    // Keep errors visible while skipping that non-essential post-build traversal.
    logLevel: 1,
  },

  typescript: {
    // Customize app/server TypeScript config
    tsConfig: {
      compilerOptions: {
        strict: true,
      },
      // Paths are relative to the generated .nuxt/tsconfig.app.json
      include: ['../lib/**/*'],
      exclude: ['../lib/**/*.test.ts'],
    },
    // Customize build-time TypeScript config
    nodeTsConfig: {
      compilerOptions: {
        strict: true,
      },
    },
  },

  css: ['~/assets/css/main.css'],
  compatibilityDate: '2025-07-29',
  future: {
    compatibilityVersion: 4,
  },
  devtools: { enabled: true },
})
