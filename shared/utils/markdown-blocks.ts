import { Marked, type Token } from 'marked'

export const markdownLexerOptions = { gfm: true, breaks: true }

export const markdownParser = new Marked(markdownLexerOptions).use({
  tokenizer: {
    del(src) {
      const match = /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/.exec(src)
      // Returning false would fall back to Marked's single-tilde tokenizer.
      if (!match) return undefined
      const text = match[2]!
      return { type: 'del', raw: match[0], text, tokens: this.lexer.inlineTokens(text) }
    },
  },
})

export function isMarkdownBlock(token: Token) {
  return token.type !== 'space' && token.type !== 'def'
}

/** Zero-based top-level block IDs, excluding whitespace and link definitions. */
export function splitMarkdownBlocks(markdown: string) {
  return markdownParser
    .lexer(markdown)
    .filter(isMarkdownBlock)
    .map((token, id) => ({ id, markdown: token.raw, token }))
}
