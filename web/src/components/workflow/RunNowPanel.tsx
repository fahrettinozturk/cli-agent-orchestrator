// RunNowPanel: what a live run is doing now, and what it needs from the human,
// at the top of the run page.
//
// - One status for the run: Running, Waiting for your approval (a human gate is
//   pending; the gate panel is right below), Waiting for permission (a step's
//   agent stopped at a prompt) or Failed.
// - Per running step: its agent and provider, how long it has run, and the
//   latest agent activity. "Agent activity" is a change in what the agent wrote,
//   not a spinner or timer repaint: the screen is compared with spinner rows,
//   numbers and the footer taken out (activitySignature), so a screen that only
//   refreshes does not count. When the screen last refreshed is shown apart.
// - A step whose agent waits at a prompt (terminal status waiting_user_answer)
//   gets PromptResponder: the prompt as the agent shows it, and the provider's
//   own answers as buttons (Claude Code's numbered menu, Codex's approval
//   choices), read from GET /terminals/{id}/answer-options. An answer is sent
//   with the prompt's status generation and digest, so the server refuses it if
//   the prompt changed or was already answered. A choice that allows more than
//   this request (future requests, or another permission mode) asks once more.
//   Nothing is ever answered without a click. Prompts with no mapped answers
//   offer the arrow keys, Enter and Esc (also bound), and an interactive
//   terminal, as the Agents tab has it.
//
// The panel reads the step's read-only screen route every WATCH_MS while the
// step runs (it carries the terminal's status too); only answering a prompt
// uses the terminal's answer routes; it shows nothing once the run has ended (the
// failure detail and the result take over).

import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, CircleDot, Hand, Keyboard, Loader2, ShieldCheck, TerminalSquare } from 'lucide-react'
import { api, errorDetailText, type ApiError, type PromptOptions, type StepScreen } from '../../api'
import { TerminalView } from '../TerminalView'
import { ClockSince } from './runPageParts'

export const WATCH_MS = 3000

/** A running step the panel watches. */
export interface WatchedStep {
  id: string
  terminalId: string | null
  /** From the workflow spec, when it has one (YAML); a script step learns it from its terminal. */
  agent: string | null
  provider: string | null
  /** When the step started running (ms), when known. */
  since: number | null
}

export type StepAttention = 'permission' | null

// ── Activity: what the agent wrote, not what the screen repainted ───────────

// Rows that change while an agent works without writing anything: Claude Code's
// spinner and token counter, Codex's "Working (12s • esc to interrupt)", the
// footer hints, and blank rows.
const CHROME_ROW = /^\s*(?:[✶✢✽✻✳·*⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒•]\s.*(?:…|\.\.\.|esc to interrupt|\(\d)|.*esc to interrupt.*|.*\? for shortcuts.*|.*tokens?.*|[─━╌═_\-\s]*)$/i

/** The screen with spinner and footer rows, digits and trailing spaces taken out. */
export function activitySignature(screen: string): string {
  return screen
    .split('\n')
    .filter(line => !CHROME_ROW.test(line))
    .map(line => line.replace(/\d+/g, '#').trimEnd())
    .filter(Boolean)
    .join('\n')
}

/** The last line the agent wrote, for "Latest activity": not chrome, not the prompt box. */
export function latestActivityLine(screen: string): string | null {
  const lines = screen.split('\n').map(l => l.trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line || CHROME_ROW.test(line)) continue
    if (/^[│╭╰┃>❯›]\s*$/.test(line) || /^[╭╰│┃]/.test(line)) continue
    if (/^(?:❯|›|>)\s/.test(line) && i >= lines.length - 4) continue // the input prompt row
    return line.length > 160 ? `${line.slice(0, 157)}…` : line
  }
  return null
}

/** The terminal's live status, as the step screen route reports it. */
interface LiveTerminal {
  status: string | null
  status_generation: number | null
  provider: string | null
  agent_profile: string | null
}

