import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test'

export { MockLanguageModelV3 }

export type MockModelCall = Parameters<MockLanguageModelV3['doStream']>[0]
type MockModelStream = Awaited<ReturnType<MockLanguageModelV3['doStream']>>
export type MockModelPart =
  MockModelStream['stream'] extends ReadableStream<infer Part> ? Part : never

export function modelStream(parts: MockModelPart[]): MockModelStream {
  return { stream: convertArrayToReadableStream(parts) }
}

export function modelText(delta: string, id = 'text'): MockModelPart[] {
  return [
    { type: 'text-start', id },
    { type: 'text-delta', id, delta },
    { type: 'text-end', id },
  ]
}

export function modelReasoning(delta: string, id = 'reasoning'): MockModelPart[] {
  return [
    { type: 'reasoning-start', id },
    { type: 'reasoning-delta', id, delta },
    { type: 'reasoning-end', id },
  ]
}

type FinishReason = Extract<MockModelPart, { type: 'finish' }>['finishReason']['unified']

export function modelFinish(unified: FinishReason = 'stop'): MockModelPart {
  return {
    type: 'finish',
    finishReason: { unified, raw: unified },
    usage: {
      inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 1, text: 1, reasoning: undefined },
    },
  }
}
