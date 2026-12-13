// One live xterm.js terminal bound to a CAO terminal's WebSocket.
//
// Shared by the full-screen TerminalView overlay and the Workspace panes so the
// theme, clipboard handling, input forwarding and resize protocol live in one
// place. The session owns its own DOM element: callers move that element into
// whatever container should show it. Re-parenting keeps the xterm buffer and the
// socket alive, which is what lets the Workspace switch agent tabs without
// reconnecting and losing scrollback.
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { terminalSocketUrl } from '../../api'

const TOUCH_TAP_SLOP_PX = 10

export interface XtermSession {
  readonly terminalId: string
  /** Host element; append it to a sized container to display the terminal. */
  readonly element: HTMLDivElement
  /** Refit to the current container size and tell the server the new size. */
  fit: () => void
  focus: () => void
  /** True once the socket has closed; the session can no longer reach the agent. */
  readonly closed: boolean
  /** Change the font size; refits so rows/cols follow (and tmux with them). */
  setFontSize: (px: number) => void
  /** The scrollback and screen as plain text, for Copy terminal output. */
  getText: () => string
  dispose: () => void
}

/** The slice of xterm's IBuffer that bufferText reads. */
export interface TextBuffer {
  readonly length: number
  getLine(y: number): { readonly isWrapped: boolean; translateToString(trimRight?: boolean): string } | undefined
}

/**
 * A terminal buffer as plain text: one line per logical line, so a line xterm
 * soft-wrapped at the terminal's width is joined back into one, and hard line
 * breaks stay. xterm stores characters, not the escape sequences that drew them,
 * so the text has no colours or cursor codes. Trailing spaces and the empty rows
 * below the last output are dropped.
 */
export function bufferText(buffer: TextBuffer): string {
  const lines: string[] = []
  let current = ''
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y)
    if (!line) continue
    // Keep the row's full width when the next row continues it, so a space at
    // the wrap point is not lost.
    const continues = !!buffer.getLine(y + 1)?.isWrapped
    current += line.translateToString(!continues)
    if (!continues) {
      lines.push(current)
      current = ''
    }
  }
  if (current) lines.push(current)
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}

export const DEFAULT_FONT_SIZE = 14

/** Marks the Workspace pool's off-screen holder; sessions inside it never fit. */
export const PARKED_ATTR = 'data-cao-parked'

export const XTERM_THEME = {
  background: '#0d1117',
  foreground: '#c9d1d9',
  cursor: '#58a6ff',
  selectionBackground: '#264f78',
  black: '#0d1117',
  red: '#ff7b72',
  green: '#3fb950',
  yellow: '#d29922',
  blue: '#58a6ff',
  magenta: '#bc8cff',
  cyan: '#39d353',
  white: '#c9d1d9',
}

