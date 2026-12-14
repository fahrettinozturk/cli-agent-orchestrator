// The Workflows tab as the one screen for a development run: the launcher's
// writing inputs, projects and "start from a previous run"; the gate's formatted
// plan; the run's live status and inline prompt answers; the readable report.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react'
import { api, type RunSummaryRow, type WorkflowDefRow } from '../api'
import { useStore } from '../store'
import { WorkflowLauncher } from '../components/workflow/WorkflowLauncher'
import {
  isLongTextInput,
  isProjectInput,
  loadRecentProjects,
  loadSavedProjects,
  rememberRecentProject,
  removeProject,
  saveProject,
} from '../components/workflow/projects'
import { MarkdownDocument, parseMarkdown } from '../components/workflow/MarkdownDocument'
import { PromptResponder, RunNowPanel, activitySignature, latestActivityLine, runAttentionStatus } from '../components/workflow/RunNowPanel'
import {
  DevelopmentReport,
  developmentReportMarkdown,
  isDevelopmentReport,
  nextSteps,
  remainingBlockers,
} from '../components/workflow/DevelopmentReport'
import { RunResultPanel } from '../components/workflow/RunResultPanel'

let notice: ReturnType<typeof vi.fn>
let start: ReturnType<typeof vi.fn>
beforeEach(() => {
  notice = vi.fn()
  start = vi.fn().mockResolvedValue(undefined)
  useStore.setState({ showWorkflowNotice: notice as any, startWorkflowRun: start as any })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.clear()
})

// ── Projects ────────────────────────────────────────────────────────────────

describe('projects', () => {
  it('saves, names, sorts and removes projects, and keeps recent ones newest first', () => {
    saveProject('/work/zeta')
    saveProject('/work/alpha/', 'Alpha app')
    expect(loadSavedProjects()).toEqual([
      { path: '/work/alpha/', name: 'Alpha app' },
      { path: '/work/zeta', name: 'zeta' },
    ])
    removeProject('/work/zeta')
    expect(loadSavedProjects().map(p => p.path)).toEqual(['/work/alpha/'])
    rememberRecentProject('/a')
    rememberRecentProject('/b')
    rememberRecentProject('/a')
    rememberRecentProject('relative/ignored')
    expect(loadRecentProjects()).toEqual(['/a', '/b'])
  })

  it('ignores tampered storage', () => {
    localStorage.setItem('cao.projects.saved', JSON.stringify([{ path: 'relative', name: 'x' }, 'junk', { path: '/ok', name: '' }]))
    expect(loadSavedProjects()).toEqual([{ path: '/ok', name: 'ok' }])
  })

  it('knows writing inputs and repository inputs by name', () => {
    expect(isLongTextInput('requirement', '')).toBe(true)
    expect(isLongTextInput('title', 'one\ntwo')).toBe(true)
    expect(isLongTextInput('title', 'one')).toBe(false)
    expect(isProjectInput('target_repo')).toBe(true)
    expect(isProjectInput('report_path')).toBe(false)
  })
})

// ── Launcher ────────────────────────────────────────────────────────────────

const DEF: WorkflowDefRow = {
  name: 'bridge_development',
  source_path: '/home/me/.cao/workflows/bridge_development.py',
  mode: 'script',
  step_count: null,
  description: '',
  indexed_at: '2026-12-13T00:00:00Z',
  format_version: null,
}

const RUNS: RunSummaryRow[] = [
  { run_id: 'run-old', workflow_name: 'bridge_development', state: 'failed', tier: 'script', started_at: '2026-12-13T01:00:00Z', finished_at: null, current_step_id: null },
]

const REQUIREMENT = 'Add export.\n\n## Details\n- keep `csv`\n    indented\n'

function mountLauncher() {
  vi.spyOn(api, 'listWorkflows').mockResolvedValue([DEF] as any)
  vi.spyOn(api, 'getWorkflowSpec').mockResolvedValue({
    inputs: {
      requirement: { type: 'string', required: true },
      target_repo: { type: 'path', required: true },
      report_path: { type: 'string', required: false },
    },
  } as any)
  render(<WorkflowLauncher embedded name="bridge_development" def={DEF} recentRuns={RUNS} />)
}

