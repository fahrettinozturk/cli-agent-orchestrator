// Copy terminal output: the buffer-to-text conversion, the clipboard helper
// and its fallback, the button's feedback, and the full-screen TerminalView.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'

const session = vi.hoisted(() => ({
  getText: vi.fn(() => 'line one\nline two'),
  focus: vi.fn(),
  fit: vi.fn(),
  dispose: vi.fn(),
}))
vi.mock('../components/terminal/xtermSession', async importOriginal => {
  const real = await importOriginal<typeof import('../components/terminal/xtermSession')>()
  return {
    ...real,
    createXtermSession: (terminalId: string) => ({
      terminalId, element: document.createElement('div'), closed: false, setFontSize: () => {}, ...session,
    }),
  }
})
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

import { bufferText, type TextBuffer } from '../components/terminal/xtermSession'
import { CopyTerminalButton, copyTextToClipboard } from '../components/terminal/CopyTerminalButton'
import { TerminalView } from '../components/TerminalView'

function buffer(rows: Array<{ text: string; wrapped?: boolean }>): TextBuffer {
  return {
    length: rows.length,
    getLine: y => rows[y] && {
      isWrapped: !!rows[y].wrapped,
      translateToString: (trimRight?: boolean) => (trimRight ? rows[y].text.replace(/\s+$/, '') : rows[y].text),
    },
  }
}

let writeText: ReturnType<typeof vi.fn>
function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value })
}

beforeEach(() => {
  writeText = vi.fn().mockResolvedValue(undefined)
  setClipboard({ writeText })
  session.getText.mockClear()
  session.getText.mockImplementation(() => 'line one\nline two')
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'clipboard')
  Reflect.deleteProperty(document, 'execCommand')
})

describe('bufferText', () => {
  it('keeps hard line breaks and joins soft-wrapped rows into one line', () => {
    expect(bufferText(buffer([
      { text: '$ ls   ' },
      { text: 'a-very-long-line-that-' },
      { text: 'wrapped here ', wrapped: true },
      { text: '' },
      { text: 'done' },
    ]))).toBe('$ ls\na-very-long-line-that-wrapped here\n\ndone')
  })

  it('keeps a space that falls exactly on the wrap point', () => {
    expect(bufferText(buffer([{ text: 'hello ' }, { text: 'world', wrapped: true }]))).toBe('hello world')
  })

  it('drops the empty rows below the last output', () => {
    expect(bufferText(buffer([{ text: 'out' }, { text: '   ' }, { text: '' }]))).toBe('out')
    expect(bufferText(buffer([]))).toBe('')
  })
})

describe('copyTextToClipboard', () => {
  it('uses the Clipboard API', async () => {
    await copyTextToClipboard('x\ny')
    expect(writeText).toHaveBeenCalledWith('x\ny')
  })

  it('falls back to execCommand when the Clipboard API is missing or refused', async () => {
    const exec = vi.fn(() => true)
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })
    setClipboard(undefined)
    await copyTextToClipboard('a')
    writeText.mockRejectedValueOnce(new Error('denied'))
    setClipboard({ writeText })
    await copyTextToClipboard('b')
    expect(exec).toHaveBeenCalledTimes(2)
    expect(exec).toHaveBeenCalledWith('copy')
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('rejects when no way to copy works', async () => {
    setClipboard(undefined)
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false })
    await expect(copyTextToClipboard('a')).rejects.toThrow()
  })
})

describe('CopyTerminalButton', () => {
  it('copies the text and says so, then returns to its label', async () => {
    vi.useFakeTimers()
    render(<CopyTerminalButton getText={() => 'out\nmore'} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy terminal output' })) })
    expect(writeText).toHaveBeenCalledWith('out\nmore')
    expect(screen.getByText('Copied')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Terminal output copied')
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(screen.getByText('Copy output')).toBeInTheDocument()
  })

  it('reports a failed copy', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false })
    render(<CopyTerminalButton getText={() => 'out'} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy terminal output' })) })
    expect(screen.getByRole('button', { name: 'Copy terminal output' })).toHaveTextContent('Copy failed')
    expect(screen.getByRole('status')).toHaveTextContent('Copy failed')
  })

  it('says when there is nothing to copy, without touching the clipboard', async () => {
    render(<CopyTerminalButton getText={() => undefined} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy terminal output' })) })
    expect(screen.getByRole('button', { name: 'Copy terminal output' })).toHaveTextContent('Nothing to copy')
    expect(writeText).not.toHaveBeenCalled()
  })

  it('compact shows only the icon until clicked, then the result as text', async () => {
    render(<CopyTerminalButton compact getText={() => 'out'} />)
    expect(screen.queryByText('Copy output')).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy terminal output' })) })
    expect(screen.getByText('Copied')).toBeInTheDocument()
  })
})

describe('TerminalView', () => {
  it('has Copy output in its header, which copies the session text', async () => {
    render(<TerminalView terminalId="t1" onClose={() => {}} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy terminal output' })) })
    expect(session.getText).toHaveBeenCalled()
    expect(writeText).toHaveBeenCalledWith('line one\nline two')
    expect(screen.getByText('Copied')).toBeInTheDocument()
  })
})
