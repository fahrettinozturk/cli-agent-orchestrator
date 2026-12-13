// Copy terminal output: puts a terminal's scrollback and screen on the
// clipboard as plain text, for when selecting it with the mouse is unreliable
// (an agent's TUI that captures the mouse, or a long scrollback). Used by the
// full-screen TerminalView header and each Workspace pane header. It only reads
// the xterm buffer: no keystroke or command reaches the terminal.
import { useEffect, useRef, useState } from 'react'
import { Check, Copy, CircleAlert } from 'lucide-react'

type CopyState = 'idle' | 'copied' | 'empty' | 'failed'

const FEEDBACK_MS = 2000

/**
 * Write `text` to the clipboard. Uses the async Clipboard API, and falls back to
 * a hidden textarea and execCommand('copy') where that API is missing or refused,
 * as on a page served over plain HTTP from another machine. Rejects when neither
 * works.
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch { /* refused: try the fallback below */ }
  }
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-1000px'
  area.style.opacity = '0'
  const previous = document.activeElement as HTMLElement | null
  document.body.appendChild(area)
  try {
    area.select()
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
    if (!ok) throw new Error('Copy is not available in this browser')
  } finally {
    area.remove()
    previous?.focus?.()
  }
}

const LABELS: Record<CopyState, string> = {
  idle: 'Copy output',
  copied: 'Copied',
  empty: 'Nothing to copy',
  failed: 'Copy failed',
}

export function CopyTerminalButton({
  getText,
  compact = false,
}: {
  /** The terminal's text now, or undefined when it has no live session. */
  getText: () => string | undefined
  /** Icon only until clicked, for a narrow pane header; the result still shows as text. */
  compact?: boolean
}) {
  const [state, setState] = useState<CopyState>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  const show = (next: CopyState) => {
    setState(next)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setState('idle'), FEEDBACK_MS)
  }

  const copy = async () => {
    let text: string | undefined
    try {
      text = getText()
    } catch {
      show('failed')
      return
    }
    if (!text) {
      show('empty')
      return
    }
    try {
      await copyTextToClipboard(text)
      show('copied')
    } catch {
      show('failed')
    }
  }

  const Icon = state === 'copied' ? Check : state === 'failed' || state === 'empty' ? CircleAlert : Copy
  const tone = state === 'copied' ? 'text-emerald-400' : state === 'failed' ? 'text-red-400' : state === 'empty' ? 'text-amber-300' : 'text-gray-400 hover:text-white'
  return (
    <>
      <button
        type="button"
        onClick={e => { e.stopPropagation(); void copy() }}
        className={`inline-flex items-center gap-1 rounded-sm p-1 text-xs transition-colors ${tone}`}
        title="Copy terminal output (scrollback and screen) as plain text"
        aria-label="Copy terminal output"
      >
        <Icon size={compact ? 14 : 16} aria-hidden="true" />
        {(!compact || state !== 'idle') && <span>{LABELS[state]}</span>}
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {state === 'idle' ? '' : state === 'copied' ? 'Terminal output copied' : LABELS[state]}
      </span>
    </>
  )
}
