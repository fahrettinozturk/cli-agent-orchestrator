// Workflow run controls in the web UI: the run/validate/spec/approve/cancel/
// resume/result/artifact client methods, the store's approval outcomes, and the
// launcher, plan-approval form, result panel and report viewer components.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup, act } from '@testing-library/react'
import { api, WorkflowRunResult } from '../api'
import { useStore } from '../store'
import { PlanApprovalForm } from '../components/workflow/PlanApprovalForm'
import { RunResultPanel, findReportPaths } from '../components/workflow/RunResultPanel'
import { RunArtifacts } from '../components/workflow/RunArtifacts'
import {
  WorkflowLauncher, LAUNCHER_DRAFT_KEY, loadLauncherDraft, rowsFromDeclaredInputs, coerceInput,
  draftKey, workingDirectoryError,
} from '../components/workflow/WorkflowLauncher'

function ok(data: unknown) {
  return { ok: true, status: 200, statusText: 'OK', json: () => Promise.resolve(data), text: () => Promise.resolve(JSON.stringify(data)) }
}
function fail(status: number, detail: unknown) {
  return { ok: false, status, statusText: 'Error', json: () => Promise.resolve({ detail }) }
}

const DEF = { name: 'review_flow', source_path: '/wf/review_flow.py', mode: 'script', step_count: null, description: '', indexed_at: '' }

describe('workflow run-control client methods', () => {
  const mockFetch = vi.fn()
  beforeEach(() => vi.stubGlobal('fetch', mockFetch))
  afterEach(() => { vi.restoreAllMocks(); mockFetch.mockReset() })

  it('listWorkflows fetches /workflows (definitions, not runs)', async () => {
    mockFetch.mockResolvedValueOnce(ok([DEF]))
    expect(await api.listWorkflows()).toEqual([DEF])
    expect(mockFetch).toHaveBeenCalledWith('/workflows', expect.any(Object))
  })

  it('submitWorkflowRun POSTs the async :submit twin with a JSON body', async () => {
    mockFetch.mockResolvedValueOnce(ok({ run_id: 'run-1', state: 'running' }))
    const body = { name_or_path: 'review_flow', inputs: { topic: 't', report: '/tmp/report.md' }, run_id: 'run-1' }
    const ack = await api.submitWorkflowRun(body)
    expect(ack.run_id).toBe('run-1')
    const [url, opts] = mockFetch.mock.calls[0]
    expect(url).toBe('/workflows/runs:submit')
    expect(opts.method).toBe('POST')
    expect(JSON.parse(opts.body)).toEqual(body)
    expect(opts.headers['Content-Type']).toBe('application/json')
  })

  it('cancelWorkflowRun POSTs the cancel route with no body; resume POSTs resume', async () => {
    mockFetch.mockResolvedValueOnce(ok({ success: true, run_id: 'run-1' }))
    await api.cancelWorkflowRun('run-1')
    expect(mockFetch.mock.calls[0][0]).toBe('/workflows/runs/run-1/cancel')
    expect(mockFetch.mock.calls[0][1].body).toBeUndefined()
    mockFetch.mockResolvedValueOnce(ok({ run_id: 'run-1', state: 'running' }))
    await api.resumeWorkflowRun('run-1')
    expect(mockFetch.mock.calls[1][0]).toBe('/workflows/runs/run-1/resume')
    expect(mockFetch.mock.calls[1][1].method).toBe('POST')
  })

  it('approveWorkflowPlan POSTs the plan id verbatim in the body', async () => {
    mockFetch.mockResolvedValueOnce(ok({ plan_id: 'plan-v1:75048c5db632', approved: true, changed: true }))
    expect((await api.approveWorkflowPlan('plan-v1:75048c5db632')).approved).toBe(true)
    const [url, opts] = mockFetch.mock.calls[0]
    expect(url).toBe('/workflows/plans/approve')
    expect(JSON.parse(opts.body)).toEqual({ plan_id: 'plan-v1:75048c5db632' })
  })

  it('validateWorkflow POSTs {path}', async () => {
    mockFetch.mockResolvedValueOnce(ok({ status: 'pass', errors: [], findings: [] }))
    expect((await api.validateWorkflow('/wf/review_flow.py')).status).toBe('pass')
    expect(mockFetch.mock.calls[0][0]).toBe('/workflows/validate')
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ path: '/wf/review_flow.py' })
  })

  it('getWorkflowRunResult and getWorkflowSpec encode their path segment', async () => {
    mockFetch.mockResolvedValueOnce(ok({ run_id: 'a b', state: 'completed', steps: [] }))
    await api.getWorkflowRunResult('a b')
    expect(mockFetch.mock.calls[0][0]).toBe('/workflows/runs/a%20b/result')
    mockFetch.mockResolvedValueOnce(ok({ name: 'wf', source: 'x' }))
    await api.getWorkflowSpec('a/b')
    expect(mockFetch.mock.calls[1][0]).toBe('/workflows/a%2Fb')
  })

  it('listWorkflowArtifacts / getWorkflowArtifact encode the run id and input', async () => {
    mockFetch.mockResolvedValueOnce(ok({ run_id: 'r 1', artifacts: [] }))
    await api.listWorkflowArtifacts('r 1')
    expect(mockFetch.mock.calls[0][0]).toBe('/workflows/runs/r%201/artifacts')
    mockFetch.mockResolvedValueOnce(ok({ run_id: 'r1', input: 'report', path: '/tmp/x.md', size: 1, content: 'x' }))
    await api.getWorkflowArtifact('r1', 'report')
    expect(mockFetch.mock.calls[1][0]).toBe('/workflows/runs/r1/artifacts/report')
  })

  it('surfaces ApiError detail on a bad-inputs 400 from submit', async () => {
    mockFetch.mockResolvedValueOnce(fail(400, "undeclared input 'topc'"))
    await expect(api.submitWorkflowRun({ name_or_path: 'wf', inputs: { topc: 'x' } }))
      .rejects.toMatchObject({ status: 400, detail: "undeclared input 'topc'" })
  })
})