describe('WorkflowLauncher for a development workflow', () => {
  it('gives the requirement a large text area that keeps line breaks and sends it verbatim', async () => {
    mountLauncher()
    const area = await screen.findByLabelText('Input 1 value')
    expect(area.tagName).toBe('TEXTAREA')
    fireEvent.change(area, { target: { value: REQUIREMENT } })
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/work/app' } })
    fireEvent.click(screen.getByRole('button', { name: /Run workflow/ }))
    await waitFor(() => expect(start).toHaveBeenCalled())
    const [, inputs, , dir] = start.mock.calls[0]
    expect(inputs.requirement).toBe(REQUIREMENT)
    expect(dir).toBe('/work/app')
  })

  it('fills the working directory and target_repo from a project, and remembers it', async () => {
    saveProject('/work/callguard', 'CallGuard')
    mountLauncher()
    await screen.findByLabelText('Input 1 value')
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '/work/callguard' } })
    expect((screen.getByLabelText('Working directory') as HTMLInputElement).value).toBe('/work/callguard')
    expect((screen.getByLabelText('Input 2 value') as HTMLInputElement).value).toBe('/work/callguard')
    // Typing another directory moves target_repo with it, since it still names the old one.
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/work/other' } })
    expect((screen.getByLabelText('Input 2 value') as HTMLInputElement).value).toBe('/work/other')
    fireEvent.change(screen.getByLabelText('Input 1 value'), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: /Run workflow/ }))
    await waitFor(() => expect(start).toHaveBeenCalled())
    expect(loadRecentProjects()).toEqual(['/work/other'])
  })

  it('saves and removes the current directory as a project', async () => {
    mountLauncher()
    await screen.findByLabelText('Input 1 value')
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/work/app' } })
    fireEvent.click(screen.getByRole('button', { name: /Save project/ }))
    expect(loadSavedProjects()).toEqual([{ path: '/work/app', name: 'app' }])
    fireEvent.click(screen.getByRole('button', { name: 'Remove saved project app' }))
    expect(loadSavedProjects()).toEqual([])
  })

  it('copies a previous run\'s exact inputs and working directory', async () => {
    vi.spyOn(api, 'getRunLaunch').mockResolvedValue({
      run_id: 'run-old', workflow_name: 'bridge_development', tier: 'script',
      inputs: { requirement: REQUIREMENT, target_repo: '/work/app', report_path: '/tmp/r.md' },
      working_directory: '/work/app',
    })
    mountLauncher()
    await screen.findByLabelText('Input 1 value')
    fireEvent.change(screen.getByLabelText('Start from a previous run'), { target: { value: 'run-old' } })
    await waitFor(() => expect((screen.getByLabelText('Input 1 value') as HTMLTextAreaElement).value).toBe(REQUIREMENT))
    expect((screen.getByLabelText('Working directory') as HTMLInputElement).value).toBe('/work/app')
    expect((screen.getByLabelText('Input 3 value') as HTMLInputElement).value).toBe('/tmp/r.md')
  })

  it('keeps optional inputs and the run id under Advanced settings', async () => {
    mountLauncher()
    await screen.findByLabelText('Input 1 value')
    const advanced = screen.getByTestId('advanced-settings')
    expect(within(advanced).getByLabelText('Input 3 name')).toHaveValue('report_path')
    expect(within(advanced).getByLabelText('Run id')).toBeInTheDocument()
    expect(advanced).not.toHaveAttribute('open')
  })
})

// ── The gate's plan, formatted ──────────────────────────────────────────────

describe('MarkdownDocument', () => {
  const PLAN = '# Approve implementation plan\n\nPlan digest (sha256): abc\n\n## Files\n- modify: a.py (fix)\n- create: `b.py`\n\n## Steps\n1. One\n2. **Two**\n\n## Exact plan (canonical JSON)\n```json\n' +
    Array.from({ length: 20 }, (_, i) => `  "k${i}": ${i},`).join('\n') + '\n```\n'

  it('parses headings, lists, numbered steps and fenced code', () => {
    const kinds = parseMarkdown(PLAN).map(b => b.kind)
    expect(kinds).toEqual(['heading', 'paragraph', 'heading', 'list', 'heading', 'list', 'heading', 'code'])
  })

  it('renders a readable document, folds the long canonical JSON and never injects markup', () => {
    const { container } = render(<MarkdownDocument text={`${PLAN}\n<img src=x onerror=alert(1)><script>alert(1)</script>`} />)
    expect(screen.getByRole('heading', { name: 'Files' })).toBeInTheDocument()
    expect(screen.getAllByRole('listitem').map(li => li.textContent)).toContain('Two')
    expect(screen.getByText(/Show json block \(20 lines\)/)).toBeInTheDocument()
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('<script>alert(1)</script>')
  })
})

