import type { H3Event } from 'h3'
import { abortable } from '~~/shared/utils/abort'
import { getStreamErrorMessage } from '~~/shared/utils/stream-error'
import { createRequestAbort, serverOperationTimeout } from '~~/server/utils/request-abort'

export function createSSEWriter(
  controller: ReadableStreamDefaultController<Uint8Array>,
  canWrite: () => boolean,
) {
  const encoder = new TextEncoder()
  let closed = false
  let stopHeartbeat: (() => void) | undefined

  function enqueue(frame: () => string) {
    if (closed || !canWrite()) return false

    try {
      controller.enqueue(encoder.encode(frame()))
      return true
    } catch {
      close()
      return false
    }
  }

  function write(value: unknown) {
    return enqueue(() => `data: ${JSON.stringify(value)}\n\n`)
  }

  function writeComment(comment = 'keepalive') {
    return enqueue(() => `: ${comment.replace(/[\r\n]/g, ' ')}\n\n`)
  }

  function startHeartbeat(intervalMs = 15_000) {
    stopHeartbeat?.()
    if (closed) return () => {}
    const timer = setInterval(() => {
      if (!writeComment()) stop()
    }, intervalMs)
    timer.unref?.()
    function stop() {
      clearInterval(timer)
      if (stopHeartbeat === stop) stopHeartbeat = undefined
    }
    stopHeartbeat = stop
    return stop
  }

  function close() {
    stopHeartbeat?.()
    if (closed) return
    closed = true
    if (!canWrite()) return

    try {
      controller.close()
    } catch {
      // The client can cancel the stream between canWrite() and close().
    }
  }

  return { write, writeComment, startHeartbeat, close }
}

/** Error prose is bounded by the existing redactor; omit upstream/proxy URLs as well. */
export function sanitizeAgentStreamError(error: unknown) {
  return getStreamErrorMessage({ error }).replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s"'`<>]+/gi, '[URL]')
}

export function createAgentSSEStream<T>(
  event: H3Event,
  clientTimeoutMs: number,
  options: {
    run: (write: (frame: T) => boolean, signal: AbortSignal) => Promise<void>
    timeoutFrame: T
    errorFrame: (error: unknown) => T
    close?: () => Promise<void>
  },
) {
  setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
  setHeader(event, 'Cache-Control', 'no-cache, no-transform')
  setHeader(event, 'Connection', 'keep-alive')
  setHeader(event, 'X-Accel-Buffering', 'no')

  const request = createRequestAbort(event, serverOperationTimeout(clientTimeoutMs))
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const writer = createSSEWriter(controller, request.canWrite)
      writer.startHeartbeat()
      const write = (frame: T) => !request.signal.aborted && writer.write(frame)
      // Keep start synchronous so stream cancellation works while an upstream read is pending.
      void (async () => {
        try {
          await abortable(options.run(write, request.signal), request.signal)
        } catch (error) {
          if (!request.signal.aborted) writer.write(options.errorFrame(error))
        } finally {
          if (request.reason() === 'timeout') writer.write(options.timeoutFrame)
          request.cleanup()
          writer.close()
          // A cleanup failure must not replace the result or leave the stream open.
          try {
            await options.close?.()
          } catch {
            // The provider may already have closed its connection on abort.
          }
        }
      })()
    },
    cancel() {
      request.abort('stream-cancel')
    },
  })
}