describe('store approval outcomes', () => {
  const mockFetch = vi.fn()
  beforeEach(() => vi.stubGlobal('fetch', mockFetch))
  afterEach(() => { vi.restoreAllMocks(); mockFetch.mockReset() })

  it('startWorkflowRun hands back the plan id on an approval_required 403', async () => {
    mockFetch.mockResolvedValueOnce(fail(403, { kind: 'approval_required', plan_id: 'plan-v1:abc', message: 'needs approval' }))
    expect(await useStore.getState().startWorkflowRun('wf', { topic: 't' }, 'run-1'))
      .toEqual({ approvalPlanId: 'plan-v1:abc', message: 'needs approval' })
  })

  it('startWorkflowRun returns null (not a plan) on other refusals', async () => {
    mockFetch.mockResolvedValueOnce(fail(503, { kind: 'plan_identity_unavailable', plan_id: null, message: 'freeze failed' }))
    expect(await useStore.getState().startWorkflowRun('wf', {})).toBeNull()
  })

  it('startWorkflowRun sends working_directory only when given', async () => {
    mockFetch.mockResolvedValue(ok({ run_id: 'run-1', state: 'running' }))
    vi.spyOn(useStore.getState(), 'fetchWorkflowRuns').mockResolvedValue(null)
    const select = useStore.getState().selectWorkflowRun
    useStore.setState({ selectWorkflowRun: async () => {} })
    try {
      await useStore.getState().startWorkflowRun('wf', {}, undefined, '/srv/project')
      await useStore.getState().startWorkflowRun('wf', {})
    } finally {
      useStore.setState({ selectWorkflowRun: select })
    }
    const submits = mockFetch.mock.calls.filter(c => c[0] === '/workflows/runs:submit').map(c => JSON.parse(c[1].body))
    expect(submits[0].working_directory).toBe('/srv/project')
    expect(submits[1]).not.toHaveProperty('working_directory')
  })

  it('startWorkflowRun hands back a refused working directory instead of a notice', async () => {
    mockFetch.mockResolvedValueOnce(fail(422, 'working_directory must not be a blocked system directory'))
    expect(await useStore.getState().startWorkflowRun('wf', {}, undefined, '/etc'))
      .toEqual({ workingDirectoryError: 'working_directory must not be a blocked system directory' })
  })

  it('resumeWorkflowRun also hands back the plan id on approval_required', async () => {
    mockFetch.mockResolvedValueOnce(fail(403, { kind: 'approval_required', plan_id: 'plan-v1:def', message: 'changed' }))
    expect(await useStore.getState().resumeWorkflowRun('run-1')).toEqual({ approvalPlanId: 'plan-v1:def', message: 'changed' })
  })
})

