import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  APICallError,
  type CoreMessage,
  type LanguageModelV1CallOptions,
  type LanguageModelV1StreamPart,
} from 'ai'
import { convertArrayToReadableStream, MockLanguageModelV1 } from 'ai/test'
import {
  createOrchestratorTransport,
  isUnsupportedToolsError,
  resolveOrchestratorMode,
  type OrchestratorTransportEvent,
} from '../lib/core/orchestrator-transport.ts'
import type { ConfigAi } from '../shared/types/config.ts'
import { getAiModelSettings } from '../shared/utils/ai-model-settings.ts'

const aiConfig = {
  provider: 'openai-compatible',
  model: 'gpt-6.1-terra',
  maxOutputTokens: 512,
} satisfies ConfigAi
const system = 'Decide how research should proceed.'
const userContent = 'Assess the latest research.'
const jsonSchemaInstruction = 'Return the decision as JSON.'
const turnInput = { messages: [], userContent, jsonSchemaInstruction }
const finishDecision = { decision: 'finish', gaps: [], nextTasks: [] }
const search = {
  parentNodeId: 'root',
  query: 'Grid storage costs',
  researchGoal: 'Find primary evidence.',
  sourcePreference: 'primary',
}
const read = {
  parentNodeId: 'root',
  urls: ['https://example.com/storage', 'https://example.org/report'],
  researchGoal: 'Check the reported costs.',
}

function end(finishReason: 'tool-calls' | 'stop' | 'length' = 'stop'): LanguageModelV1StreamPart {
  return { type: 'finish', finishReason, usage: { promptTokens: 10, completionTokens: 10 } }
}

function call(
  toolName: string,
  toolCallId: string,
  args: Record<string, unknown>,
): LanguageModelV1StreamPart {
  return {
    type: 'tool-call',
    toolCallType: 'function',
    toolCallId,
    toolName,
    args: JSON.stringify(args),
  }
}

function text(textDelta: string): LanguageModelV1StreamPart {
  return { type: 'text-delta', textDelta }
}

function apiError(statusCode: number, message: string, responseBody?: string) {
  return new APICallError({
    statusCode,
    message,
    responseBody,
    url: 'https://example.com/v1',
    requestBodyValues: {},
    isRetryable: false,
  })
}

function mockTransport(
  options: Partial<Parameters<typeof createOrchestratorTransport>[0]>,
  ...replies: Array<LanguageModelV1StreamPart[] | Error>
) {
  const requests: LanguageModelV1CallOptions[] = []
  const model = new MockLanguageModelV1({
    async doStream(options) {
      requests.push(options)
      const reply = replies.shift()
      assert.ok(reply, 'unexpected model request')
      if (reply instanceof Error) throw reply
      return {
        stream: convertArrayToReadableStream(reply),
        rawCall: { rawPrompt: null, rawSettings: {} },
      }
    },
  })
  const transport = createOrchestratorTransport({ aiConfig, system, ...options }, () => model)
  return { transport, requests }
}

async function collect(events: AsyncIterable<OrchestratorTransportEvent>) {
  const result: OrchestratorTransportEvent[] = []
  for await (const event of events) result.push(event)
  return result
}