// ── Live status and inline prompt answers ───────────────────────────────────

const CLAUDE_PROMPT = 'Bash command\n  rm -rf build\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don\'t ask again for rm commands\n  3. No\n\nEsc to cancel · Tab to amend'

describe('activity', () => {
  it('ignores spinner and timer repaints but sees new agent output', () => {
    const a = activitySignature('⏺ Reading files\n✻ Thinking… (12s · ↓ 300 tokens · esc to interrupt)')
    const b = activitySignature('⏺ Reading files\n✶ Thinking… (13s · ↓ 420 tokens · esc to interrupt)')
    const c = activitySignature('⏺ Reading files\n⏺ Edited app.py\n✶ Thinking… (14s · esc to interrupt)')
    expect(a).toBe(b)
    expect(c).not.toBe(b)
    expect(latestActivityLine('⏺ Edited app.py\n✶ Thinking… (14s · esc to interrupt)\n\n❯ ')).toBe('⏺ Edited app.py')
  })

  it('names the run\'s status by what it waits on', () => {
    expect(runAttentionStatus('running', true, 0)).toBe('approval')
    expect(runAttentionStatus('running', false, 1)).toBe('permission')
    expect(runAttentionStatus('running', false, 0)).toBe('running')
    expect(runAttentionStatus('failed', false, 0)).toBe('failed')
    expect(runAttentionStatus('completed', false, 0)).toBeNull()
  })
})

describe('RunNowPanel', () => {
  it('shows Waiting for permission, marks the step and offers the agent\'s own answers', async () => {
    vi.spyOn(api, 'getWorkflowStepScreen').mockResolvedValue({
      terminal_id: 't1', text: CLAUDE_PROMPT, truncated: false, redacted: false, captured_at: '2026-12-13T00:00:00Z',
      status: 'waiting_user_answer', status_generation: 5, provider: 'claude_code', agent_profile: 'bridge_developer',
    })
    vi.spyOn(api, 'getPromptOptions').mockResolvedValue({
      answers: [], prompt_digest: 'd1', server_run_id: 's1',
      choices: [
        { answer: '1', label: 'Yes', persistent: false },
        { answer: '2', label: "Yes, and don't ask again for rm commands", persistent: true },
        { answer: '3', label: 'No', persistent: false },
      ],
    })
    const attention = vi.fn()
    render(
      <RunNowPanel runId="run-1" runEnded={false} runState="running" gatePending={false}
        steps={[{ id: 'development-0', terminalId: 't1', agent: null, provider: null, since: Date.now() - 5000 }]}
        onAttention={attention} />,
    )
    await waitFor(() => expect(screen.getByTestId('run-now-status')).toHaveAttribute('data-status', 'permission'))
    expect(attention).toHaveBeenLastCalledWith({ 'development-0': 'Waiting for permission' })
    const responder = await screen.findByTestId('prompt-responder')
    expect(within(responder).getByLabelText('The prompt on screen')).toHaveTextContent('Do you want to proceed?')
    expect(await within(responder).findByRole('button', { name: /Yes, and don't ask again/ })).toHaveTextContent('persistent')
  })

  it('shows Waiting for your approval while a gate is pending', () => {
    render(<RunNowPanel runId="run-1" runEnded={false} runState="running" gatePending steps={[]} />)
    expect(screen.getByTestId('run-now-status')).toHaveTextContent('Waiting for your approval')
  })

  it('shows nothing once the run has ended', () => {
    const { container } = render(<RunNowPanel runId="run-1" runEnded runState="completed" gatePending={false} steps={[]} />)
    expect(container.innerHTML).toBe('')
  })
})

describe('PromptResponder', () => {
  function mount(choices = [
    { answer: '1', label: 'Yes', persistent: false },
    { answer: '2', label: 'Yes, and always allow access', persistent: true },
    { answer: '3', label: 'No', persistent: false },
  ]) {
    vi.spyOn(api, 'getPromptOptions').mockResolvedValue({ answers: [], choices, prompt_digest: 'd1', server_run_id: 's1' })
    const answer = vi.spyOn(api, 'answerPrompt').mockResolvedValue({ success: true })
    const onAnswered = vi.fn()
    render(<PromptResponder terminalId="t1" stepId="development-0" provider="claude_code" agent="bridge_developer"
      statusGeneration={5} screen={CLAUDE_PROMPT} onAnswered={onAnswered} />)
    return { answer, onAnswered }
  }

  it('sends the chosen answer bound to the prompt and its generation, once', async () => {
    const { answer, onAnswered } = mount()
    fireEvent.click(await screen.findByRole('button', { name: /^Yes$/ }))
    await waitFor(() => expect(answer).toHaveBeenCalledWith('t1', { answer: '1', prompt_digest: 'd1', server_run_id: 's1' }, 5))
    expect(onAnswered).toHaveBeenCalled()
    expect(await screen.findByText(/Answer sent for this prompt/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Yes$/ })).toBeNull()
  })

  it('asks once more before a choice that allows more than this request', async () => {
    const { answer } = mount()
    const persistent = await screen.findByRole('button', { name: /always allow access/ })
    fireEvent.click(persistent)
    expect(answer).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /Confirm: Yes, and always allow access/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Confirm: Yes, and always allow access/ }))
    await waitFor(() => expect(answer).toHaveBeenCalledWith('t1', expect.objectContaining({ answer: '2' }), 5))
  })

  it('reads the prompt again when the server says it changed, and keeps the choices', async () => {
    const { answer } = mount()
    answer.mockRejectedValueOnce(Object.assign(new Error('The visible prompt has changed'), { status: 409, detail: 'The visible prompt has changed' }))
    fireEvent.click(await screen.findByRole('button', { name: /^No$/ }))
    expect(await screen.findByText(/The prompt on screen was read again/)).toBeInTheDocument()
    await waitFor(() => expect(api.getPromptOptions).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('button', { name: /^No$/ })).toBeInTheDocument()
  })

  it('falls back to keys and the interactive terminal when no answer can be mapped', async () => {
    mount([])
    expect(await screen.findByText(/cannot map this prompt's answers safely/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Press Enter' })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Open interactive terminal/ })).toBeInTheDocument()
  })
})