describe('WorkflowLauncher', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => { cleanup(); vi.restoreAllMocks() })

  it('builds input rows from the declared inputs, required first, defaults filled', () => {
    expect(rowsFromDeclaredInputs({
      tone: { type: 'string', required: false, default: 'plain' },
      topic: { type: 'string', required: true },
    })).toEqual([
      { key: 'topic', value: '', required: true, type: 'string' },
      { key: 'tone', value: 'plain', required: false, type: 'string' },
    ])
    expect(rowsFromDeclaredInputs({})).toEqual([{ key: '', value: '' }])
    expect(rowsFromDeclaredInputs(undefined)).toEqual([{ key: '', value: '' }])
  })

  it('lists the stored workflows by name only, without their descriptions', async () => {
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([
      { ...DEF, description: 'Review the open pull requests' },
      { ...DEF, name: 'nightly-check', source_path: '/wf/nightly-check.yaml', description: 'Check the orders pipeline' },
    ])
    vi.spyOn(api, 'getWorkflowSpec').mockResolvedValue({ name: 'review_flow', inputs: {} })
    render(<WorkflowLauncher />)
    fireEvent.click(screen.getByRole('button', { name: /Run a workflow/ }))
    const select = await screen.findByRole('combobox')
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(2))
    expect(within(select).getAllByRole('option').map(o => o.textContent)).toEqual(['review_flow', 'nightly-check'])
  })

  it('prefills the selected workflow’s declared inputs when opened', async () => {
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([DEF])
    vi.spyOn(api, 'getWorkflowSpec').mockResolvedValue({ name: 'review_flow', inputs: { topic: { type: 'string', required: true }, report: { type: 'string', default: '/tmp/report.md' } } })
    render(<WorkflowLauncher />)
    fireEvent.click(screen.getByRole('button', { name: /Run a workflow/ }))
    await waitFor(() => expect((screen.getByLabelText('Input 1 name') as HTMLInputElement).value).toBe('topic'))
    expect((screen.getByLabelText('Input 2 value') as HTMLInputElement).value).toBe('/tmp/report.md')
    expect(screen.getByLabelText('Input 1 value').getAttribute('placeholder')).toContain('required')
  })

  it('does not overwrite rows the user already edited', async () => {
    let resolveSpec: (v: any) => void = () => {}
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([DEF])
    vi.spyOn(api, 'getWorkflowSpec').mockReturnValue(new Promise(r => { resolveSpec = r }))
    render(<WorkflowLauncher />)
    fireEvent.click(screen.getByRole('button', { name: /Run a workflow/ }))
    const key = await screen.findByLabelText('Input 1 name')
    fireEvent.change(key, { target: { value: 'mine' } })
    resolveSpec({ name: 'review_flow', inputs: { topic: { type: 'string' } } })
    await new Promise(r => setTimeout(r, 0))
    expect((screen.getByLabelText('Input 1 name') as HTMLInputElement).value).toBe('mine')
  })

  it('coerces values by the declared type, like the CLI', () => {
    expect(coerceInput({ key: 'n', value: ' 3 ', type: 'int' })).toEqual({ value: 3 })
    expect(coerceInput({ key: 'n', value: '-2', type: 'int' })).toEqual({ value: -2 })
    expect(coerceInput({ key: 'n', value: '2.5', type: 'int' }).error).toBeTruthy()
    expect(coerceInput({ key: 'n', value: 'two', type: 'int' }).error).toBeTruthy()
    expect(coerceInput({ key: 'n', value: '', type: 'int' })).toEqual({})
    expect(coerceInput({ key: 'b', value: 'True', type: 'bool' })).toEqual({ value: true })
    expect(coerceInput({ key: 'b', value: '', type: 'bool' })).toEqual({ value: false })
    expect(coerceInput({ key: 's', value: '42', type: 'string' })).toEqual({ value: '42' })
    expect(coerceInput({ key: 'p', value: 'true', type: 'path' })).toEqual({ value: 'true' })
    // Undeclared rows: the CLI's `_coerce` guess.
    expect(coerceInput({ key: 'x', value: '7' })).toEqual({ value: 7 })
    expect(coerceInput({ key: 'x', value: 'false' })).toEqual({ value: false })
    expect(coerceInput({ key: 'x', value: 'hello' })).toEqual({ value: 'hello' })
  })

  it('sends declared int and bool inputs as a number and a boolean', async () => {
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([DEF])
    vi.spyOn(api, 'getWorkflowSpec').mockResolvedValue({ name: 'review_flow', inputs: {
      topic: { type: 'string', required: true },
      concurrency: { type: 'int', required: false, default: 2 },
      strict: { type: 'bool', required: false, default: false },
    } })
    const submit = vi.spyOn(api, 'submitWorkflowRun').mockResolvedValue({ run_id: 'r1', state: 'running' })
    vi.spyOn(api, 'listWorkflowRuns').mockResolvedValue([])
    render(<WorkflowLauncher />)
    fireEvent.click(screen.getByRole('button', { name: /Run a workflow/ }))
    await waitFor(() => expect((screen.getByLabelText('Input 3 name') as HTMLInputElement).value).toBe('strict'))
    fireEvent.change(screen.getByLabelText('Input 1 value'), { target: { value: 'auth' } })
    fireEvent.change(screen.getByLabelText('Input 2 value'), { target: { value: '4' } })
    fireEvent.click(screen.getByLabelText('Input 3 value'))
    fireEvent.click(screen.getByRole('button', { name: /Run workflow/ }))
    await waitFor(() => expect(submit).toHaveBeenCalled())
    expect(submit.mock.calls[0][0].inputs).toEqual({ topic: 'auth', concurrency: 4, strict: true })
  })

  it('blocks the run with an inline error when an int input is not a whole number', async () => {
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([DEF])
    vi.spyOn(api, 'getWorkflowSpec').mockResolvedValue({ name: 'review_flow', inputs: { concurrency: { type: 'int', default: 2 } } })
    const submit = vi.spyOn(api, 'submitWorkflowRun')
    render(<WorkflowLauncher />)
    fireEvent.click(screen.getByRole('button', { name: /Run a workflow/ }))
    await waitFor(() => expect((screen.getByLabelText('Input 1 value') as HTMLInputElement).value).toBe('2'))
    fireEvent.change(screen.getByLabelText('Input 1 value'), { target: { value: 'lots' } })
    expect(screen.getByRole('alert').textContent).toContain('concurrency: Must be a whole number')
    const runButton = screen.getByRole('button', { name: /Run workflow/ }) as HTMLButtonElement
    expect(runButton.disabled).toBe(true)
    fireEvent.click(runButton)
    expect(submit).not.toHaveBeenCalled()
  })

  const inputs = [{ key: 'topic', value: 't' }, { key: 'report', value: '/tmp/report.md' }]
  const forDraft = JSON.stringify(['review_flow', inputs, 'run-1'])

  it('restores a pending approval after a reload and opens itself', async () => {
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 'review_flow', runId: 'run-1', inputs, pendingApproval: { planId: 'plan-v2:abc', forDraft } }))
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([DEF])
    const spec = vi.spyOn(api, 'getWorkflowSpec')
    render(<WorkflowLauncher />)
    expect(await screen.findByText('plan-v2:abc')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Approve & run/ })).toBeTruthy()
    expect(spec).not.toHaveBeenCalled() // a restored draft wins over the prefill
  })

  it('does not bring the approval back after Approve & run starts a run', async () => {
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 'review_flow', runId: 'run-1', inputs, pendingApproval: { planId: 'plan-v2:abc', forDraft } }))
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([DEF])
    const approve = vi.spyOn(api, 'approveWorkflowPlan').mockResolvedValue({ plan_id: 'plan-v2:abc', approved: true, changed: true })
    const submit = vi.spyOn(api, 'submitWorkflowRun').mockResolvedValue({ run_id: 'run-1', state: 'running' })
    vi.spyOn(api, 'listWorkflowRuns').mockResolvedValue([])
    // Opening the run's page replaces the Workflows list, so the launcher
    // unmounts before startWorkflowRun returns to it.
    const selectWorkflowRun = useStore.getState().selectWorkflowRun
    const first = render(<WorkflowLauncher />)
    useStore.setState({ selectWorkflowRun: async () => { first.unmount() } })
    try {
      fireEvent.click(await screen.findByRole('button', { name: /Approve & run/ }))
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(loadLauncherDraft()?.pendingApproval).toBeNull())
    } finally {
      useStore.setState({ selectWorkflowRun })
    }
    expect(approve).toHaveBeenCalledTimes(1)

    // Back on the Workflows list: the run started, so there is nothing to approve.
    render(<WorkflowLauncher />)
    expect(screen.queryByText('plan-v2:abc')).toBeNull()
    expect(screen.queryByRole('button', { name: /Approve & run/ })).toBeNull()
  })

  it('shows and keeps the new plan when the resubmit after approval is refused again', async () => {
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 'review_flow', runId: 'run-1', inputs, pendingApproval: { planId: 'plan-v2:abc', forDraft } }))
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([DEF])
    vi.spyOn(api, 'approveWorkflowPlan').mockResolvedValue({ plan_id: 'plan-v2:abc', approved: true, changed: true })
    vi.spyOn(api, 'submitWorkflowRun').mockRejectedValue(Object.assign(new Error('needs approval'), {
      kind: 'approval_required', detail: 'the script changed', detailMeta: { plan_id: 'plan-v2:def' },
    }))
    render(<WorkflowLauncher />)
    fireEvent.click(await screen.findByRole('button', { name: /Approve & run/ }))
    expect(await screen.findByText('plan-v2:def')).toBeTruthy()
    expect(screen.queryByText('plan-v2:abc')).toBeNull()
    expect(loadLauncherDraft()?.pendingApproval?.planId).toBe('plan-v2:def')
  })

  it('drops a stored approval that no longer matches the draft', () => {
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 'review_flow', runId: 'other', inputs, pendingApproval: { planId: 'plan-v2:abc', forDraft } }))
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([])
    render(<WorkflowLauncher />)
    expect(screen.queryByText('plan-v2:abc')).toBeNull()
  })

  it('ignores malformed drafts', () => {
    localStorage.setItem(LAUNCHER_DRAFT_KEY, 'not json')
    expect(loadLauncherDraft()).toBeNull()
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 1 }))
    expect(loadLauncherDraft()).toBeNull()
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 'a', runId: '', inputs: [{ key: 'k', value: 'v' }, 7], pendingApproval: { planId: 3 } }))
    expect(loadLauncherDraft()).toEqual({ selected: 'a', runId: '', inputs: [{ key: 'k', value: 'v' }], workingDirectory: '', pendingApproval: null })
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 'a', runId: '', inputs: [], workingDirectory: 42, pendingApproval: null }))
    expect(loadLauncherDraft()?.workingDirectory).toBe('')
  })
})

