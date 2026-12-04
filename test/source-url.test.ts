import assert from 'node:assert/strict'
import { it } from 'node:test'
import { cleanSearchResults, isReadableUrl, normalizeReadableUrl } from '~~/shared/utils/source-url'

const result = (url: string, title = url) => ({ url, title, content: title })

it('strips tracker keys and fragments while retaining functional query pairs as written', () => {
  assert.equal(
    normalizeReadableUrl(
      'https://EXAMPLE.com:443/docs?version=1&ref=explainx&token=x%20y~z&%55TM_source=search&version=2&FBCLID=a&gclid=b&msclkid=c&referrer=kept#top',
    ),
    'https://example.com/docs?version=1&token=x%20y~z&version=2&referrer=kept',
  )
  assert.equal(
    normalizeReadableUrl('https://example.com/docs?ref=explainx'),
    'https://example.com/docs',
  )
  assert.notEqual(
    normalizeReadableUrl('https://example.com/docs?sha=one'),
    normalizeReadableUrl('https://example.com/docs?sha=two'),
  )
})

it('rejects malformed, non-web, credentialed and template URLs', () => {
  const bad = [
    'invalid',
    'file:///tmp/doc',
    'https://user:password@example.com/a',
    'https://example.com/{{ revealButtonHref }}',
    'https://example.com/%7B%7B',
    'https://example.com/?next=%7b%7brevealButtonHref%7d%7d',
  ]
  assert.ok(bad.every((url) => !isReadableUrl(url) && normalizeReadableUrl(url) === undefined))
  assert.deepEqual(cleanSearchResults(bad.map((url) => result(url))), [])
})

it('folds URL aliases and GitHub snapshots in provider order, preserving exact result URLs', () => {
  const firstSha = 'a'.repeat(40)
  const secondSha = 'B'.repeat(40)
  const thirdSha = 'c'.repeat(40)
  const first = Object.freeze(
    result(`https://github.com/Tool/Repo/blob/${firstSha}/docker-compose.yml?ref=explainx`),
  )
  const otherSnapshots = [
    result(`https://github.com/tool/repo/blob/${secondSha}/docker-compose.yml`),
    result(`https://github.com/tool/repo/blob/${thirdSha}/docker-compose.yml`),
  ]
  const distinct = [
    result(`https://github.com/tool/repo/blob/${secondSha}/Docker-compose.yml`),
    result(`https://github.com/tool/repo/blob/${secondSha}/LICENSE`),
    result(`https://github.com/other/repo/blob/${secondSha}/docker-compose.yml`),
    result('https://github.com/tool/repo/blob/main/docker-compose.yml'),
    result(`https://example.com/tool/repo/blob/${secondSha}/docker-compose.yml`),
  ]
  const alias = result(first.url.replace('?ref=explainx', '#contents'), 'alias')
  const inputs = Object.freeze([first, ...otherSnapshots, alias, ...distinct])
  const cleaned = cleanSearchResults(inputs)
  assert.deepEqual(cleaned, [first, ...distinct])
  assert.equal(cleaned[0], first)
  assert.deepEqual(cleanSearchResults(inputs, { foldGithubSnapshots: false }), [
    first,
    ...otherSnapshots,
    ...distinct,
  ])
})

it('demotes mirrors only when a likely English main page or preferred language is available', () => {
  const ru = result('https://example.com/ru/skills/example?ref=search')
  const bg = result('https://example.com/bg/skills/example')
  const tr = result('https://other.example/tr/skills/example')
  const main = result('https://example.com/skills/example')
  const en = result('https://other.example/en/skills/example')
  const zh = result('https://publisher.example/zh-Hans-CN/docs')
  const unrelated = result('https://example.com/other')
  const repo = result('https://github.com/tr/skills')
  assert.deepEqual(cleanSearchResults([ru, tr, bg, unrelated]), [ru, tr, bg, unrelated])
  assert.deepEqual(cleanSearchResults([ru, tr, bg, main, en]), [main, en, ru, tr, bg])
  assert.deepEqual(
    cleanSearchResults([ru, tr, bg, unrelated, repo, zh], { targetLanguage: 'zh_CN' }),
    [unrelated, repo, zh, ru, tr, bg],
  )
})

it('folds mobile and desktop mirrors of the same page, preferring the desktop URL', () => {
  const smzdmMobile = result('https://post.m.smzdm.com/p/aqrnw6zk', 'SMZDM Mobile')
  const smzdmDesktop = result('https://post.smzdm.com/p/aqrnw6zk', 'SMZDM Desktop')
  const wikiMobile = result('https://en.m.wikipedia.org/wiki/AITO_M7', 'Wiki Mobile')
  const wikiDesktop = result('https://en.wikipedia.org/wiki/AITO_M7', 'Wiki Desktop')
  const huxiuMobile = result('https://m.huxiu.com/article/4845665.html', 'Huxiu Mobile')
  const huxiuDesktop = result('https://www.huxiu.com/article/4845665.html', 'Huxiu Desktop')
  const standaloneMobile = result('https://m.example.org/news/1', 'Standalone Mobile')

  const cleaned = cleanSearchResults([
    smzdmMobile,
    smzdmDesktop,
    wikiDesktop,
    wikiMobile,
    huxiuMobile,
    huxiuDesktop,
    standaloneMobile,
  ])
  assert.deepEqual(cleaned, [smzdmDesktop, wikiDesktop, huxiuDesktop, standaloneMobile])
})