// ── The final report ────────────────────────────────────────────────────────

function report(overrides: Record<string, unknown> = {}) {
  return {
    workflow: 'bridge_development/3',
    status: 'APPROVED',
    stage: null,
    problem: null,
    requirement: REQUIREMENT,
    target_repo: '/work/app',
    plan_digest: 'abc',
    plan: { summary: 'Add export', files: [{ path: 'a.py', action: 'modify', purpose: 'export' }], blockers: [] },
    approval: { state: 'approved' },
    correction_cycles_used: 1,
    max_correction_cycles: 3,
    final_verdict: 'APPROVED',
    cycles: [
      {
        cycle: 0,
        developer: { status: 'IMPLEMENTED', summary: 'First try', modified_files: ['a.py'], test_commands: ['pytest'], tests_passed: false, test_summary: '1 failed', known_issues: [], blockers: [] },
        independent_tests: { status: 'FAILED', tests: { total: 4, failures: 1, errors: 0, skipped: 0 }, snapshot_id: 'snap0', commands: [{ command: 'pytest', exit_code: 1, timed_out: false }], blockers: [], evidence_dir: '/ev/tests-0', log_excerpt: 'AssertionError' },
        review: { verdict: 'CHANGES_REQUIRED', summary: 'Fix the failing test', findings: [{ id: 'F1', severity: 'major', file: 'a.py', description: 'off by one', required_change: 'use <=' }], independent_tests_reviewed: true, reviewer_ran_tests: false, test_evidence: 'runner FAILED', evidence: [], blockers: [] },
      },
      {
        cycle: 1,
        developer: { status: 'IMPLEMENTED', summary: 'Fixed the off-by-one', modified_files: ['a.py'], test_commands: ['pytest'], tests_passed: true, test_summary: '4 passed', known_issues: [], blockers: [] },
        independent_tests: { status: 'PASSED', tests: { total: 4, failures: 0, errors: 0, skipped: 0 }, snapshot_id: 'snap1', commands: [{ command: 'pytest', exit_code: 0, timed_out: false }], blockers: [], evidence_dir: '/ev/tests-1' },
        review: { verdict: 'APPROVED', summary: 'Looks right', findings: [], independent_tests_reviewed: true, reviewer_ran_tests: true, test_evidence: 'runner PASSED', evidence: [], blockers: [] },
      },
    ],
    repository: { is_git: true, head_before: 'h1', head_after: 'h1', changed_paths_before: [], changed_paths_after: ['a.py', 'tests/test_a.py'] },
    agent_steps: [],
    independent_test_runs: ['tests-0', 'tests-1'],
    warnings: [],
    ...overrides,
  }
}