describe('WorkflowLauncher working directory', () => {
  const YAML_DEF = { ...DEF, name: 'nightly-check', source_path: '/wf/nightly-check.yaml', mode: 'sequential' }
  const inputs = [{ key: 'topic', value: 't' }]
  let selectWorkflowRun: ReturnType<typeof useStore.getState>['selectWorkflowRun']
  beforeEach(() => {
    localStorage.clear()
    selectWorkflowRun = useStore.getState().selectWorkflowRun
    // Starting a run would open its page; the launcher stays put for the assertions.
    useStore.setState({ selectWorkflowRun: async () => {} })
    vi.spyOn(api, 'listWorkflowRuns').mockResolvedValue([])
  })
  afterEach(() => { cleanup(); vi.restoreAllMocks(); useStore.setState({ selectWorkflowRun }) })

  const openOn = async (defs = [DEF]) => {
    vi.spyOn(api, 'listWorkflows').mockResolvedValue(defs)
    vi.spyOn(api, 'getWorkflowSpec').mockResolvedValue({ name: defs[0].name, inputs: {} })
    render(<WorkflowLauncher />)
    fireEvent.click(screen.getByRole('button', { name: /Run a workflow/ }))
    await screen.findByRole('combobox')
    await waitFor(() => expect(within(screen.getByRole('combobox')).getAllByRole('option')).toHaveLength(defs.length))
  }

  it('checks the shape of a directory like the server does', () => {
    expect(workingDirectoryError('')).toBeUndefined()
    expect(workingDirectoryError('/srv/project')).toBeUndefined()
    expect(workingDirectoryError('relative/dir')).toMatch(/absolute/)
    expect(workingDirectoryError('~/project')).toMatch(/~/)
    expect(workingDirectoryError('/a\0b')).toMatch(/NUL/)
  })

  it('keeps the old approval identity when no directory is set, and a new one when it is', () => {
    expect(draftKey('wf', inputs, 'r')).toBe(JSON.stringify(['wf', inputs, 'r']))
    expect(draftKey('wf', inputs, 'r', '')).toBe(JSON.stringify(['wf', inputs, 'r']))
    expect(draftKey('wf', inputs, 'r', '/srv/a')).not.toBe(draftKey('wf', inputs, 'r', '/srv/b'))
  })

  it('sends working_directory for a Python workflow', async () => {
    const submit = vi.spyOn(api, 'submitWorkflowRun').mockResolvedValue({ run_id: 'r1', state: 'running' })
    await openOn()
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: ' /srv/project ' } })
    fireEvent.click(screen.getByRole('button', { name: /Run workflow/ }))
    await waitFor(() => expect(submit).toHaveBeenCalled())
    expect(submit.mock.calls[0][0]).toMatchObject({ name_or_path: 'review_flow', working_directory: '/srv/project' })
  })

  it('omits working_directory when left empty (unchanged request)', async () => {
    const submit = vi.spyOn(api, 'submitWorkflowRun').mockResolvedValue({ run_id: 'r1', state: 'running' })
    await openOn()
    fireEvent.click(screen.getByRole('button', { name: /Run workflow/ }))
    await waitFor(() => expect(submit).toHaveBeenCalled())
    expect(submit.mock.calls[0][0]).not.toHaveProperty('working_directory')
  })

  it('offers no working directory for a YAML workflow and never sends one', async () => {
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 'nightly-check', runId: '', inputs: [], workingDirectory: '/srv/project', pendingApproval: null }))
    const submit = vi.spyOn(api, 'submitWorkflowRun').mockResolvedValue({ run_id: 'r1', state: 'running' })
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([YAML_DEF])
    vi.spyOn(api, 'getWorkflowSpec').mockResolvedValue({ name: 'nightly-check', inputs: {} })
    render(<WorkflowLauncher />)
    fireEvent.click(screen.getByRole('button', { name: /Run a workflow/ }))
    await waitFor(() => expect(screen.queryByLabelText('Working directory')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: /Run workflow/ }))
    await waitFor(() => expect(submit).toHaveBeenCalled())
    expect(submit.mock.calls[0][0]).not.toHaveProperty('working_directory')
  })

  it('blocks a relative directory inline without submitting', async () => {
    const submit = vi.spyOn(api, 'submitWorkflowRun')
    await openOn()
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: 'projects/app' } })
    expect(screen.getByRole('alert').textContent).toContain('Working directory: Must be an absolute path')
    const runButton = screen.getByRole('button', { name: /Run workflow/ }) as HTMLButtonElement
    expect(runButton.disabled).toBe(true)
    fireEvent.click(runButton)
    expect(submit).not.toHaveBeenCalled()
  })

  it('shows the server refusing the directory beside the field, and clears it on edit', async () => {
    const mockFetch = vi.fn()
    vi.stubGlobal('fetch', mockFetch)
    await openOn()
    const notice = vi.spyOn(useStore.getState(), 'showWorkflowNotice')
    mockFetch.mockResolvedValueOnce(fail(422, 'working_directory must name an existing directory'))
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/no/such/dir' } })
    fireEvent.click(screen.getByRole('button', { name: /Run workflow/ }))
    expect((await screen.findByRole('alert')).textContent).toContain('working_directory must name an existing directory')
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).working_directory).toBe('/no/such/dir')
    expect(notice).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/no/such/dir2' } })
    expect(screen.queryByRole('alert')).toBeNull()
    vi.unstubAllGlobals()
  })

  it('restores the directory after a reload', async () => {
    vi.spyOn(api, 'submitWorkflowRun').mockResolvedValue({ run_id: 'r1', state: 'running' })
    await openOn()
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/srv/project' } })
    await waitFor(() => expect(loadLauncherDraft()?.workingDirectory).toBe('/srv/project'))
    cleanup()
    await openOn()
    expect((screen.getByLabelText('Working directory') as HTMLInputElement).value).toBe('/srv/project')
  })

  it('binds a pending approval to the directory: restored as is, cleared when it changes', async () => {
    const forDraft = draftKey('review_flow', inputs, 'run-1', '/srv/a')
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 'review_flow', runId: 'run-1', inputs, workingDirectory: '/srv/a', pendingApproval: { planId: 'plan-v2:abc', forDraft } }))
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([DEF])
    render(<WorkflowLauncher />)
    expect(await screen.findByText('plan-v2:abc')).toBeTruthy()
    expect(screen.getByText(/in this working directory/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/srv/b' } })
    await waitFor(() => expect(screen.queryByText('plan-v2:abc')).toBeNull())
    expect(loadLauncherDraft()?.pendingApproval).toBeNull()
  })

  it('drops an approval answer that arrives after the directory changed', async () => {
    let refuse: (e: unknown) => void = () => {}
    const submit = vi.spyOn(api, 'submitWorkflowRun').mockReturnValue(new Promise((_, reject) => { refuse = reject }))
    await openOn()
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/srv/a' } })
    fireEvent.click(screen.getByRole('button', { name: /Run workflow/ }))
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect(submit.mock.calls[0][0].working_directory).toBe('/srv/a')
    // The user moves to another directory before the server answers for /srv/a.
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/srv/b' } })
    await act(async () => {
      refuse(Object.assign(new Error('needs approval'), {
        kind: 'approval_required', detail: 'needs approval', detailMeta: { plan_id: 'plan-v2:for-a' },
      }))
    })
    expect(screen.queryByText('plan-v2:for-a')).toBeNull()
    expect(screen.queryByRole('button', { name: /Approve & run/ })).toBeNull()
    expect(loadLauncherDraft()).toMatchObject({ workingDirectory: '/srv/b', pendingApproval: null })
  })

  it('runs nothing when the directory changes while a plan is being approved', async () => {
    const forDraft = draftKey('review_flow', inputs, 'run-1', '/srv/a')
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 'review_flow', runId: 'run-1', inputs, workingDirectory: '/srv/a', pendingApproval: { planId: 'plan-v2:abc', forDraft } }))
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([DEF])
    let approved: (v: any) => void = () => {}
    vi.spyOn(api, 'approveWorkflowPlan').mockReturnValue(new Promise(r => { approved = r }))
    const submit = vi.spyOn(api, 'submitWorkflowRun')
    render(<WorkflowLauncher />)
    fireEvent.click(await screen.findByRole('button', { name: /Approve & run/ }))
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/srv/b' } })
    await act(async () => { approved({ plan_id: 'plan-v2:abc', approved: true, changed: true }) })
    expect(submit).not.toHaveBeenCalled()
    expect(loadLauncherDraft()?.pendingApproval).toBeNull()
  })

  it('embedded YAML launcher with a saved directory and slow metadata never shows or sends it', async () => {
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 'nightly-check', runId: '', inputs: [], workingDirectory: '/srv/project', pendingApproval: null }))
    let listed: (rows: any) => void = () => {}
    vi.spyOn(api, 'listWorkflows').mockReturnValue(new Promise(r => { listed = r }))
    vi.spyOn(api, 'getWorkflowSpec').mockResolvedValue({ name: 'nightly-check', inputs: {} })
    const submit = vi.spyOn(api, 'submitWorkflowRun').mockResolvedValue({ run_id: 'r1', state: 'running' })
    render(<WorkflowLauncher embedded name="nightly-check" />)
    // Metadata not here yet: no field, and the run waits rather than guessing.
    expect(screen.queryByLabelText('Working directory')).toBeNull()
    const runButton = () => screen.getByRole('button', { name: /Run workflow/ }) as HTMLButtonElement
    expect(runButton().disabled).toBe(true)
    fireEvent.click(runButton())
    expect(submit).not.toHaveBeenCalled()
    await act(async () => { listed([YAML_DEF]) })
    await waitFor(() => expect(runButton().disabled).toBe(false))
    expect(screen.queryByLabelText('Working directory')).toBeNull()
    fireEvent.click(runButton())
    await waitFor(() => expect(submit).toHaveBeenCalled())
    expect(submit.mock.calls[0][0]).not.toHaveProperty('working_directory')
  })

  it('an embedded launcher given its definition knows a Python workflow at once', () => {
    vi.spyOn(api, 'listWorkflows').mockReturnValue(new Promise(() => {}))
    vi.spyOn(api, 'getWorkflowSpec').mockReturnValue(new Promise(() => {}))
    const { unmount } = render(<WorkflowLauncher embedded name="review_flow" def={DEF} />)
    expect(screen.getByLabelText('Working directory')).toBeTruthy()
    unmount()
    render(<WorkflowLauncher embedded name="nightly-check" def={YAML_DEF} />)
    expect(screen.queryByLabelText('Working directory')).toBeNull()
  })

  it('Approve & run resubmits with the same directory the plan was refused for', async () => {
    const forDraft = draftKey('review_flow', inputs, 'run-1', '/srv/a')
    localStorage.setItem(LAUNCHER_DRAFT_KEY, JSON.stringify({ selected: 'review_flow', runId: 'run-1', inputs, workingDirectory: '/srv/a', pendingApproval: { planId: 'plan-v2:abc', forDraft } }))
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([DEF])
    const approve = vi.spyOn(api, 'approveWorkflowPlan').mockResolvedValue({ plan_id: 'plan-v2:abc', approved: true, changed: true })
    const submit = vi.spyOn(api, 'submitWorkflowRun').mockResolvedValue({ run_id: 'run-1', state: 'running' })
    render(<WorkflowLauncher />)
    fireEvent.click(await screen.findByRole('button', { name: /Approve & run/ }))
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect(approve).toHaveBeenCalledWith('plan-v2:abc')
    expect(submit.mock.calls[0][0]).toMatchObject({ run_id: 'run-1', inputs: { topic: 't' }, working_directory: '/srv/a' })
  })
})

