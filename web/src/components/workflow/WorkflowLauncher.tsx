// WorkflowLauncher — run a stored workflow from the UI, the `cao workflow run`
// equivalent. Picks an indexed workflow (GET /workflows), prefills its run inputs
// from the inputs the workflow declares (GET /workflows/{name}) as editable
// key/value rows, and submits async via the store's startWorkflowRun
// (POST /workflows/runs:submit), which refreshes the run list and selects the
// new run so the detail pane follows it live. Purely additive over existing
// endpoints.
//
// Approval gate (issue #583): the first run of a new plan is refused with
// approval_required + a plan id. The launcher shows that plan id and an
// "Approve & run" button (POST /workflows/plans/approve, then resubmit) — the
// human act the MCP surface deliberately withholds from agents. The approval
// binds the script AND these inputs, so editing anything clears the prompt.
//
// A Python workflow also takes an optional working directory: the script's
// project root, which the server validates and fingerprints into the plan, so
// changing it clears a pending approval too. Left empty, nothing is sent and the
// server uses its own working directory, as before. A directory the server
// refuses is shown beside the field; it never runs somewhere else instead. YAML
// workflows get no such field: the server ignores working_directory for them.
// The field appears only once the workflow is known to be Python, and an
// answer that arrives after the form changed is dropped, so an approval or an
// error never attaches to a directory it was not about.
//
// The draft (workflow, inputs, run id, working directory) and any pending
// approval persist in localStorage, so reloading the tab or opening the UI in a
// new tab still shows the plan id waiting for approval instead of silently
// dropping it.
//
// A YAML workflow (source_path ends in .yaml or .yml) also offers Edit, which
// opens the workflow builder, and Delete, which asks for the exact name first.
//
// Writing inputs such as a requirement get a large, resizable text area that
// keeps line breaks, indentation and Markdown exactly as typed. A Python
// workflow's form starts with a project picker (saved and recently used
// directories, kept in this browser): picking one fills the working directory
// and the repository input (target_repo and the like) with the same path.
// "Start from a previous run" copies a run's exact inputs and working directory
// into the form to reuse or edit. Optional inputs and the run id sit under
// Advanced settings, which opens by itself when one of them has a value.

import { useEffect, useRef, useState } from 'react'
import { Play, Plus, X, Loader2, ChevronDown, ChevronRight, ShieldCheck, ListChecks, FileCode, Pencil, Bookmark, Trash2 } from 'lucide-react'
import { api, WorkflowDefRow, WorkflowSpec, WorkflowValidation, type RunSummaryRow } from '../../api'
import {
  inputValueText,
  isLongTextInput,
  isProjectInput,
  loadRecentProjects,
  loadSavedProjects,
  projectName,
  rememberRecentProject,
  removeProject,
  saveProject,
} from './projects'
import { useStore } from '../../store'
import { DeleteWorkflowButton } from './DeleteWorkflowButton'
import { WorkflowSpecViewer } from './WorkflowSpecViewer'

interface InputRow {
  key: string
  value: string
  /** From the workflow's declaration; a hint only, the server validates. */
  required?: boolean
  type?: string
}

const EMPTY_ROWS: InputRow[] = [{ key: '', value: '' }]

// Rows for a workflow's declared inputs (`inputs: {name: {type, required,
// default}}` on GET /workflows/{name}). Required inputs first, defaults filled.
export function rowsFromDeclaredInputs(inputs: unknown): InputRow[] {
  if (!inputs || typeof inputs !== 'object') return EMPTY_ROWS
  const rows = Object.entries(inputs as Record<string, any>).map(([key, decl]) => ({
    key,
    value: decl && decl.default !== undefined && decl.default !== null ? String(decl.default) : '',
    required: !!decl?.required,
    type: typeof decl?.type === 'string' ? decl.type : undefined,
  }))
  rows.sort((a, b) => Number(b.required) - Number(a.required))
  return rows.length ? rows : EMPTY_ROWS
}

const INT_RE = /^\s*[+-]?\d+\s*$/

// A row's value as the server expects it, by the declared type: the same rules as
// the CLI's `_coerce` (cli/commands/workflow.py). An `int` or `bool` input sent as
// a string is a 400, so those go out as JSON numbers and booleans. Undeclared rows
// get the CLI's guess (true/false -> bool, a bare integer -> int); declared
// string and path rows stay strings. An empty `int` is left out, so its default
// applies (or the server reports it missing).
export function coerceInput(row: InputRow): { value?: unknown; error?: string } {
  const low = row.value.trim().toLowerCase()
  const int = INT_RE.test(row.value) ? Number.parseInt(row.value, 10) : NaN
  switch (row.type) {
    case 'bool':
      return { value: low === 'true' }
    case 'int':
      if (!low) return {}
      return Number.isSafeInteger(int) ? { value: int } : { error: 'Must be a whole number' }
    case 'string':
    case 'path':
      return { value: row.value }
    default:
      if (low === 'true' || low === 'false') return { value: low === 'true' }
      return Number.isSafeInteger(int) ? { value: int } : { value: row.value }
  }
}