interface StepWatch {
  terminal: LiveTerminal | null
  screen: string | null
  /** When the screen was last read (ms). */
  refreshedAt: number | null
  /** When what the agent wrote last changed (ms); null until a change was seen. */
  activityAt: number | null
  error: string | null
}

export function useStepWatch(runId: string, stepId: string, terminalId: string | null, enabled: boolean) {
  const [watch, setWatch] = useState<StepWatch>({ terminal: null, screen: null, refreshedAt: null, activityAt: null, error: null })
  const signature = useRef<string | null>(null)
  const key = `${runId}:${stepId}:${terminalId}`
  const current = useRef(key)
  current.current = key

  const read = useCallback(async () => {
    if (!terminalId) return
    const asked = key
    let screen: StepScreen
    try {
      screen = await api.getWorkflowStepScreen(runId, stepId)
    } catch (e) {
      if (current.current !== asked) return
      const err = e as ApiError
      setWatch(prev => ({ ...prev, error: err.status === 410 ? null : err.message || 'Could not read the step' }))
      return
    }
    if (current.current !== asked) return
    const now = Date.now()
    setWatch(prev => {
      const sig = activitySignature(screen.text)
      const activityAt = signature.current !== null && sig !== signature.current ? now : prev.activityAt
      signature.current = sig
      return {
        terminal: {
          status: screen.status ?? null,
          status_generation: screen.status_generation ?? null,
          provider: screen.provider ?? null,
          agent_profile: screen.agent_profile ?? null,
        },
        screen: screen.text,
        refreshedAt: now,
        activityAt,
        error: null,
      }
    })
  }, [key, runId, stepId, terminalId])

  useEffect(() => {
    signature.current = null
    setWatch({ terminal: null, screen: null, refreshedAt: null, activityAt: null, error: null })
  }, [key])

  useEffect(() => {
    if (!enabled || !terminalId) return
    void read()
    const timer = setInterval(() => void read(), WATCH_MS)
    return () => clearInterval(timer)
  }, [enabled, terminalId, read])

  return { ...watch, refresh: read }
}

// ── The panel ────────────────────────────────────────────────────────────────

export interface RunNowPanelProps {
  runId: string
  runEnded: boolean
  runState: string
  /** A human approval gate of this run is pending. */
  gatePending: boolean
  steps: WatchedStep[]
  /** Called with the steps that wait on the human now. */
  onAttention?: (attention: Record<string, string>) => void
}

const RUN_STATUS = {
  running: { label: 'Running', tone: 'border-sky-700/60 bg-sky-950/30 text-sky-200', Icon: Activity },
  approval: { label: 'Waiting for your approval', tone: 'border-amber-600/70 bg-amber-950/40 text-amber-100', Icon: ShieldCheck },
  permission: { label: 'Waiting for permission', tone: 'border-amber-600/70 bg-amber-950/40 text-amber-100', Icon: Hand },
  failed: { label: 'Failed', tone: 'border-red-700/60 bg-red-950/30 text-red-200', Icon: AlertTriangle },
} as const

export function runAttentionStatus(runState: string, gatePending: boolean, waitingSteps: number): keyof typeof RUN_STATUS | null {
  if (runState === 'failed') return 'failed'
  if (runState === 'completed' || runState === 'cancelled') return null
  if (gatePending) return 'approval'
  if (waitingSteps > 0) return 'permission'
  return 'running'
}