describe('native tool capability detection', () => {
  const supported = [
    ['openai-compatible', ' GPT-6-Luna '],
    ['openai-compatible', 'gpt-6.1-terra'],
    ['302-ai', 'gpt-6.2-astra-2026-11-15'],
    ['requesty', 'openai/gpt-5.2:fast'],
    ['openai-compatible', 'gpt-5-mini'],
    ['litellm', 'azure/o3'],
    ['openrouter', 'openai/o4-mini'],
    ['deepseek', 'deepseek-v4-pro'],
    ['deepseek', 'deepseek-flash'],
    ['siliconflow', 'Pro/deepseek-ai/DeepSeek-V4'],
    ['siliconflow', 'deepseek-ai/DeepSeek-V4-Flash'],
    ['openrouter', 'anthropic/claude-sonnet-4.6'],
    ['requesty', 'google/gemini-3.1-pro-preview'],
    ['litellm', 'vertex_ai/gemini-3-flash-preview'],
  ] satisfies [ConfigAi['provider'], string][]
  const unsupported = [
    ['ollama', 'gpt-6.2-astra'],
    ['ollama', 'qwen3:8b'],
    ['openai-compatible', 'company/custom-research-model'],
    ['openai-compatible', 'anthropic/claude-sonnet-4.6'],
    ['openai-compatible', 'gpt-35-turbo'],
    ['litellm', 'gpt-3.5-turbo'],
    ['openrouter', 'openai/o1-mini'],
    ['requesty', 'openai/o1-preview'],
    ['deepseek', 'deepseek-chat'],
    ['siliconflow', 'deepseek-ai/DeepSeek-V3'],
  ] satisfies [ConfigAi['provider'], string][]

  it('chooses tools for recognized model and provider combinations', () => {
    for (const [provider, model] of supported) {
      assert.equal(getAiModelSettings({ provider, model }).supportsNativeTools, true, model)
      assert.equal(resolveOrchestratorMode({ provider, model }), 'tools', model)
    }
  })

  it('chooses JSON for unsupported combinations and honors explicit modes', () => {
    for (const [provider, model] of unsupported) {
      assert.equal(getAiModelSettings({ provider, model }).supportsNativeTools, false, model)
      assert.equal(resolveOrchestratorMode({ provider, model }, 'auto'), 'json', model)
    }
    assert.equal(
      resolveOrchestratorMode({ provider: 'ollama', model: 'unknown' }, 'tools'),
      'tools',
    )
    assert.equal(resolveOrchestratorMode(aiConfig, 'json'), 'json')
  })
})