describe('DevelopmentReport', () => {
  it('recognizes the development report shape only', () => {
    expect(isDevelopmentReport(report())).toBe(true)
    expect(isDevelopmentReport({ status: 'APPROVED' })).toBe(false)
    expect(isDevelopmentReport('text')).toBe(false)
  })

  it('shows status, summary, changed files, each cycle\'s tests and findings, and next steps', () => {
    render(<DevelopmentReport report={report()} partial={false} />)
    expect(screen.getByTestId('report-status')).toHaveTextContent('APPROVED')
    expect(screen.getByTestId('report-status')).toHaveTextContent('Correction cycles: 1 of 3')
    expect(screen.getByTestId('report-summary')).toHaveTextContent('Fixed the off-by-one')
    expect(screen.getByTestId('report-changed-files')).toHaveTextContent('tests/test_a.py')
    const first = screen.getByTestId('report-cycle-0')
    expect(within(first).getByTestId('report-independent-tests')).toHaveTextContent('FAILED')
    expect(within(first).getByTestId('report-developer-tests')).toHaveTextContent('not passed')
    expect(within(first).getByTestId('report-review')).toHaveTextContent('off by one')
    expect(within(screen.getByTestId('report-cycle-1')).getByTestId('report-independent-tests')).toHaveTextContent('4 tests, 0 failures')
    expect(screen.getByTestId('report-next-steps')).toHaveTextContent('Nothing was committed')
  })

  it('never hides a failure: problem, warnings, partial, blockers and a moved HEAD', () => {
    render(<DevelopmentReport partial report={report({
      status: 'BLOCKED', stage: 'independent_tests', final_verdict: null,
      problem: { step_id: 'tests-1', message: 'independent tests blocked', details: ['gradle-8 is not available offline'] },
      warnings: ['reviewer could not run tests'],
      repository: { is_git: true, head_before: 'h1', head_after: 'h2', changed_paths_before: [], changed_paths_after: [] },
    })} />)
    expect(screen.getByTestId('report-status')).toHaveTextContent('partial: the run did not complete')
    expect(screen.getByTestId('report-problem')).toHaveTextContent('gradle-8 is not available offline')
    expect(screen.getByTestId('report-warnings')).toHaveTextContent('reviewer could not run tests')
    expect(screen.getByTestId('report-blockers')).toHaveTextContent('Problem: independent tests blocked')
    expect(screen.getByTestId('report-changed-files')).toHaveTextContent('HEAD MOVED')
    expect(nextSteps({ status: 'BLOCKED' })[0]).toMatch(/Resolve the blockers/)
  })

  it('copies a Markdown report with every section', () => {
    const md = developmentReportMarkdown(report(), false)
    for (const part of ['# Development report: APPROVED', '## Cycle 0', '### Independent tests: FAILED', '[major] F1', '## Remaining blockers', '## Recommended next steps']) {
      expect(md).toContain(part)
    }
    expect(remainingBlockers(report())).toEqual([])
  })

  it('is what the run result shows, with the original JSON kept', async () => {
    vi.spyOn(api, 'getWorkflowRunResult').mockResolvedValue({
      run_id: 'run-1', workflow_name: 'bridge_development', state: 'completed', kind: null,
      finished_at: '2026-12-13T02:00:00Z', steps: [], warnings: [], output: report(), output_partial: false,
    } as any)
    render(<RunResultPanel runId="run-1" terminal state="completed" />)
    expect(await screen.findByTestId('development-report')).toBeInTheDocument()
    expect(screen.getByLabelText('Run report')).toHaveTextContent('"final_verdict": "APPROVED"')
    expect(screen.getByRole('button', { name: 'Copy report' })).toBeInTheDocument()
  })

  it('shows any other report as readable key / value rows', async () => {
    vi.spyOn(api, 'getWorkflowRunResult').mockResolvedValue({
      run_id: 'run-1', workflow_name: 'other', state: 'completed', kind: null, finished_at: null,
      steps: [], warnings: [], output: { checked: 3, ok: true, notes: ['a', 'b'] }, output_partial: false,
    } as any)
    render(<RunResultPanel runId="run-1" terminal state="completed" />)
    const structured = await screen.findByTestId('structured-report')
    expect(structured).toHaveTextContent('checked3')
    expect(structured).toHaveTextContent('okyes')
  })
})

void act
