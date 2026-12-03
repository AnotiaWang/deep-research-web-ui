import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  detectTextLanguage,
  languagePrompt,
  learningExtractorSystemPrompt,
  reportSystemPrompt,
  resolveConversationLanguage,
  resolveResponseLanguage,
} from '../lib/prompt.ts'

describe('resolveResponseLanguage', () => {
  it('maps locale codes and display names to stable language names', () => {
    assert.equal(resolveResponseLanguage('zh'), '中文')
    assert.equal(resolveResponseLanguage('en'), 'English')
    assert.equal(resolveResponseLanguage('nl'), 'Nederlands')
    assert.equal(resolveResponseLanguage('ko'), '한국어')
    assert.equal(resolveResponseLanguage('中文'), '中文')
    assert.equal(resolveResponseLanguage('English'), 'English')
    assert.equal(resolveResponseLanguage('Korean'), '한국어')
  })
})

describe('resolveConversationLanguage', () => {
  it('detects CJK scripts and confident English without tagging ambiguous Latin text', () => {
    assert.equal(detectTextLanguage('请调查半导体行业的最新进展。'), 'zh')
    assert.equal(detectTextLanguage('生成AIについて調査してください。'), 'ja')
    assert.equal(detectTextLanguage('재생 에너지 동향을 조사해 주세요.'), 'ko')
    assert.equal(detectTextLanguage('What are the latest semiconductor developments?'), 'en')
    assert.equal(detectTextLanguage('Wat zijn de nieuwste ontwikkelingen?'), 'nl')
    assert.equal(detectTextLanguage('React 19'), undefined)
    assert.equal(detectTextLanguage('https://example.com/and/the'), undefined)
    assert.equal(resolveConversationLanguage(['Wat is de beste optie?'], 'nl-NL'), 'nl-NL')
  })

  it('uses the newest detectable language, explicit instructions and then the locale', () => {
    assert.equal(resolveConversationLanguage(['请调查芯片行业', '2026'], 'en'), 'zh')
    assert.equal(
      resolveConversationLanguage(['请调查芯片行业', 'Explain the findings.'], 'zh'),
      'en',
    )
    assert.equal(resolveConversationLanguage(['请用英文回答'], 'zh'), 'en')
    assert.equal(resolveConversationLanguage(['Please answer in Chinese.'], 'en'), 'zh')
    assert.equal(resolveConversationLanguage(['请用英文回答'], 'en', 'ko'), 'ko')
    assert.equal(resolveConversationLanguage(['2026'], 'nl'), 'nl')
  })
})

describe('languagePrompt', () => {
  it('uses natural language names for locale codes', () => {
    assert.match(languagePrompt('zh'), /^Respond in 中文\./)
    assert.match(languagePrompt('en'), /^Respond in English\./)
    assert.match(languagePrompt('ko'), /^Respond in 한국어\./)
  })

  it('adds CJK spacing guidance for Chinese locales and names', () => {
    assert.match(languagePrompt('zh'), /中文和英文之间添加适当的空格/)
    assert.match(languagePrompt('中文'), /中文和英文之间添加适当的空格/)
    assert.equal(languagePrompt('en').includes('中文和英文'), false)
  })
})

describe('task-specific system prompts', () => {
  it('keeps extraction and reporting grounded, not speculative', () => {
    assert.match(learningExtractorSystemPrompt(), /Never invent URLs/)
    assert.match(reportSystemPrompt(), /Do not speculate beyond the learnings/)
    assert.equal(learningExtractorSystemPrompt().includes('source is irrelevant'), false)
    assert.equal(reportSystemPrompt().includes('high levels of speculation'), false)
  })
})