export function RunNowPanel({ runId, runEnded, runState, gatePending, steps, onAttention }: RunNowPanelProps) {
  const [waiting, setWaiting] = useState<Record<string, boolean>>({})
  const report = useCallback((stepId: string, isWaiting: boolean) => {
    setWaiting(prev => (!!prev[stepId] === isWaiting ? prev : { ...prev, [stepId]: isWaiting }))
  }, [])
  const ids = steps.map(s => s.id).join('\n')
  useEffect(() => setWaiting({}), [runId])
  useEffect(() => {
    if (!onAttention) return
    const live = new Set(ids.split('\n'))
    onAttention(Object.fromEntries(
      Object.entries(waiting).filter(([id, w]) => w && live.has(id)).map(([id]) => [id, 'Waiting for permission']),
    ))
  }, [waiting, ids, onAttention])

  if (runEnded) return null
  const waitingCount = steps.filter(s => waiting[s.id]).length
  const status = runAttentionStatus(runState, gatePending, waitingCount)
  if (!status) return null
  const view = RUN_STATUS[status]
  return (
    <section aria-label="What the run is doing now" className="shrink-0 space-y-2 border-b border-gray-800 px-5 py-3" data-testid="run-now">
      <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-2 ${view.tone}`} data-testid="run-now-status" data-status={status}>
        <view.Icon size={16} aria-hidden="true" className={status === 'running' ? 'animate-pulse' : undefined} />
        <span className="text-sm font-semibold">{view.label}</span>
        <span className="text-xs opacity-80">
          {status === 'approval' && 'Review the plan below, then approve or reject it.'}
          {status === 'permission' && 'An agent is waiting for your answer below.'}
          {status === 'running' && (steps.length ? `${steps.length === 1 ? 'Step' : 'Steps'} ${steps.map(s => s.id).join(', ')}` : 'Between steps')}
        </span>
      </div>
      {steps.map(step => (
        <WatchedStepRow key={`${runId}:${step.id}`} runId={runId} step={step} onWaiting={report} />
      ))}
    </section>
  )
}

function WatchedStepRow({ runId, step, onWaiting }: { runId: string; step: WatchedStep; onWaiting: (stepId: string, waiting: boolean) => void }) {
  const watch = useStepWatch(runId, step.id, step.terminalId, true)
  const status = watch.terminal?.status ?? null
  const isWaiting = status === 'waiting_user_answer'
  useEffect(() => { onWaiting(step.id, isWaiting) }, [step.id, isWaiting, onWaiting])
  useEffect(() => () => onWaiting(step.id, false), [step.id, onWaiting])

  const agent = step.agent ?? watch.terminal?.agent_profile ?? null
  const provider = step.provider ?? watch.terminal?.provider ?? null
  const latest = watch.screen ? latestActivityLine(watch.screen) : null
  return (
    <div className={`rounded-lg border px-3 py-2 ${isWaiting ? 'border-amber-600/70 bg-amber-950/20' : 'border-gray-800 bg-gray-900/40'}`} data-testid={`run-now-step-${step.id}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-400">
        <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-gray-100">
          {isWaiting ? <Hand size={14} aria-hidden="true" className="text-amber-300" /> : <Loader2 size={14} aria-hidden="true" className="animate-spin text-sky-300" />}
          {step.id}
        </span>
        {agent && <span>{agent}{provider ? ` · ${provider}` : ''}</span>}
        <span data-testid="run-now-step-status">{isWaiting ? 'Waiting for permission' : status === 'processing' ? 'Working' : status ? status.replace(/_/g, ' ') : 'Starting'}</span>
        {step.since != null && <span>running <ClockSince since={step.since} /></span>}
        <span title="When what the agent wrote last changed; spinner and timer repaints do not count">
          {watch.activityAt != null ? <>last agent activity <ClockSince since={watch.activityAt} /> ago</> : 'no new agent output since this page opened'}
        </span>
        {watch.refreshedAt != null && (
          <span className="text-gray-600" title="When this page last read the screen">screen read <ClockSince since={watch.refreshedAt} /> ago</span>
        )}
      </div>
      {latest && !isWaiting && (
        <p className="mt-1 truncate font-mono text-xs text-gray-300" data-testid="run-now-latest">
          <CircleDot size={11} aria-hidden="true" className="mr-1 inline text-gray-500" />{latest}
        </p>
      )}
      {watch.error && <p className="mt-1 text-xs text-gray-500">{watch.error}</p>}
      {isWaiting && step.terminalId && watch.terminal && (
        <PromptResponder
          terminalId={step.terminalId}
          stepId={step.id}
          provider={provider}
          agent={agent}
          statusGeneration={watch.terminal.status_generation ?? null}
          screen={watch.screen}
          onAnswered={watch.refresh}
        />
      )}
    </div>
  )
}

// ── Answering a prompt ───────────────────────────────────────────────────────