describe('PlanApprovalForm', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks() })

  it('approves the pasted id verbatim and reports the outcome', async () => {
    const spy = vi.spyOn(api, 'approveWorkflowPlan').mockResolvedValue({ plan_id: 'plan-v2:abc', approved: true, changed: true, approved_at: 't0' })
    render(<PlanApprovalForm />)
    fireEvent.click(screen.getByText('Approve a plan id'))
    fireEvent.change(screen.getByLabelText('Plan id'), { target: { value: ' plan-v2:abc ' } })
    fireEvent.click(screen.getByRole('button', { name: /Approve$/ }))
    expect(await screen.findByRole('status')).toBeTruthy()
    expect(spy).toHaveBeenCalledWith('plan-v2:abc')
    expect(screen.getByRole('status').textContent).toContain('Approved at t0')
  })

  it('says when the plan was already approved', async () => {
    vi.spyOn(api, 'approveWorkflowPlan').mockResolvedValue({ plan_id: 'p', approved: true, changed: false })
    render(<PlanApprovalForm />)
    fireEvent.click(screen.getByText('Approve a plan id'))
    fireEvent.change(screen.getByLabelText('Plan id'), { target: { value: 'p' } })
    fireEvent.click(screen.getByRole('button', { name: /Approve$/ }))
    expect((await screen.findByRole('status')).textContent).toContain('Already approved')
  })
})