export const LAUNCHER_DRAFT_KEY = 'cao.workflowLauncher'

/** True for a workflow the builder can edit: its file is YAML. */
export function isYamlWorkflow(def: Pick<WorkflowDefRow, 'source_path'>): boolean {
  return /\.ya?ml$/i.test(def.source_path)
}

export interface WorkflowLauncherProps {
  /** Bump to re-read the stored workflows, for example after the builder saves one. */
  reloadKey?: number
  /** Open the launcher on this workflow, for example one the builder just saved. Bump `seq` to repeat. */
  focus?: { name: string; seq: number } | null
  /** Opens the builder on a YAML workflow. Without it there is no Edit button. */
  onEdit?: (name: string) => void
  /**
   * The workflow to run, chosen outside the launcher (the Workflows page's list).
   * With it the launcher has no picker of its own.
   */
  name?: string
  /**
   * Render only the run form, always open, with no "Run a workflow" header, no
   * picker and no Edit or Delete (the page around it has those).
   */
  embedded?: boolean
  /**
   * The stored definition of `name`, when the page around the launcher already
   * has it, so the launcher knows at once whether it is a Python workflow.
   */
  def?: WorkflowDefRow | null
  /** This workflow's recent runs, newest first, offered under "Start from a previous run". */
  recentRuns?: RunSummaryRow[]
}

interface PendingApproval {
  planId: string
  message?: string
  /** draftKey() of the selection the plan was refused for. */
  forDraft: string
}

interface LauncherDraft {
  selected: string
  runId: string
  inputs: InputRow[]
  /** Python workflows only; '' means the server's own working directory. */
  workingDirectory: string
  pendingApproval: PendingApproval | null
}

// The identity of what would run, which a pending approval is bound to. With no
// working directory it is the same key as before the field existed, so a stored
// approval from then still matches.
export const draftKey = (selected: string, inputs: InputRow[], runId: string, workingDirectory = '') =>
  JSON.stringify(workingDirectory ? [selected, inputs, runId, workingDirectory] : [selected, inputs, runId])

// The same shape check the server's request model makes, so an obviously bad
// value is caught before submitting. Whether the directory exists, and whether
// it is allowed, is still the server's call.
export function workingDirectoryError(value: string): string | undefined {
  if (!value) return undefined
  if (value.includes('\0')) return 'Must not contain a NUL character'
  if (value.startsWith('~')) return 'Use a full path; ~ is not expanded'
  if (!value.startsWith('/')) return 'Must be an absolute path (starting with /)'
  return undefined
}

export function loadLauncherDraft(): LauncherDraft | null {
  try {
    const raw = localStorage.getItem(LAUNCHER_DRAFT_KEY)
    if (!raw) return null
    const d = JSON.parse(raw)
    if (!d || typeof d.selected !== 'string' || typeof d.runId !== 'string' || !Array.isArray(d.inputs)) return null
    const inputs = d.inputs.filter((r: any) => r && typeof r.key === 'string' && typeof r.value === 'string')
    const p = d.pendingApproval
    const pendingApproval = p && typeof p.planId === 'string' && typeof p.forDraft === 'string' ? p : null
    // Absent in drafts saved before the field existed.
    const workingDirectory = typeof d.workingDirectory === 'string' ? d.workingDirectory : ''
    return { selected: d.selected, runId: d.runId, inputs, workingDirectory, pendingApproval }
  } catch {
    return null
  }
}

function saveLauncherDraft(d: LauncherDraft) {
  try {
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify(d))
  } catch { /* storage denied or full — the draft is a convenience */ }
}