describe('native orchestrator transport', () => {
  it('streams reasoning, collects parallel search and read calls, and builds reusable history', async () => {
    const { transport, requests } = mockTransport(
      { mode: 'tools', canRead: true },
      [
        { type: 'reasoning', textDelta: 'Need more evidence.' },
        call('plan_search', 'search-1', { ...search, parentNodeId: ' root ' }),
        call('read_sources', 'read-1', read),
        end('tool-calls'),
      ],
      [call('finish_research', 'done', {}), end('tool-calls')],
    )
    const signal = new AbortController().signal
    const turn = transport.runTurn({ ...turnInput, signal })
    assert.deepEqual(turn.getMessagesToAppend(), [])
    assert.deepEqual(await collect(turn.events), [
      { type: 'reasoning', delta: 'Need more evidence.' },
      {
        type: 'decision',
        value: {
          decision: 'continue',
          gaps: [],
          nextTasks: [
            { ...search, action: 'search' },
            { ...read, action: 'read' },
          ],
        },
      },
    ])

    const request = requests[0]
    assert.equal(request.maxTokens, 512)
    assert.equal(request.abortSignal, signal)
    assert.deepEqual(request.prompt, [
      { role: 'system', content: system },
      { role: 'user', content: [{ type: 'text', text: userContent }], providerMetadata: undefined },
    ])
    assert.equal(request.mode.type, 'regular')
    assert.deepEqual(request.mode.toolChoice, { type: 'required' })
    assert.deepEqual(
      request.mode.tools?.map(({ name }) => name),
      ['plan_search', 'finish_research', 'read_sources'],
    )
    const [searchTool, , readTool] = request.mode.tools ?? []
    assert.equal(searchTool?.type, 'function')
    assert.equal(readTool?.type, 'function')
    assert.deepEqual(searchTool.parameters.required, ['query', 'researchGoal', 'parentNodeId'])
    assert.deepEqual(readTool.parameters.properties?.urls, {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      items: { type: 'string', format: 'uri' },
    })

    const history = turn.getMessagesToAppend('Queued.')
    assert.deepEqual(
      history.map(({ role }) => role),
      ['user', 'assistant', 'tool'],
    )
    assert.deepEqual(history[2], {
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: 'search-1', toolName: 'plan_search', result: 'Queued.' },
        { type: 'tool-result', toolCallId: 'read-1', toolName: 'read_sources', result: 'Queued.' },
      ],
    })
    const nextTurn = transport.runTurn({ ...turnInput, messages: history })
    assert.deepEqual(await collect(nextTurn.events), [{ type: 'decision', value: finishDecision }])
    assert.deepEqual(
      requests[1].prompt.map(({ role }) => role),
      ['system', 'user', 'assistant', 'tool', 'user'],
    )
  })

  it('resends DeepSeek tool reasoning in the actual provider request', async () => {
    const requests: Array<{ messages: Array<Record<string, unknown>> }> = []
    const model = 'deepseek-v4-pro'
    const reasoning = 'Check the missing evidence before planning.'
    const transport = createOrchestratorTransport({
      aiConfig: {
        provider: 'deepseek',
        model,
        apiKey: 'test-key',
        async fetch(_url, init) {
          requests.push(JSON.parse(String(init?.body)))
          const first = requests.length === 1
          const parts = [
            { delta: { reasoning_content: reasoning }, finish_reason: null },
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: first ? 'search-1' : 'finish-1',
                    type: 'function',
                    function: {
                      name: first ? 'plan_search' : 'finish_research',
                      arguments: JSON.stringify(first ? search : {}),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
            { delta: {}, finish_reason: 'tool_calls' },
          ]
          const chunks = parts.map(
            (part) =>
              `data: ${JSON.stringify({ id: 'mock', created: 1, model, choices: [{ index: 0, ...part }] })}\n\n`,
          )
          return new Response(chunks.join('') + 'data: [DONE]\n\n', {
            headers: { 'Content-Type': 'text/event-stream' },
          })
        },
      },
      system,
    })
    const first = transport.runTurn(turnInput)
    assert.equal((await collect(first.events)).at(-1)?.type, 'decision')
    const second = transport.runTurn({ ...turnInput, messages: first.getMessagesToAppend() })
    assert.deepEqual((await collect(second.events)).at(-1), {
      type: 'decision',
      value: finishDecision,
    })
    const assistant = requests[1]?.messages.find(({ role }) => role === 'assistant')
    assert.equal(assistant?.reasoning_content, reasoning)
    assert.ok(Array.isArray(assistant?.tool_calls))
  })

  it('maps a finish call and omits read_sources with reading disabled', async () => {
    const finish = { stopReason: 'Enough evidence.', gaps: ['Regional differences'] }
    const { transport, requests } = mockTransport({ mode: 'tools', canRead: false }, [
      call('finish_research', 'done', finish),
      end('tool-calls'),
    ])
    const turn = transport.runTurn(turnInput)
    assert.deepEqual(await collect(turn.events), [
      { type: 'decision', value: { ...finishDecision, ...finish } },
    ])
    const { mode } = requests[0]
    assert.equal(mode.type, 'regular')
    assert.deepEqual(
      mode.tools?.map(({ name }) => name),
      ['plan_search', 'finish_research'],
    )
  })

  it('honors an explicit finish call alongside continuation calls and acknowledges every call', async () => {
    const { transport } = mockTransport({ mode: 'tools' }, [
      call('plan_search', 'search-1', search),
      call('finish_research', 'done', {}),
      end('tool-calls'),
    ])
    const turn = transport.runTurn(turnInput)
    assert.deepEqual(await collect(turn.events), [{ type: 'decision', value: finishDecision }])
    const results = turn.getMessagesToAppend().at(-1)
    assert.equal(results?.role, 'tool')
    assert.deepEqual(
      results.content.map(({ toolCallId }) => toolCallId),
      ['search-1', 'done'],
    )
  })

  it('rejects invalid tool arguments without committing a partial decision or downgrading', async () => {
    const { transport, requests } = mockTransport({ canRead: true }, [
      call('plan_search', 'search-1', search),
      call('read_sources', 'read-1', {
        ...read,
        urls: [...read.urls, 'https://example.net/extra'],
      }),
      end('tool-calls'),
    ])
    const turn = transport.runTurn(turnInput)
    assert.deepEqual(
      (await collect(turn.events)).map(({ type }) => type),
      ['error'],
    )
    assert.deepEqual(turn.getMessagesToAppend(), [])
    assert.equal(transport.getActiveMode(), 'tools')
    assert.equal(requests.length, 1)
  })

  it('rejects a truncated native turn even after receiving a valid tool call', async () => {
    const { transport } = mockTransport({}, [
      call('plan_search', 'search-1', search),
      end('length'),
    ])
    const turn = transport.runTurn(turnInput)
    assert.deepEqual(await collect(turn.events), [
      { type: 'bad-end', rawText: '', finishReason: 'length' },
    ])
    assert.deepEqual(turn.getMessagesToAppend(), [])
  })
})

