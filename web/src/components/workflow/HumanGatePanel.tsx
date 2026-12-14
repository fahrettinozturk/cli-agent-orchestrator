// HumanGatePanel: a Python run's human approval gates, on its run page.
//
// A script that calls `await_approval(gate_id, content)` pauses there, and its
// run stays running. This panel shows what it waits on (the content, such as an
// architect's plan, the run's working directory and its plan id) with Approve
// and Reject. The decision is sent with the binding of the gate as shown, so it
// applies to exactly that content and directory: if the script asked again with
// something else in the meantime, the server refuses it and the panel shows the
// new version. Rejecting asks once more first. A rejected gate stops the run;
// the server starts no further step of it.
//
// A run can stop while it waits (it reaches its wall-clock bound, or the server
// restarts). Its gate can still be decided; "Approve & resume" then approves and
// resumes the run, whose earlier steps replay their stored answers.
//
// Decided gates stay listed, one line each, with their content behind a toggle.
//
// Deciding needs the human approval key, which agents never hold. A browser gets
// it by opening the link cao-server prints at startup (`#approval=<key>`), or the
// tab `cao-server --open-approval-link` opens by itself; until then the buttons
// are replaced by those instructions and a field to paste the key. A refused key
// is forgotten so the field comes back. The key is stored per browser address
// (origin), so the panel names the address it is shown at.
//
// The content is shown as a formatted document (MarkdownDocument: headings,
// lists, folded code blocks), built from the exact text the decision is bound
// to; "Exact text" shows that text verbatim. The decision bar stays at the
// bottom of the panel while the plan scrolls.
import { useCallback, useEffect, useRef, useState } from 'react'
import { CircleCheck, CircleX, ShieldCheck, FileText } from 'lucide-react'
import { api, type HumanGate } from '../../api'
import { getApprovalKey, setApprovalKey } from '../../auth'
import { useStore } from '../../store'
import { MarkdownDocument } from './MarkdownDocument'

/** How often a live run's gates are re-read: the run page's own refresh. */
export const GATE_REFRESH_MS = 5000

interface HumanGatePanelProps {
  runId: string
  tier: string | null | undefined
  runEnded: boolean
  /** Resume the run, when its state allows; used after approving a gate of a stopped run. */
  onResume: (() => Promise<void>) | null
  /** Told whether a gate of this run is pending, whenever that changes. */
  onPendingChange?: (pending: boolean) => void
}

function when(iso: string | null): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  return Number.isNaN(t) ? iso : new Date(t).toLocaleString()
}

export function HumanGatePanel({ runId, tier, runEnded, onResume, onPendingChange }: HumanGatePanelProps) {
  const showNotice = useStore(s => s.showWorkflowNotice)
  const [gates, setGates] = useState<HumanGate[]>([])
  const [live, setLive] = useState(false)
  const isScript = tier === 'script'

  // A slow answer for an earlier run must not land on this one.
  const current = useRef(runId)
  current.current = runId
  const load = useCallback(async () => {
    const asked = runId
    try {
      const list = await api.listRunGates(asked)
      if (current.current !== asked) return
      setGates(Array.isArray(list?.gates) ? list.gates : [])
      setLive(!!list?.live)
    } catch { /* keep the last list; the run page shows run errors */ }
  }, [runId])

  useEffect(() => {
    setGates([])
    setLive(false)
  }, [runId])

  useEffect(() => {
    if (!isScript) return
    void load()
    if (runEnded) return
    const interval = setInterval(() => void load(), GATE_REFRESH_MS)
    return () => clearInterval(interval)
  }, [isScript, runEnded, load])

  const anyPending = isScript && gates.some(g => g.state === 'pending')
  useEffect(() => { onPendingChange?.(anyPending) }, [anyPending, onPendingChange])

  if (!isScript || gates.length === 0) return null
  return (
    // While a gate is pending this panel shares the run page's fixed height:
    // it shrinks to what is left (min-h-0), its plan scrolls inside it and its
    // decision bar stays in view; on a very short window the panel scrolls.
    <div
      className={
        anyPending
          ? 'flex min-h-0 shrink flex-col gap-2 overflow-y-auto border-b border-gray-800 px-5 py-3'
          : 'shrink-0 space-y-2 border-b border-gray-800 px-5 py-3'
      }
      data-testid="human-gates"
    >
      {gates.map(gate =>
        gate.state === 'pending' ? (
          <PendingGate
            key={gate.gate_id}
            gate={gate}
            live={live}
            onResume={!live && runEnded ? onResume : null}
            onDecided={load}
            showNotice={showNotice}
          />
        ) : (
          <DecidedGate key={gate.gate_id} gate={gate} />
        ),
      )}
    </div>
  )
}