describe('RunResultPanel', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks() })
  const base: WorkflowRunResult = { run_id: 'r', workflow_name: 'wf', state: 'completed', started_at: '', steps: [] }

  it('lifts report-like paths out of step outputs, once each', () => {
    const r = {
      ...base,
      steps: [
        { id: 'a', state: 'completed', attempts: 1, output: { findings: 'x', report_path: '/tmp/report.md' } },
        { id: 'b', state: 'completed', attempts: 1, output: { nested: { file: '/tmp/report.md' }, other: '/tmp/notes.md' } },
      ],
    }
    expect(findReportPaths(r)).toEqual(['/tmp/report.md', '/tmp/notes.md'])
  })

  it('ignores prose that merely mentions a report', () => {
    expect(findReportPaths({ ...base, steps: [{ id: 'a', state: 'completed', attempts: 1, output: { report: 'all good' } }] })).toEqual([])
  })

  it('does not fetch while the run is still going', () => {
    const spy = vi.spyOn(api, 'getWorkflowRunResult')
    const { container } = render(<RunResultPanel runId="r" terminal={false} state="running" />)
    expect(spy).not.toHaveBeenCalled()
    expect(container.textContent).toBe('')
  })

  it('shows the final state and the report path once terminal', async () => {
    vi.spyOn(api, 'getWorkflowRunResult').mockResolvedValue({
      ...base, finished_at: 't1',
      steps: [{ id: 'write-report', state: 'completed', attempts: 1, output: { report: '/tmp/report.md' } }],
    })
    render(<RunResultPanel runId="r" terminal state="completed" />)
    expect(await screen.findByText('/tmp/report.md')).toBeTruthy()
    expect(screen.getByText('completed')).toBeTruthy()
  })
})