const PROMPT_LINES = 22

/** The bottom of the screen, where the prompt is, without trailing blank rows. */
export function promptExcerpt(screen: string | null): string {
  if (!screen) return ''
  const lines = screen.replace(/\s+$/, '').split('\n')
  return lines.slice(-PROMPT_LINES).join('\n')
}

const KEYS: { key: 'Up' | 'Down' | 'Enter' | 'Escape'; label: string; name: string }[] = [
  { key: 'Up', label: '↑', name: 'Move up' },
  { key: 'Down', label: '↓', name: 'Move down' },
  { key: 'Enter', label: 'Enter', name: 'Press Enter' },
  { key: 'Escape', label: 'Esc', name: 'Press Esc' },
]

export interface PromptResponderProps {
  terminalId: string
  stepId: string
  provider: string | null
  agent: string | null
  statusGeneration: number | null
  screen: string | null
  onAnswered: () => void | Promise<void>
}

export function PromptResponder({ terminalId, stepId, provider, agent, statusGeneration, screen, onAnswered }: PromptResponderProps) {
  const [options, setOptions] = useState<PromptOptions | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const [sending, setSending] = useState(false)
  const [message, setMessage] = useState<{ tone: 'error' | 'info'; text: string } | null>(null)
  const [answeredGeneration, setAnsweredGeneration] = useState<number | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [interactive, setInteractive] = useState(false)

  useEffect(() => {
    if (statusGeneration == null) return
    let cancelled = false
    setOptions(null)
    setLoadFailed(false)
    setConfirm(null)
    api.getPromptOptions(terminalId)
      .then(o => { if (!cancelled) setOptions(o) })
      .catch(() => { if (!cancelled) setLoadFailed(true) })
    return () => { cancelled = true }
  }, [terminalId, statusGeneration, reload])

  const bound = !!options?.prompt_digest && !!options?.server_run_id && statusGeneration != null
  const answered = statusGeneration != null && answeredGeneration === statusGeneration
  const choices = options?.choices ?? []

  const send = async (action: { answer: string } | { key: string }, commits: boolean) => {
    if (!bound || sending || answered) return
    setSending(true)
    setMessage(null)
    try {
      await api.answerPrompt(
        terminalId,
        { ...action, prompt_digest: options!.prompt_digest, server_run_id: options!.server_run_id },
        statusGeneration!,
      )
      if (commits) {
        setAnsweredGeneration(statusGeneration)
        setMessage({ tone: 'info', text: 'Answer sent. The workflow goes on when the agent resumes.' })
      } else {
        // Moving the cursor repaints the menu: read the new prompt before the next key.
        setReload(r => r + 1)
      }
      await onAnswered()
    } catch (e) {
      const err = e as ApiError
      const detail = errorDetailText(err) || err.message || 'unknown error'
      if (err.status === 409) {
        setMessage({ tone: 'error', text: `${detail}. The prompt on screen was read again; check it before answering.` })
        setReload(r => r + 1)
        await onAnswered()
      } else if (err.status === 422) {
        setMessage({ tone: 'error', text: 'That answer is not available for this prompt. Use the interactive terminal.' })
      } else {
        const uncertain = err.name === 'AbortError' || err.name === 'TypeError' || (err.status ?? 0) >= 500
        setMessage({ tone: 'error', text: `${uncertain ? 'Delivery uncertain; check the screen before retrying' : 'Could not send'}: ${detail}` })
      }
    } finally {
      setSending(false)
      setConfirm(null)
    }
  }

  const who = agent ?? stepId
  return (
    <div className="mt-2 space-y-2" role="alert" aria-label={`${who} is waiting for permission`} data-testid="prompt-responder">
      <p className="text-sm font-medium text-amber-100">
        {who}{provider ? ` (${provider})` : ''} is waiting for your answer. Nothing is approved until you choose.
      </p>
      <pre
        aria-label="The prompt on screen"
        tabIndex={0}
        className="max-h-[22rem] overflow-auto whitespace-pre-wrap break-words rounded-md border border-gray-800 bg-gray-950 p-3 font-mono text-xs leading-snug text-gray-200"
      >
        {promptExcerpt(screen) || 'Reading the screen…'}
      </pre>

      {answered ? (
        <p className="text-xs text-emerald-300" role="status">Answer sent for this prompt. Waiting for the agent to go on…</p>
      ) : loadFailed ? (
        <p className="text-xs text-amber-300">
          Could not read the answers for this prompt.{' '}
          <button type="button" onClick={() => setReload(r => r + 1)} className="underline">Try again</button>, or use the interactive terminal.
        </p>
      ) : !options ? (
        <p className="text-xs text-gray-500">Reading the answers this prompt accepts…</p>
      ) : (
        <div className="space-y-2">
          {choices.length > 0 ? (
            <div className="flex flex-wrap gap-2" data-testid="prompt-choices">
              {choices.map(choice => {
                const confirming = confirm === choice.answer
                return (
                  <button
                    key={choice.answer}
                    type="button"
                    disabled={!bound || sending}
                    onClick={() => {
                      if (choice.persistent && !confirming) { setConfirm(choice.answer); return }
                      void send({ answer: choice.answer }, true)
                    }}
                    aria-label={confirming ? `Confirm: ${choice.label}` : choice.persistent ? `${choice.label} (persistent)` : choice.label}
                    title={choice.persistent ? 'Allows more than this request' : undefined}
                    className={`max-w-full rounded-lg border px-3 py-1.5 text-left text-sm disabled:opacity-50 ${
                      confirming
                        ? 'border-amber-500 bg-amber-700 text-white'
                        : choice.persistent
                          ? 'border-amber-700/70 text-amber-200 hover:bg-amber-950/50'
                          : /^(no\b|n$)/i.test(choice.label) || choice.answer === 'n'
                            ? 'border-red-800 text-red-200 hover:bg-red-950/40'
                            : 'border-emerald-700 bg-emerald-900/30 text-emerald-100 hover:bg-emerald-800/40'
                    }`}
                  >
                    <span className="mr-1.5 font-mono text-xs opacity-70">{choice.answer}</span>
                    {confirming ? `Confirm: ${choice.label}` : choice.label}
                    {choice.persistent && !confirming && (
                      <span className="ml-1.5 rounded bg-amber-900/60 px-1 text-[10px] uppercase tracking-wide text-amber-200">persistent</span>
                    )}
                  </button>
                )
              })}
            </div>
          ) : (
            <p className="text-xs text-gray-400">
              CAO cannot map this prompt's answers safely. Use the keys below, or the interactive terminal.
            </p>
          )}
          {confirm && (
            <p className="text-xs text-amber-300" role="status">
              This choice allows more than the request on screen (for example future requests, or another permission mode).
              Click it again to confirm, or pick another answer.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <Keyboard size={13} aria-hidden="true" className="text-gray-500" />
            {KEYS.map(k => (
              <button
                key={k.key}
                type="button"
                aria-label={k.name}
                disabled={!bound || sending}
                onClick={() => void send({ key: k.key }, k.key === 'Enter' || k.key === 'Escape')}
                className="min-w-9 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-200 hover:bg-gray-800 disabled:opacity-50"
              >
                {k.label}
              </button>
            ))}
            {!bound && <span className="text-xs text-gray-500">This server cannot bind answers to the prompt; use the interactive terminal.</span>}
          </div>
        </div>
      )}

      {message && (
        <p className={`text-xs ${message.tone === 'error' ? 'text-red-300' : 'text-emerald-300'}`} role={message.tone === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}

      <button
        type="button"
        onClick={() => setInteractive(true)}
        className="inline-flex items-center gap-1.5 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-200 hover:bg-gray-800"
      >
        <TerminalSquare size={13} aria-hidden="true" /> Open interactive terminal
      </button>
      {interactive && (
        <TerminalView terminalId={terminalId} provider={provider ?? undefined} agentProfile={agent} onClose={() => { setInteractive(false); void onAnswered() }} />
      )}
    </div>
  )
}