describe('JSON orchestrator transport', () => {
  it('streams reasoning and commits a final JSON decision with the schema instruction', async () => {
    const value = { decision: 'continue', nextTasks: [{ ...search, action: 'search' }], gaps: [] }
    const json = JSON.stringify(value)
    const { transport, requests } = mockTransport({ mode: 'json' }, [
      { type: 'reasoning', textDelta: 'Check a primary source.' },
      text(json.slice(0, 32)),
      text(json.slice(32)),
      end(),
    ])
    const turn = transport.runTurn(turnInput)
    const events = turn.events
    assert.deepEqual(await events.next(), {
      done: false,
      value: { type: 'reasoning', delta: 'Check a primary source.' },
    })
    assert.deepEqual(turn.getMessagesToAppend(), [])
    assert.deepEqual(await collect(events), [{ type: 'decision', value }])
    const [request] = requests
    assert.equal(request.mode.type, 'regular')
    assert.equal(request.mode.tools, undefined)
    const content = `${userContent}\n\n${jsonSchemaInstruction}`
    assert.deepEqual(turn.getMessagesToAppend(), [
      { role: 'user', content },
      { role: 'assistant', content: json },
    ])
    assert.deepEqual(request.prompt.at(-1), {
      role: 'user',
      content: [{ type: 'text', text: content }],
      providerMetadata: undefined,
    })
  })

  it('uses the provided parser on complete JSON and validates the normalized result', async () => {
    const json = '```json\n{"stop":true}\n```'
    const { transport } = mockTransport({ mode: 'json' }, [text(json), end()])
    const turn = transport.runTurn({
      ...turnInput,
      parseJsonTurn(value) {
        assert.deepEqual(value, { stop: true })
        return { decision: 'finish', nextTasks: [], gaps: ['Open question'] }
      },
    })
    assert.deepEqual(await collect(turn.events), [
      { type: 'decision', value: { ...finishDecision, gaps: ['Open question'] } },
    ])
  })

  it('rejects repaired, schema-invalid, and output-limited JSON', async () => {
    const validJson = JSON.stringify(finishDecision)
    const cases = [
      [validJson.slice(0, -1), 'stop'],
      ['{"decision":"continue","gaps":[],"nextTasks":[{"action":"search"}]}', 'stop'],
      [validJson, 'length'],
    ] as const
    for (const [rawText, finishReason] of cases) {
      const { transport } = mockTransport({ mode: 'json' }, [text(rawText), end(finishReason)])
      const turn = transport.runTurn(turnInput)
      assert.deepEqual(await collect(turn.events), [{ type: 'bad-end', rawText, finishReason }])
      assert.deepEqual(turn.getMessagesToAppend(), [])
    }
  })
})