describe('RunArtifacts', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks() })

  it('does not ask while the run is still going', () => {
    const list = vi.spyOn(api, 'listWorkflowArtifacts')
    const { container } = render(<RunArtifacts runId="r1" terminal={false} />)
    expect(list).not.toHaveBeenCalled()
    expect(container.textContent).toBe('')
  })

  it('shows a View button per artifact and renders the report as text, not HTML', async () => {
    vi.spyOn(api, 'listWorkflowArtifacts').mockResolvedValue({
      run_id: 'r1',
      artifacts: [
        { input: 'report', path: '/tmp/report.md', available: true, size: 30 },
        { input: 'draft', path: '/tmp/draft.md', available: false, size: null },
      ],
    })
    const get = vi.spyOn(api, 'getWorkflowArtifact').mockResolvedValue({
      run_id: 'r1', input: 'report', path: '/tmp/report.md', size: 30,
      content: '# Summary\n<img src=x onerror=alert(1)>',
    })
    const { container } = render(<RunArtifacts runId="r1" terminal={true} />)
    const view = await screen.findByRole('button', { name: /View report/ })
    expect(screen.getByRole('button', { name: /View draft/ })).toBeDisabled()
    fireEvent.click(view)
    await waitFor(() => expect(get).toHaveBeenCalledWith('r1', 'report'))
    const pre = await waitFor(() => {
      const el = container.querySelector('pre')
      expect(el).not.toBeNull()
      return el!
    })
    expect(pre.textContent).toContain('<img src=x onerror=alert(1)>')
    expect(container.querySelector('img')).toBeNull()
  })

  it('renders nothing when the run declared no report', async () => {
    vi.spyOn(api, 'listWorkflowArtifacts').mockResolvedValue({ run_id: 'r1', artifacts: [] })
    const { container } = render(<RunArtifacts runId="r1" terminal={true} />)
    await waitFor(() => expect(api.listWorkflowArtifacts).toHaveBeenCalled())
    expect(container.textContent).toBe('')
  })
})