function PendingGate({
  gate,
  live,
  onResume,
  onDecided,
  showNotice,
}: {
  gate: HumanGate
  live: boolean
  onResume: (() => Promise<void>) | null
  onDecided: () => Promise<void>
  showNotice: (n: { type: 'success' | 'error' | 'info'; message: string }) => void
}) {
  const [busy, setBusy] = useState(false)
  const [confirmReject, setConfirmReject] = useState(false)
  const [reason, setReason] = useState('')
  const [hasKey, setHasKey] = useState(() => getApprovalKey() !== null)
  const [keyDraft, setKeyDraft] = useState('')
  const name = gate.title || gate.gate_id

  const saveKey = () => {
    if (setApprovalKey(keyDraft)) {
      setKeyDraft('')
      setHasKey(getApprovalKey() !== null)
    } else {
      showNotice({ type: 'error', message: 'This browser could not store the approval key' })
    }
  }

  // The binding travels with the content it was read with, so the decision is
  // about what is on screen now.
  const decide = async (decision: 'approve' | 'reject') => {
    if (busy) return
    setBusy(true)
    try {
      await api.decideRunGate(gate.run_id, gate.gate_id, {
        decision,
        binding: gate.binding,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      })
      if (decision === 'approve') {
        showNotice({ type: 'success', message: `Approved ${name}. The workflow goes on.` })
        if (onResume) await onResume()
      } else {
        showNotice({ type: 'info', message: `Rejected ${name}. The workflow will not go on to implementation.` })
      }
    } catch (e: any) {
      if (e?.kind === 'approval_key_invalid') {
        setApprovalKey(null)
        setHasKey(false)
      }
      const message = e?.kind === 'gate_changed'
        ? `${name} changed since it was shown. Review the new version.`
        : e?.kind === 'approval_key_invalid'
          ? 'The approval key was refused. Open the approval link cao-server printed at startup, or paste the key again.'
          : e?.detail || e?.message || 'Could not record the decision'
      showNotice({ type: 'error', message })
    } finally {
      setBusy(false)
      setConfirmReject(false)
      await onDecided()
    }
  }

  const [exact, setExact] = useState(false)
  return (
    <section
      role="alert"
      aria-label={`Approval needed: ${name}`}
      className="flex min-h-[16rem] shrink flex-col overflow-hidden rounded-lg border-2 border-amber-600/70 bg-amber-950/20"
      data-testid="pending-gate"
    >
      <div className="flex shrink-0 items-start gap-3 border-b border-amber-800/50 bg-amber-950/40 px-4 py-3">
        <ShieldCheck size={20} aria-hidden="true" className="mt-0.5 shrink-0 text-amber-300" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-base font-semibold text-amber-100">{name} needs your approval</p>
          <p className="text-xs text-gray-300">
            {live
              ? 'The workflow is paused here. Nothing after this point runs until you decide.'
              : 'The run stopped while it waited. Approving resumes it; the steps before this point replay their stored answers.'}
          </p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 pt-1 text-xs">
            <dt className="text-gray-500">Working directory</dt>
            <dd>
              <code className="break-all font-mono text-gray-100" data-testid="gate-working-directory">
                {gate.working_directory ?? "cao-server's working directory"}
              </code>
            </dd>
            {gate.plan_id && (
              <>
                <dt className="text-gray-500">Plan id</dt>
                <dd><code className="break-all font-mono text-gray-400">{gate.plan_id}</code></dd>
              </>
            )}
            <dt className="text-gray-500">Content sha256</dt>
            <dd><code className="break-all font-mono text-gray-400" title={gate.content_sha256}>{gate.content_sha256.slice(0, 16)}…</code></dd>
            <dt className="text-gray-500">Asked</dt>
            <dd className="text-gray-400">{when(gate.requested_at)}</dd>
          </dl>
        </div>
        <button
          type="button"
          onClick={() => setExact(v => !v)}
          aria-pressed={exact}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:text-white"
        >
          <FileText size={13} aria-hidden="true" /> {exact ? 'Formatted' : 'Exact text'}
        </button>
      </div>

      <div className="min-h-[5rem] flex-1 overflow-auto px-4 py-3" data-testid="gate-plan-scroll">
        <div hidden={exact} aria-label={`${name}, formatted`} tabIndex={0}>
          <MarkdownDocument text={gate.content} />
        </div>
        <pre
          hidden={!exact}
          tabIndex={0}
          aria-label={`${name} to review`}
          className="whitespace-pre-wrap break-words rounded-md border border-gray-800 bg-gray-950 p-3 font-mono text-xs text-gray-200"
        >
          {gate.content}
        </pre>
      </div>

      <div className="shrink-0 space-y-2 border-t border-amber-800/50 bg-gray-950/80 px-4 py-3" data-testid="gate-decision-bar">
        {!hasKey ? (
          <form
            className="space-y-2"
            onSubmit={e => { e.preventDefault(); saveKey() }}
          >
            <p className="text-sm text-amber-200">This browser is not authorized to approve yet.</p>
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-gray-400">
              <li>
                Start cao-server with <code className="font-mono text-gray-300">--open-approval-link</code>: it opens an
                authorized tab in your default browser by itself.
              </li>
              <li>Or open the approval link cao-server printed when it started, once.</li>
              <li>
                Authorization is kept per address. This page is <code className="font-mono text-gray-300">{location.origin}</code>;
                the link must use the same address (127.0.0.1 and localhost are different).
              </li>
            </ul>
            <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-[16rem] flex-1">
                <span className="text-xs text-gray-400">
                  Approval key (or paste it here). Agents never hold this key, so only you can approve.
                </span>
                <input
                  type="password"
                  autoComplete="off"
                  value={keyDraft}
                  onChange={e => setKeyDraft(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-gray-700 bg-gray-900 px-2 py-1 font-mono text-sm text-gray-200"
                />
              </label>
              <button
                type="submit"
                disabled={!keyDraft.trim()}
                className="rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:text-white disabled:opacity-50"
              >
                Use key
              </button>
            </div>
          </form>
        ) : (
          <>
            <label className="block">
              <span className="text-xs text-gray-400">Note (optional)</span>
              <input
                value={reason}
                onChange={e => setReason(e.target.value)}
                maxLength={2000}
                placeholder="Why, for the run's record"
                className="mt-1 w-full rounded-lg border border-gray-700 bg-gray-900 px-2 py-1 text-sm text-gray-200"
              />
            </label>
            <div className="flex flex-wrap items-center gap-3">
              {confirmReject ? (
                <>
                  <span className="text-sm text-red-300">Reject {name}? The workflow stops and implementation does not start.</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void decide('reject')}
                    className="rounded-lg bg-red-700 px-4 py-2 text-sm font-semibold text-white hover:bg-red-600 disabled:opacity-50"
                  >
                    Confirm reject
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmReject(false)}
                    className="rounded-lg border border-gray-700 px-4 py-2 text-sm text-gray-300 hover:text-white disabled:opacity-50"
                  >
                    Keep reviewing
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void decide('approve')}
                    className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2 text-sm font-semibold text-white shadow hover:bg-emerald-500 disabled:opacity-50"
                  >
                    <CircleCheck size={16} aria-hidden="true" /> {onResume ? 'Approve & resume' : 'Approve'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmReject(true)}
                    className="inline-flex items-center gap-2 rounded-lg border border-red-700 px-5 py-2 text-sm font-semibold text-red-200 hover:bg-red-950/50 disabled:opacity-50"
                  >
                    <CircleX size={16} aria-hidden="true" /> Reject
                  </button>
                  <span className="text-xs text-gray-500">
                    Applies to exactly this text and working directory; if the workflow changes it, you are asked again.
                  </span>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  )
}

function DecidedGate({ gate }: { gate: HumanGate }) {
  const name = gate.title || gate.gate_id
  const approved = gate.state === 'approved'
  return (
    <details className="shrink-0 rounded-lg border border-gray-800 bg-gray-900/40 px-3 py-2 text-xs">
      <summary className={`cursor-pointer select-none ${approved ? 'text-emerald-300' : 'text-red-300'}`}>
        {approved ? <CircleCheck size={12} aria-hidden="true" className="mr-1 inline" /> : <CircleX size={12} aria-hidden="true" className="mr-1 inline" />}
        {name} {approved ? 'approved' : 'rejected'}
        {gate.decided_by ? ` by ${gate.decided_by}` : ''}
        {gate.decided_at ? `, ${when(gate.decided_at)}` : ''}
        {gate.reason ? `: ${gate.reason}` : ''}
        {!approved && ' — implementation did not start'}
      </summary>
      <p className="mt-2 text-gray-500">
        Working directory: <code className="break-all font-mono text-gray-300">{gate.working_directory ?? "cao-server's working directory"}</code>
      </p>
      <div className="mt-2 max-h-[24rem] overflow-auto rounded-md border border-gray-800 bg-gray-950 p-3">
        <MarkdownDocument text={gate.content} />
      </div>
    </details>
  )
}