describe('orchestrator transport fallback', () => {
  it('recognizes unsupported tool features and excludes unrelated validation errors', () => {
    assert.equal(isUnsupportedToolsError(apiError(422, 'Function calling is not available')), true)
    assert.equal(
      isUnsupportedToolsError(
        apiError(400, 'Bad request', '{"error":{"message":"Unknown parameter: tool_choice"}}'),
      ),
      true,
    )
    assert.equal(
      isUnsupportedToolsError({ error: { message: 'This model does not support tools' } }),
      true,
    )
    assert.equal(isUnsupportedToolsError(apiError(400, 'The URL scheme is not supported')), false)
    assert.equal(
      isUnsupportedToolsError(apiError(422, 'Invalid value in tools[0].function.name')),
      false,
    )
    assert.equal(
      isUnsupportedToolsError(new DOMException('tool_choice not supported', 'AbortError')),
      false,
    )
  })

  const jsonReply = [text(JSON.stringify(finishDecision)), end()]
  const unsupportedChoice = apiError(
    400,
    'Bad request',
    '{"error":{"message":"tool_choice is not supported"}}',
  )

  it('retries an auto turn with the same input and remains in JSON mode for later turns', async () => {
    const { transport, requests } = mockTransport({}, unsupportedChoice, jsonReply, jsonReply)
    assert.equal(transport.getActiveMode(), 'tools')
    const messages: CoreMessage[] = [
      { role: 'user', content: 'Initial research.' },
      { role: 'assistant', content: 'Initial plan.' },
    ]
    const turn = transport.runTurn({ ...turnInput, messages })
    assert.deepEqual(await collect(turn.events), [{ type: 'decision', value: finishDecision }])
    assert.equal(transport.getActiveMode(), 'json')
    const nextTurn = transport.runTurn({
      ...turnInput,
      messages: [...messages, ...turn.getMessagesToAppend()],
    })
    assert.deepEqual(await collect(nextTurn.events), [{ type: 'decision', value: finishDecision }])
    assert.equal(requests.length, 3)
    const [native, fallback, later] = requests
    assert.deepEqual(native.prompt.slice(0, -1), fallback.prompt.slice(0, -1))
    assert.equal(native.mode.type, 'regular')
    assert.equal(fallback.mode.type, 'regular')
    assert.equal(later.mode.type, 'regular')
    assert.ok(native.mode.tools?.length)
    assert.equal(fallback.mode.tools, undefined)
    assert.equal(later.mode.tools, undefined)
  })

  it('downgrades on an unsupported streamed error after reasoning', async () => {
    const { transport } = mockTransport(
      { mode: 'auto' },
      [
        { type: 'reasoning', textDelta: 'Starting research.' },
        { type: 'error', error: apiError(422, 'Function calling is not supported') },
      ],
      jsonReply,
    )
    assert.deepEqual(await collect(transport.runTurn(turnInput).events), [
      { type: 'reasoning', delta: 'Starting research.' },
      { type: 'decision', value: finishDecision },
    ])
    assert.equal(transport.getActiveMode(), 'json')
  })

  it('keeps explicit tools mode and surfaces the unsupported-tools error', async () => {
    const { transport, requests } = mockTransport({ mode: 'tools' }, unsupportedChoice)
    assert.deepEqual(await collect(transport.runTurn(turnInput).events), [
      { type: 'error', message: 'The AI provider rejected the request (HTTP 400).' },
    ])
    assert.equal(transport.getActiveMode(), 'tools')
    assert.equal(requests.length, 1)
  })

  for (const status of [401, 403, 429, 500, 503]) {
    it(`does not downgrade on HTTP ${status}`, async () => {
      const error = apiError(status, 'Tools are not supported')
      assert.equal(isUnsupportedToolsError(error), false)
      assert.equal(isUnsupportedToolsError({ code: status, message: error.message }), false)
      const { transport, requests } = mockTransport({ mode: 'auto' }, error)
      assert.deepEqual(await collect(transport.runTurn(turnInput).events), [
        { type: 'error', message: `The AI provider rejected the request (HTTP ${status}).` },
      ])
      assert.equal(transport.getActiveMode(), 'tools')
      assert.equal(requests.length, 1)
    })
  }

  it('does not downgrade or request the model when the turn is aborted', async () => {
    const { transport, requests } = mockTransport({ mode: 'auto' })
    const signal = AbortSignal.abort(new DOMException('tool_choice not supported', 'AbortError'))
    assert.deepEqual(await collect(transport.runTurn({ ...turnInput, signal }).events), [
      { type: 'error', message: 'tool_choice not supported' },
    ])
    assert.equal(transport.getActiveMode(), 'tools')
    assert.equal(requests.length, 0)
  })

  it('does not downgrade when a started provider request aborts', async () => {
    const { transport, requests } = mockTransport(
      { mode: 'auto' },
      new DOMException('The model request was aborted.', 'AbortError'),
    )
    assert.deepEqual(await collect(transport.runTurn(turnInput).events), [
      { type: 'error', message: 'The model request was aborted.' },
    ])
    assert.equal(transport.getActiveMode(), 'tools')
    assert.equal(requests.length, 1)
  })
})
