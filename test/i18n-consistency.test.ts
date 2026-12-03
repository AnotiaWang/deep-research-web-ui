import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

function messageKeys(messages: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(messages).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key
    return value && typeof value === 'object'
      ? messageKeys(value as Record<string, unknown>, path)
      : [path]
  })
}

function readLocale(locale: string) {
  return JSON.parse(readFileSync(new URL(`../i18n/${locale}.json`, import.meta.url), 'utf8'))
}

describe('i18n consistency', () => {
  const reference = readLocale('zh')
  const expected = messageKeys(reference).sort()

  it('has workspace translations', () => {
    assert.ok(expected.includes('workspace.topbar.toggleSidebar'))
  })

  for (const locale of ['en', 'ko', 'nl']) {
    it(`${locale} has the same message keys as zh`, () => {
      assert.deepEqual(messageKeys(readLocale(locale)).sort(), expected)
    })
  }
})