export function createXtermSession(terminalId: string, fontSize = DEFAULT_FONT_SIZE): XtermSession {
  const element = document.createElement('div')
  element.style.position = 'absolute'
  element.style.inset = '0'

  const term = new Terminal({
    cursorBlink: true,
    fontSize,
    fontFamily: 'JetBrains Mono, Menlo, Monaco, Consolas, monospace',
    scrollback: 10000,
    theme: XTERM_THEME,
  })
  const fitAddon = new FitAddon()
  term.loadAddon(fitAddon)
  term.open(element)

  let touchY: number | null = null
  let touchStartY: number | null = null
  let touchPixels = 0
  let touchMoved = false
  const onTouchStart = (event: TouchEvent) => {
    touchY = event.touches.length === 1 ? event.touches[0].clientY : null
    touchStartY = touchY
    touchPixels = 0
    touchMoved = false
  }
  const onTouchMove = (event: TouchEvent) => {
    if (event.touches.length !== 1 || touchY === null) {
      touchY = null
      touchStartY = null
      return
    }
    const nextY = event.touches[0].clientY
    const movement = touchY - nextY
    touchY = nextY
    if (!touchMoved && Math.abs(touchStartY! - nextY) <= TOUCH_TAP_SLOP_PX) return
    if (movement === 0) return
    const scrollPixels = touchMoved ? movement : touchStartY! - nextY
    touchMoved = true
    event.preventDefault()
    if (term.modes.mouseTrackingMode === 'none') return
    touchPixels += scrollPixels
    const lineHeight = element.clientHeight / term.rows || term.options.fontSize! * (term.options.lineHeight ?? 1)
    const steps = Math.trunc(touchPixels / lineHeight)
    touchPixels -= steps * lineHeight
    const screen = term.element?.querySelector('.xterm-screen') ?? term.element
    for (let step = 0; step < Math.abs(steps); step++) {
      screen?.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaMode: WheelEvent.DOM_DELTA_LINE,
        deltaY: Math.sign(steps),
        clientX: event.touches[0].clientX,
        clientY: nextY,
      }))
    }
  }
  const onTouchEnd = (event: TouchEvent) => {
    if (event.touches.length === 0 && touchY !== null && !touchMoved) term.focus()
    touchY = null
    touchStartY = null
    touchPixels = 0
  }
  const onTouchCancel = () => {
    touchY = null
    touchStartY = null
    touchPixels = 0
    touchMoved = false
  }
  element.addEventListener('touchstart', onTouchStart)
  element.addEventListener('touchmove', onTouchMove, { passive: false })
  element.addEventListener('touchend', onTouchEnd)
  element.addEventListener('touchcancel', onTouchCancel)

  const ws = new WebSocket(terminalSocketUrl(terminalId))
  ws.binaryType = 'arraybuffer'

  const sendSize = () => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'resize', rows: term.rows, cols: term.cols }))
    }
  }

  // Every fit is sent to tmux as this client's size, and tmux sizes the agent's
  // window from its clients. So never fit while detached, hidden (0x0), or
  // parked off screen by the Workspace pool (PARKED_ATTR on an ancestor):
  // any of those would shrink the agent's real window to a sliver.
  const fit = () => {
    if (!element.isConnected || element.clientWidth === 0 || element.clientHeight === 0) return
    if (element.closest(`[${PARKED_ATTR}]`)) return
    fitAddon.fit()
    sendSize()
  }

  ws.onopen = () => fit()
  ws.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) term.write(new Uint8Array(e.data))
  }
  let closed = false
  ws.onclose = () => {
    closed = true
    term.write('\r\n\x1b[33m[Connection closed]\x1b[0m\r\n')
  }

  // Copy selection to clipboard on mouse-up
  term.onSelectionChange(() => {
    const selection = term.getSelection()
    if (selection) navigator.clipboard.writeText(selection).catch(() => {})
  })

  // Ctrl+Shift+C to copy selection
  term.attachCustomKeyEventHandler((e) => {
    if (e.ctrlKey && e.shiftKey && e.key === 'C') {
      const selection = term.getSelection()
      if (selection) navigator.clipboard.writeText(selection).catch(() => {})
      return false
    }
    return true
  })

  // onData handles ALL input including paste
  term.onData((data) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input', data }))
  })

  // Debounced so a drag-resize does not flood the socket
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  const resizeObserver = new ResizeObserver(() => {
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(fit, 50)
  })
  resizeObserver.observe(element)

  let disposed = false
  return {
    terminalId,
    element,
    get closed() {
      return closed
    },
    fit,
    focus: () => term.focus(),
    setFontSize: (px: number) => {
      if (term.options.fontSize === px) return
      term.options.fontSize = px
      fit()
    },
    // Reads xterm's buffer only: nothing is written to the socket.
    getText: () => bufferText(term.buffer.active),
    dispose: () => {
      if (disposed) return
      disposed = true
      clearTimeout(resizeTimer)
      resizeObserver.disconnect()
      element.removeEventListener('touchstart', onTouchStart)
      element.removeEventListener('touchmove', onTouchMove)
      element.removeEventListener('touchend', onTouchEnd)
      element.removeEventListener('touchcancel', onTouchCancel)
      ws.close()
      term.dispose()
      element.remove()
    },
  }
}
