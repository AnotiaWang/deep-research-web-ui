type ResponseItem =
  | { type: 'reasoning'; id: string; encrypted_content: string }
  | { type: 'function_call'; id: string; call_id: string; name: string; arguments: string }
  | { type: 'message'; id: string; text: string }

export function mockResponsesStream(model: string, ...items: ResponseItem[]) {
  const chunks: object[] = [
    { type: 'response.created', response: { id: 'resp_mock', created_at: 1, model } },
  ]
  for (const [output_index, item] of items.entries()) {
    const added =
      item.type === 'reasoning'
        ? { ...item, encrypted_content: null }
        : item.type === 'function_call'
          ? { ...item, arguments: '' }
          : item
    chunks.push({ type: 'response.output_item.added', output_index, item: added })
    if (item.type === 'message') {
      chunks.push({ type: 'response.output_text.delta', item_id: item.id, delta: item.text })
    }
    const done = item.type === 'function_call' ? { ...item, status: 'completed' } : item
    chunks.push({ type: 'response.output_item.done', output_index, item: done })
  }
  chunks.push({ type: 'response.completed', response: {} })
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}
