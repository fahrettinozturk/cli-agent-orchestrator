// MarkdownDocument: a workflow-written Markdown text, such as an approval gate's
// plan, shown as a readable document.
//
// A deliberately small subset: headings (#, ##, ###), paragraphs, bullet and
// numbered lists, fenced code blocks, and inline `code` and **bold**. Everything
// is built as React elements from the text itself, never as HTML, so the text
// cannot inject markup or scripts. Nothing is dropped: a line this renderer does
// not understand is shown as a paragraph, as written. Fenced blocks longer than
// a few lines (such as a plan's canonical JSON) start folded.
//
// The renderer only changes how the text looks. What a person approves is the
// exact text, which the gate panel also shows verbatim behind "Exact text".

import { Fragment, type ReactNode } from 'react'

export type MarkdownBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'code'; lang: string; text: string }

const HEADING = /^(#{1,3})\s+(.*)$/
const BULLET = /^\s{0,3}[-*]\s+(.*)$/
const NUMBERED = /^\s{0,3}\d{1,4}[.)]\s+(.*)$/
const FENCE = /^\s{0,3}(```|~~~)\s*([\w+-]*)\s*$/

/** Split Markdown text into blocks. Total: every line ends up in some block. */
export function parseMarkdown(text: string): MarkdownBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MarkdownBlock[] = []
  let paragraph: string[] = []
  let list: { ordered: boolean; items: string[] } | null = null

  const flushParagraph = () => {
    if (paragraph.length) blocks.push({ kind: 'paragraph', text: paragraph.join('\n') })
    paragraph = []
  }
  const flushList = () => {
    if (list) blocks.push({ kind: 'list', ...list })
    list = null
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = FENCE.exec(line)
    if (fence) {
      flushParagraph()
      flushList()
      const body: string[] = []
      let j = i + 1
      while (j < lines.length && !new RegExp(`^\\s{0,3}${fence[1]}\\s*$`).test(lines[j])) body.push(lines[j++])
      blocks.push({ kind: 'code', lang: fence[2] || '', text: body.join('\n') })
      i = j // the closing fence (or past the end when the block is unterminated)
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      flushParagraph()
      flushList()
      blocks.push({ kind: 'heading', level: heading[1].length as 1 | 2 | 3, text: heading[2].trim() })
      continue
    }
    const bullet = BULLET.exec(line)
    const numbered = bullet ? null : NUMBERED.exec(line)
    if (bullet || numbered) {
      flushParagraph()
      const ordered = !!numbered
      if (list && list.ordered !== ordered) flushList()
      if (!list) list = { ordered, items: [] }
      list.items.push((bullet ?? numbered)![1])
      continue
    }
    if (!line.trim()) {
      flushParagraph()
      flushList()
      continue
    }
    // A continuation of a list item (indented), or of a paragraph.
    if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += `\n${line.trim()}`
      continue
    }
    flushList()
    paragraph.push(line)
  }
  flushParagraph()
  flushList()
  return blocks
}

/** `code` and **bold** inside a line, as React nodes. Anything else is plain text. */
export function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g
  let last = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = pattern.exec(text))) {
    if (match.index > last) out.push(text.slice(last, match.index))
    if (match[1] !== undefined) {
      out.push(<code key={key++} className="rounded bg-gray-800/80 px-1 py-px font-mono text-[0.85em] text-gray-100">{match[1]}</code>)
    } else {
      out.push(<strong key={key++} className="font-semibold text-white">{match[2]}</strong>)
    }
    last = match.index + match[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

const FOLD_CODE_LINES = 12

export function MarkdownDocument({ text, className = '' }: { text: string; className?: string }) {
  const blocks = parseMarkdown(text)
  return (
    <div className={`space-y-3 text-sm leading-relaxed text-gray-200 ${className}`} data-testid="markdown-document">
      {blocks.map((block, i) => {
        switch (block.kind) {
          case 'heading': {
            const cls = block.level === 1
              ? 'text-lg font-semibold text-white'
              : block.level === 2
                ? 'border-b border-gray-800 pb-1 pt-2 text-sm font-semibold uppercase tracking-wide text-amber-200'
                : 'text-sm font-semibold text-gray-100'
            const Tag = (`h${block.level + 2}` as 'h3' | 'h4' | 'h5')
            return <Tag key={i} className={cls}>{renderInline(block.text)}</Tag>
          }
          case 'paragraph':
            return (
              <p key={i} className="whitespace-pre-wrap break-words">
                {block.text.split('\n').map((line, j) => (
                  <Fragment key={j}>{j > 0 && <br />}{renderInline(line)}</Fragment>
                ))}
              </p>
            )
          case 'list': {
            const Tag = block.ordered ? 'ol' : 'ul'
            return (
              <Tag key={i} className={`${block.ordered ? 'list-decimal' : 'list-disc'} space-y-1 pl-6 marker:text-gray-500`}>
                {block.items.map((item, j) => (
                  <li key={j} className="whitespace-pre-wrap break-words pl-1">{renderInline(item)}</li>
                ))}
              </Tag>
            )
          }
          case 'code': {
            const lineCount = block.text.split('\n').length
            const pre = (
              <pre className="max-h-[28rem] overflow-auto whitespace-pre rounded-md border border-gray-800 bg-gray-950 p-3 font-mono text-xs text-gray-200">
                {block.text}
              </pre>
            )
            return lineCount > FOLD_CODE_LINES ? (
              <details key={i} className="rounded-md">
                <summary className="cursor-pointer select-none text-xs text-gray-400 hover:text-gray-200">
                  Show {block.lang ? `${block.lang} ` : ''}block ({lineCount} lines)
                </summary>
                <div className="mt-1">{pre}</div>
              </details>
            ) : (
              <Fragment key={i}>{pre}</Fragment>
            )
          }
        }
      })}
    </div>
  )
}