export function WorkflowLauncher({ reloadKey = 0, focus = null, onEdit, name, embedded = false, def = null, recentRuns = [] }: WorkflowLauncherProps = {}) {
  const startWorkflowRun = useStore(s => s.startWorkflowRun)
  const showNotice = useStore(s => s.showWorkflowNotice)

  const [draft] = useState(loadLauncherDraft)
  // Open straight away when a plan is still waiting, so a reload doesn't hide it.
  const [openState, setOpen] = useState(!!draft?.pendingApproval)
  const open = embedded || openState
  const [workflows, setWorkflows] = useState<WorkflowDefRow[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  // A draft for another workflow keeps only its run id; its input rows belong to that workflow.
  const draftFits = !!draft && (name === undefined || draft.selected === name)
  const [selected, setSelected] = useState(name ?? draft?.selected ?? '')
  const [runId, setRunId] = useState(draftFits ? draft!.runId : '')
  const [inputs, setInputs] = useState<InputRow[]>(draftFits && draft!.inputs.length ? draft!.inputs : EMPTY_ROWS)
  // True until the user edits a row. Only pristine rows are replaced by the
  // selected workflow's declared inputs, so a slow spec read never clobbers
  // typing, and a restored draft (not pristine) wins over the prefill.
  const pristine = useRef(!draftFits)
  const [submitting, setSubmitting] = useState(false)
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(draftFits ? draft!.pendingApproval : null)
  // A project root, not a property of one workflow, so it is kept across workflows.
  const [workingDirectory, setWorkingDirectory] = useState(draft?.workingDirectory ?? '')
  // The server's refusal of the directory last submitted; cleared on any edit.
  const [dirServerError, setDirServerError] = useState<string | null>(null)
  const [savedProjects, setSavedProjects] = useState(loadSavedProjects)
  const [recentProjects, setRecentProjects] = useState(loadRecentProjects)
  const [reusing, setReusing] = useState(false)

  // A name chosen outside the launcher selects that workflow, with fresh rows.
  useEffect(() => {
    if (name === undefined || name === selected) return
    pristine.current = true
    setInputs(EMPTY_ROWS)
    setRunId('')
    setDirServerError(null)
    setSelected(name)
  }, [name])

  const selectedDef = (def && def.name === selected ? def : undefined) ?? workflows.find(w => w.name === selected)
  // The working directory applies only to a workflow known to be Python. Until
  // its definition arrives the field stays hidden and nothing is sent.
  const dirApplies = !!selectedDef && !isYamlWorkflow(selectedDef)
  const dirToSend = dirApplies ? workingDirectory.trim() : ''
  const dirError = dirApplies ? workingDirectoryError(dirToSend) : undefined
  // A saved directory whose use is not known yet: whether it would be sent
  // depends on the workflow's kind, so nothing runs until that is known.
  const dirUnresolved = !selectedDef && workingDirectory.trim() !== ''

  // Any change to what would run invalidates a shown plan id. Compared against
  // the selection it was refused for, so restoring a draft doesn't clear it.
  // Skipped while the directory's use is unresolved, so a restored approval
  // that covers a directory is not dropped before the definition arrives.
  const currentDraft = draftKey(selected, inputs, runId, dirToSend)
  useEffect(() => {
    if (dirUnresolved) return
    setPendingApproval(p => (p && p.forDraft !== currentDraft ? null : p))
  }, [currentDraft, dirUnresolved])

  // The form as it is now, for an answer that arrives after the user changed it.
  const latest = useRef({ draft: currentDraft, state: { selected, runId, inputs, workingDirectory } })
  latest.current = { draft: currentDraft, state: { selected, runId, inputs, workingDirectory } }

  useEffect(() => {
    saveLauncherDraft({ selected, runId, inputs, workingDirectory, pendingApproval })
  }, [selected, runId, inputs, workingDirectory, pendingApproval])

  // Validate (the `cao workflow validate` equivalent) lints the stored file.
  const [validation, setValidation] = useState<WorkflowValidation | null>(null)
  const [validating, setValidating] = useState(false)
  useEffect(() => { setValidation(null) }, [selected])
  const validate = async () => {
    const def = workflows.find(w => w.name === selected)
    if (!def || validating) return
    setValidating(true)
    try {
      setValidation(await api.validateWorkflow(def.source_path))
    } catch (e: any) {
      setValidation({ status: 'fail', errors: [e?.detail || e?.message || 'Validation request failed'] })
    } finally {
      setValidating(false)
    }
  }

  // View spec (the `cao workflow get` equivalent): source, content hash, findings.
  // Open the large viewer immediately and fetch its content within the dialog.
  const [specOpen, setSpecOpen] = useState(false)
  const [spec, setSpec] = useState<WorkflowSpec | null>(null)
  const [specError, setSpecError] = useState<string | null>(null)
  const [loadingSpec, setLoadingSpec] = useState(false)
  const viewSpecRef = useRef<HTMLButtonElement>(null)
  const specRequest = useRef(0)
  useEffect(() => {
    specRequest.current++
    setSpec(null)
    setSpecError(null)
    setLoadingSpec(false)
  }, [selected])
  const viewSpec = async () => {
    if (!selected) return
    const request = ++specRequest.current
    setSpecOpen(true)
    setSpec(null)
    setSpecError(null)
    setLoadingSpec(true)
    try {
      const result = await api.getWorkflowSpec(selected)
      if (request === specRequest.current) setSpec(result)
    } catch (e: any) {
      if (request === specRequest.current) setSpecError(e?.detail || e?.message || 'Failed to load the workflow spec')
    } finally {
      if (request === specRequest.current) setLoadingSpec(false)
    }
  }

  // Load the stored workflow definitions when the launcher is first opened,
  // and again after a save (reloadKey) or a delete (listVersion).
  const [listVersion, setListVersion] = useState(0)
  useEffect(() => {
    if (!open) return
    let cancelled = false
    api.listWorkflows()
      .then(rows => {
        if (cancelled) return
        setWorkflows(rows)
        setLoadError(null)
        // The page chose the workflow: the list is only read for its file path.
        if (name !== undefined) return
        // Default the picker to the only / first workflow for a one-click run.
        if (rows.length && !selected) setSelected(rows[0].name)
        // The selected workflow is gone (deleted): move to the first one left.
        else if (selected && !rows.some(r => r.name === selected)) {
          if (rows.length) pickWorkflow(rows[0].name)
          else setSelected('')
        }
      })
      .catch((e: any) => {
        if (!cancelled) setLoadError(e?.detail || e?.message || 'Failed to load workflows')
      })
    return () => { cancelled = true }
  }, [open, selected, reloadKey, listVersion])

  // Open on a workflow the caller names, such as one the builder just saved.
  useEffect(() => {
    if (!focus) return
    setOpen(true)
    if (focus.name !== selected) pickWorkflow(focus.name)
  }, [focus?.seq])

  // Prefill the input rows from what the selected workflow declares. Re-read
  // after a save too (reloadKey), since the builder may have changed them.
  useEffect(() => {
    if (!open || !selected || !pristine.current) return
    let cancelled = false
    api.getWorkflowSpec(selected)
      .then(spec => { if (!cancelled && pristine.current) setInputs(rowsFromDeclaredInputs(spec.inputs)) })
      .catch(() => { /* no declared inputs to offer; the rows stay as they are */ })
    return () => { cancelled = true }
  }, [open, selected, reloadKey])

  const pickWorkflow = (name: string) => {
    // Rows belong to the previous workflow; let the new one's declaration replace them.
    pristine.current = true
    setDirServerError(null)
    setSelected(name)
  }

  const edited = (fn: (rows: InputRow[]) => InputRow[]) => {
    pristine.current = false
    setInputs(fn)
  }

  // The project's directory, in the working directory and in every repository
  // input that is empty or still names the previous directory (so a value the
  // user typed for another path is kept).
  const changeWorkingDirectory = (next: string, force = false) => {
    const previous = workingDirectory.trim()
    setWorkingDirectory(next)
    setDirServerError(null)
    if (inputs.some(r => isProjectInput(r.key) && (force || !r.value.trim() || r.value.trim() === previous))) {
      edited(rows => rows.map(r =>
        isProjectInput(r.key) && (force || !r.value.trim() || r.value.trim() === previous) ? { ...r, value: next.trim() } : r))
    }
  }

  // Copy a previous run's exact inputs and working directory into the form.
  const reuseRun = async (fromRunId: string) => {
    if (!fromRunId || reusing) return
    setReusing(true)
    try {
      const launch = await api.getRunLaunch(fromRunId)
      const values = launch.inputs ?? {}
      edited(rows => {
        const known = rows.filter(r => r.key.trim())
        const merged = known.map(r => (r.key in values ? { ...r, value: inputValueText(values[r.key]) } : r))
        const extra = Object.keys(values)
          .filter(k => !known.some(r => r.key === k))
          .map(k => ({ key: k, value: inputValueText(values[k]) }))
        const next = [...merged, ...extra]
        return next.length ? next : EMPTY_ROWS
      })
      setRunId('')
      setWorkingDirectory(launch.working_directory ?? '')
      setDirServerError(null)
      showNotice({ type: 'info', message: `Copied the inputs of run ${fromRunId}. Edit them, then run.` })
    } catch (e: any) {
      showNotice({ type: 'error', message: e?.detail || e?.message || 'Could not read that run' })
    } finally {
      setReusing(false)
    }
  }
  const setRow = (i: number, patch: Partial<InputRow>) =>
    edited(rows => rows.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const addRow = () => edited(rows => [...rows, { key: '', value: '' }])
  const removeRow = (i: number) => edited(rows => rows.filter((_, j) => j !== i))

  // Only send rows with a non-empty key; the server validates against the
  // workflow's declared inputs and returns a 400 the store surfaces as a snackbar.
  // A value that can't take its declared type blocks the run with an inline error.
  const coerced = inputs.map(coerceInput)
  const invalid = coerced.some((c, i) => c.error && inputs[i].key.trim()) || !!dirError || dirUnresolved
  const buildPayload = () => {
    const payload: Record<string, unknown> = {}
    inputs.forEach(({ key }, i) => {
      const k = key.trim()
      if (k && 'value' in coerced[i]) payload[k] = coerced[i].value
    })
    return payload
  }

  const run = async () => {
    const submitted = currentDraft
    setDirServerError(null)
    if (dirToSend) setRecentProjects(rememberRecentProject(dirToSend))
    const outcome = await startWorkflowRun(selected, buildPayload(), runId.trim() || undefined, dirToSend || undefined)
    // The form changed while the request was in flight, for example to another
    // directory. The answer is about the draft that was sent, not the one shown,
    // so neither its plan id nor its directory error may attach to the new one.
    if (latest.current.draft !== submitted) return
    const next = outcome && 'approvalPlanId' in outcome
      ? { planId: outcome.approvalPlanId, message: outcome.message, forDraft: submitted }
      : null
    setPendingApproval(next)
    if (outcome && 'workingDirectoryError' in outcome) setDirServerError(outcome.workingDirectoryError)
    // A started run opens its page, which unmounts this launcher before the
    // state above renders, so the save effect never runs. Save here as well,
    // or the next mount restores the approved plan and offers to run it again.
    saveLauncherDraft({ ...latest.current.state, pendingApproval: next })
  }

  const submit = async () => {
    if (!selected || submitting || invalid) return
    setSubmitting(true)
    try {
      await run()
    } finally {
      setSubmitting(false)
    }
  }

  const approveAndRun = async () => {
    if (!pendingApproval || submitting || invalid) return
    setSubmitting(true)
    const approvedFor = pendingApproval.forDraft
    try {
      await api.approveWorkflowPlan(pendingApproval.planId)
      // The plan is approved: the box has done its job. If the resubmit is
      // refused again, run() shows the new plan.
      setPendingApproval(null)
      // The form changed during the approval: run nothing rather than submit
      // either the approved draft the user moved away from or one not approved.
      if (latest.current.draft !== approvedFor) {
        showNotice({ type: 'info', message: 'Plan approved. The form changed, so nothing was run; press Run workflow to run it as it is now.' })
        return
      }
      await run()
    } catch (e: any) {
      showNotice({ type: 'error', message: e?.detail || e?.message || 'Failed to approve plan' })
    } finally {
      setSubmitting(false)
    }
  }

  // ── Form layout ───────────────────────────────────────────────────────────
  // An optional declared input that is neither writing nor the project's path
  // goes under Advanced settings. Undeclared rows (typed in by hand) stay in view.
  const isAdvancedRow = (row: InputRow) =>
    row.required === false && !isLongTextInput(row.key, row.value) && !isProjectInput(row.key)
  const advancedRows = inputs.map((row, i) => [row, i] as const).filter(([row]) => isAdvancedRow(row))
  const advancedHasValue = !!runId || advancedRows.some(([row]) => row.value.trim() !== '')
  const projectInputKeys = inputs.filter(r => isProjectInput(r.key)).map(r => r.key.trim())
  const recentOnly = recentProjects.filter(path => !savedProjects.some(p => p.path === path))
  const projectChoices = [...savedProjects, ...recentOnly.map(path => ({ path, name: projectName(path) }))]
  const currentSaved = savedProjects.find(p => p.path === dirToSend)

  const renderRow = (row: InputRow, i: number) => {
    const long = row.type !== 'bool' && row.type !== 'int' && isLongTextInput(row.key, row.value)
    const placeholder = row.required ? `value (required${row.type ? `, ${row.type}` : ''})` : row.type ? `value (${row.type})` : 'value'
    const nameField = (
      <input
        aria-label={`Input ${i + 1} name`}
        value={row.key}
        onChange={e => setRow(i, { key: e.target.value })}
        placeholder="name"
        className={`${long ? 'w-48' : 'w-28'} shrink-0 rounded-lg border border-gray-700 bg-gray-900 px-2 py-1 text-sm text-gray-200 font-mono`}
      />
    )
    const removeButton = (
      <button
        type="button"
        onClick={() => removeRow(i)}
        aria-label={`Remove input ${i + 1}`}
        className="shrink-0 p-1 text-gray-500 hover:text-red-400"
      >
        <X size={14} aria-hidden="true" />
      </button>
    )
    return (
      <div key={i}>
        {long ? (
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              {nameField}
              <span className="flex-1 text-xs text-gray-500">{row.required ? 'required · ' : ''}line breaks and Markdown are kept as typed</span>
              {removeButton}
            </div>
            <textarea
              aria-label={`Input ${i + 1} value`}
              value={row.value}
              onChange={e => setRow(i, { value: e.target.value })}
              placeholder={row.key ? `Describe the ${row.key.replace(/_/g, ' ')}…` : placeholder}
              rows={10}
              spellCheck
              className="block min-h-[10rem] w-full resize-y rounded-lg border border-gray-700 bg-gray-900 px-3 py-2 font-mono text-sm leading-relaxed text-gray-100"
            />
          </div>
        ) : (
          <div className="flex items-center gap-1.5">
            {nameField}
            {row.type === 'bool' ? (
              <label className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1 text-sm text-gray-300">
                <input
                  type="checkbox"
                  aria-label={`Input ${i + 1} value`}
                  checked={row.value.trim().toLowerCase() === 'true'}
                  onChange={e => setRow(i, { value: e.target.checked ? 'true' : 'false' })}
                />
                <span className="text-xs text-gray-500">{row.required ? 'bool, required' : 'bool'}</span>
              </label>
            ) : (
              <input
                aria-label={`Input ${i + 1} value`}
                aria-invalid={!!coerced[i].error}
                inputMode={row.type === 'int' ? 'numeric' : undefined}
                value={row.value}
                onChange={e => setRow(i, { value: e.target.value })}
                placeholder={placeholder}
                spellCheck={isProjectInput(row.key) ? false : undefined}
                className={`min-w-0 flex-1 rounded-lg border bg-gray-900 px-2 py-1 text-sm text-gray-200 ${isProjectInput(row.key) ? 'font-mono' : ''} ${coerced[i].error ? 'border-red-700' : 'border-gray-700'}`}
              />
            )}
            {removeButton}
          </div>
        )}
        {coerced[i].error && (
          <p className="mt-0.5 text-xs text-red-400" role="alert">{row.key}: {coerced[i].error}</p>
        )}
      </div>
    )
  }

  return (
    <div className={embedded ? '' : 'rounded-xl border border-gray-800 bg-gray-900/40 p-3 mb-4'} data-testid={embedded ? 'run-form' : undefined}>
      {!embedded && (
        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          aria-expanded={open}
          className="flex w-full items-center gap-2 text-sm font-semibold text-gray-300"
        >
          {open ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
          Run a workflow
        </button>
      )}

      {open && (
        <div className={embedded ? 'space-y-3' : 'mt-3 space-y-3'}>
          {loadError ? (
            <p className="text-sm text-red-400" role="alert">{loadError}</p>
          ) : workflows.length === 0 && !embedded ? (
            <p className="text-sm text-gray-500">
              No stored workflows yet. Create one with New workflow, or author one with the workflow agent, and it appears here.
            </p>
          ) : (
            <>
              {!embedded && (
                <label className="block">
                  <span className="text-xs text-gray-400">Workflow</span>
                  <select
                    value={selected}
                    onChange={e => pickWorkflow(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-gray-700 bg-gray-900 py-1.5 pl-2 pr-8 text-sm text-gray-200"
                  >
                    {workflows.map(w => (
                      <option key={w.name} value={w.name}>{w.name}</option>
                    ))}
                  </select>
                </label>
              )}

              {!embedded && selectedDef && isYamlWorkflow(selectedDef) && (
                <div className="flex items-center gap-2">
                  {onEdit && (
                    <button
                      type="button"
                      onClick={() => onEdit(selectedDef.name)}
                      aria-label={`Edit workflow ${selectedDef.name}`}
                      className="inline-flex items-center gap-1 rounded-lg border border-gray-700 px-2 py-1 text-xs text-gray-200 hover:bg-gray-800"
                    >
                      <Pencil size={13} aria-hidden="true" /> Edit
                    </button>
                  )}
                  <DeleteWorkflowButton name={selectedDef.name} onDeleted={() => setListVersion(v => v + 1)} />
                </div>
              )}

              {embedded && recentRuns.length > 0 && (
                <label className="block">
                  <span className="text-xs text-gray-400">Start from a previous run</span>
                  <select
                    aria-label="Start from a previous run"
                    value=""
                    disabled={reusing}
                    onChange={e => void reuseRun(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-gray-700 bg-gray-900 py-1.5 pl-2 pr-8 text-sm text-gray-200"
                  >
                    <option value="">{reusing ? 'Copying…' : 'Copy the inputs of a recent run…'}</option>
                    {recentRuns.slice(0, 15).map(r => (
                      <option key={r.run_id} value={r.run_id}>
                        {r.run_id} · {r.state} · {new Date(r.started_at).toLocaleString()}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {dirUnresolved && (
                <p className="text-xs text-gray-500" role="status">
                  Checking whether this workflow takes a working directory…
                </p>
              )}

              {dirApplies && (
                <div className="space-y-2" data-testid="project-section">
                  {embedded && (
                    <div className="flex items-end gap-2">
                      <label className="min-w-0 flex-1">
                        <span className="text-xs text-gray-400">Project</span>
                        <select
                          aria-label="Project"
                          value={projectChoices.some(p => p.path === dirToSend) ? dirToSend : ''}
                          onChange={e => { if (e.target.value) changeWorkingDirectory(e.target.value, true) }}
                          className="mt-1 w-full rounded-lg border border-gray-700 bg-gray-900 py-1.5 pl-2 pr-8 text-sm text-gray-200"
                        >
                          <option value="">{projectChoices.length ? 'Choose a project…' : 'No saved or recent projects yet'}</option>
                          {savedProjects.length > 0 && (
                            <optgroup label="Saved projects">
                              {savedProjects.map(p => <option key={`s:${p.path}`} value={p.path}>{p.name} — {p.path}</option>)}
                            </optgroup>
                          )}
                          {recentOnly.length > 0 && (
                            <optgroup label="Recently used">
                              {recentOnly.map(path => <option key={`r:${path}`} value={path}>{projectName(path)} — {path}</option>)}
                            </optgroup>
                          )}
                        </select>
                      </label>
                      {currentSaved ? (
                        <button
                          type="button"
                          onClick={() => setSavedProjects(removeProject(dirToSend))}
                          aria-label={`Remove saved project ${currentSaved.name}`}
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-gray-700 px-2 py-1.5 text-xs text-gray-300 hover:text-red-300"
                        >
                          <Trash2 size={13} aria-hidden="true" /> Remove
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setSavedProjects(saveProject(dirToSend))}
                          disabled={!dirToSend || !!dirError}
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-gray-700 px-2 py-1.5 text-xs text-gray-300 hover:text-white disabled:opacity-50"
                        >
                          <Bookmark size={13} aria-hidden="true" /> Save project
                        </button>
                      )}
                    </div>
                  )}
                  <label className="block">
                    <span className="text-xs text-gray-400">Working directory {embedded ? '' : '(optional)'}</span>
                    <input
                      aria-label="Working directory"
                      aria-invalid={!!(dirError || dirServerError)}
                      aria-describedby="workflow-working-directory-hint"
                      value={workingDirectory}
                      onChange={e => changeWorkingDirectory(e.target.value)}
                      placeholder="cao-server's working directory"
                      spellCheck={false}
                      className={`mt-1 w-full rounded-lg border bg-gray-900 px-2 py-1 text-sm text-gray-200 font-mono ${dirError || dirServerError ? 'border-red-700' : 'border-gray-700'}`}
                    />
                    {dirError || dirServerError ? (
                      <p id="workflow-working-directory-hint" className="mt-0.5 whitespace-pre-line text-xs text-red-400" role="alert">
                        Working directory: {dirError || dirServerError}
                      </p>
                    ) : (
                      <p id="workflow-working-directory-hint" className="mt-0.5 text-xs text-gray-500">
                        The Python workflow's project root, as an absolute path.
                        {projectInputKeys.length > 0 && ` ${projectInputKeys.join(', ')} follow${projectInputKeys.length === 1 ? 's' : ''} it.`}
                      </p>
                    )}
                  </label>
                </div>
              )}

              {embedded && pristine.current && inputs.length === 1 && !inputs[0].key && !inputs[0].value ? (
                <p className="text-xs text-gray-500" data-testid="run-form-no-inputs">
                  This workflow declares no inputs.{' '}
                  <button type="button" onClick={() => edited(rows => [...rows])} className="text-gray-300 underline-offset-2 hover:underline">
                    Add an input
                  </button>
                </p>
              ) : (
              <div>
                <span className="text-xs text-gray-400">Inputs</span>
                <div className="mt-1 space-y-2">
                  {inputs.map((row, i) => (isAdvancedRow(row) ? null : renderRow(row, i)))}
                  <button
                    type="button"
                    onClick={addRow}
                    className="inline-flex items-center gap-1 text-xs text-gray-400 hover:text-gray-200"
                  >
                    <Plus size={13} aria-hidden="true" /> Add input
                  </button>
                </div>
              </div>
              )}

              {embedded ? (
                <details className="rounded-lg border border-gray-800 px-2 py-1.5 text-xs text-gray-500" open={advancedHasValue ? true : undefined} data-testid="advanced-settings">
                  <summary className="cursor-pointer select-none hover:text-gray-300">
                    Advanced settings{advancedRows.length ? ` (${advancedRows.map(([r]) => r.key).join(', ')}, run id)` : ' (run id)'}
                  </summary>
                  <div className="mt-2 space-y-2">
                    {advancedRows.map(([row, i]) => renderRow(row, i))}
                    <label className="block">
                      <span className="text-xs text-gray-400">Run id (optional)</span>
                      <input
                        aria-label="Run id"
                        value={runId}
                        onChange={e => setRunId(e.target.value)}
                        placeholder="auto-generated"
                        className="mt-1 w-full rounded-lg border border-gray-700 bg-gray-900 px-2 py-1 text-sm text-gray-200 font-mono"
                      />
                    </label>
                  </div>
                </details>
              ) : (
                <>
                  {advancedRows.length > 0 && (
                    <div className="space-y-2">{advancedRows.map(([row, i]) => renderRow(row, i))}</div>
                  )}
                  <label className="block">
                    <span className="text-xs text-gray-400">Run id (optional)</span>
                    <input
                      value={runId}
                      onChange={e => setRunId(e.target.value)}
                      placeholder="auto-generated"
                      className="mt-1 w-full rounded-lg border border-gray-700 bg-gray-900 px-2 py-1 text-sm text-gray-200 font-mono"
                    />
                  </label>
                </>
              )}

              {/* Run takes the full width; Validate and View spec share the row
                  below, so no label wraps in the narrow side column. */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={submit}
                  disabled={!selected || submitting || invalid}
                  className="col-span-2 inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-emerald-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {submitting ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                  Run workflow
                </button>
                <button
                  type="button"
                  onClick={validate}
                  disabled={!selected || validating}
                  className="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-800 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {validating ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <ListChecks size={14} aria-hidden="true" />}
                  Validate
                </button>
                <button
                  ref={viewSpecRef}
                  type="button"
                  onClick={viewSpec}
                  disabled={!selected}
                  className="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-800 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <FileCode size={14} aria-hidden="true" />
                  View spec
                </button>
              </div>

              <WorkflowSpecViewer
                open={specOpen}
                workflowName={selected}
                spec={spec}
                loading={loadingSpec}
                error={specError}
                onClose={() => setSpecOpen(false)}
                returnFocusRef={viewSpecRef}
              />

              {validation && (
                <div
                  role="status"
                  className={`rounded-lg border p-2 text-xs ${validation.status === 'fail' ? 'border-red-800/60 text-red-300' : 'border-emerald-800/60 text-emerald-300'}`}
                >
                  <p className="font-medium">
                    {validation.status === 'fail' ? 'Validation failed' : 'Valid'}
                    {validation.findings?.length ? ` — ${validation.findings.length} finding${validation.findings.length > 1 ? 's' : ''}` : ''}
                  </p>
                  {[...validation.errors.map(e => ({ key: `e:${e}`, text: e })),
                    ...(validation.findings ?? []).map((f, i) => ({ key: `f:${i}`, text: `line ${f.line} [${f.severity}] ${f.rule_id}: ${f.message}` })),
                  ].map(row => <p key={row.key} className="mt-1 font-mono text-gray-300">{row.text}</p>)}
                </div>
              )}

              {pendingApproval && (
                <div role="alert" className="rounded-lg border border-amber-700/60 bg-amber-950/30 p-3 space-y-2">
                  <p className="text-sm text-amber-200">
                    This workflow plan needs your approval before it can run. Approving covers this
                    script with exactly these inputs{dirToSend ? ' in this working directory' : ''}; changing
                    any of them needs a new approval.
                  </p>
                  <p className="text-xs text-gray-400">
                    Plan id: <code className="break-all font-mono text-gray-300">{pendingApproval.planId}</code>
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={approveAndRun}
                      disabled={submitting || invalid}
                      className="inline-flex items-center gap-2 rounded-lg bg-amber-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-600 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {submitting ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <ShieldCheck size={14} aria-hidden="true" />}
                      Approve &amp; run
                    </button>
                    <button
                      type="button"
                      onClick={() => setPendingApproval(null)}
                      disabled={submitting}
                      className="rounded-lg px-3 py-1.5 text-sm text-gray-400 hover:text-gray-200"
                    >
                      Not now
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
