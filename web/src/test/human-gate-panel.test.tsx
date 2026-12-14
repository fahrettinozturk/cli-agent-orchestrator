// HumanGatePanel: a Python run's human approval gates on its run page. The
// decision travels with the binding of the gate as shown; rejecting asks once
// more; a stopped run's gate offers Approve & resume.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import { api, type HumanGate } from '../api'
import { useStore } from '../store'
import { HumanGatePanel } from '../components/workflow/HumanGatePanel'

const PLAN = '1. Add the endpoint\n2. Add tests'

function gate(overrides: Partial<HumanGate> = {}): HumanGate {
  return {
    run_id: 'run-1',
    gate_id: 'plan',
    title: 'Implementation plan',
    content: PLAN,
    content_sha256: 'a'.repeat(64),
    working_directory: '/srv/app',
    plan_id: 'plan-v2:abc',
    run_started_at: '2026-12-12T10:00:00Z',
    binding: 'gate-v1:one',
    state: 'pending',
    generation: '1',
    requested_at: '2026-12-12T10:05:00Z',
    decided_at: null,
    decided_by: null,
    reason: null,
    ...overrides,
  }
}

function decided(g: HumanGate, decision: 'approve' | 'reject') {
  const { content: _content, ...rest } = g
  return { ...rest, state: decision === 'approve' ? 'approved' as const : 'rejected' as const, changed: true }
}

let notice: ReturnType<typeof vi.fn<(n: { type: 'success' | 'error' | 'info'; message: string }) => void>>
beforeEach(() => {
  notice = vi.fn<(n: { type: 'success' | 'error' | 'info'; message: string }) => void>()
  useStore.setState({ showWorkflowNotice: notice })
  localStorage.setItem('cao.approval.key', 'human-key')
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('HumanGatePanel', () => {
  it('asks nothing and shows nothing for a YAML run', () => {
    const list = vi.spyOn(api, 'listRunGates')
    const { container } = render(<HumanGatePanel runId="run-1" tier="yaml" runEnded={false} onResume={null} />)
    expect(container.innerHTML).toBe('')
    expect(list).not.toHaveBeenCalled()
  })

  it('shows the plan, the working directory and the plan id of a waiting gate', async () => {
    vi.spyOn(api, 'listRunGates').mockResolvedValue({ run_id: 'run-1', live: true, gates: [gate()] })
    render(<HumanGatePanel runId="run-1" tier="script" runEnded={false} onResume={null} />)
    const panel = await screen.findByRole('alert', { name: 'Approval needed: Implementation plan' })
    expect(within(panel).getByLabelText('Implementation plan to review').textContent).toBe(PLAN)
    expect(within(panel).getByTestId('gate-working-directory').textContent).toBe('/srv/app')
    expect(within(panel).getByText('plan-v2:abc')).toBeTruthy()
    expect(within(panel).getByText(/paused here/)).toBeTruthy()
  })

  it('keeps the decision bar outside the plan\'s own scroll region (layout fills the run page)', async () => {
    vi.spyOn(api, 'listRunGates').mockResolvedValue({ run_id: 'run-1', live: true, gates: [gate({ content: 'line\n'.repeat(400) })] })
    render(<HumanGatePanel runId="run-1" tier="script" runEnded={false} onResume={null} />)
    const scroll = await screen.findByTestId('gate-plan-scroll')
    const bar = screen.getByTestId('gate-decision-bar')
    // The plan scrolls by itself and grows into the space left; the bar never shrinks.
    expect(scroll.className).toMatch(/\boverflow-auto\b/)
    expect(scroll.className).toMatch(/\bflex-1\b/)
    expect(scroll.className).not.toMatch(/max-h-/)
    expect(scroll.contains(bar)).toBe(false)
    expect(bar.className).toMatch(/\bshrink-0\b/)
    expect(within(bar).getByRole('button', { name: /^Approve$/ })).toBeTruthy()
    expect(within(bar).getByLabelText('Note (optional)')).toBeTruthy()
    // While a gate waits, the panel may shrink to the run page's height and scroll as a last resort.
    const panel = screen.getByTestId('human-gates')
    expect(panel.className).toMatch(/\bmin-h-0\b/)
    expect(panel.className).toMatch(/\boverflow-y-auto\b/)
  })

  it('approves with the binding of the gate as shown', async () => {
    const shown = gate()
    vi.spyOn(api, 'listRunGates')
      .mockResolvedValueOnce({ run_id: 'run-1', live: true, gates: [shown] })
      .mockResolvedValue({ run_id: 'run-1', live: true, gates: [{ ...shown, state: 'approved', decided_by: 'alice' }] })
    const decide = vi.spyOn(api, 'decideRunGate').mockResolvedValue(decided(shown, 'approve'))
    render(<HumanGatePanel runId="run-1" tier="script" runEnded={false} onResume={null} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Approve$/ }))
    await waitFor(() => expect(decide).toHaveBeenCalledWith('run-1', 'plan', { decision: 'approve', binding: 'gate-v1:one' }))
    expect(await screen.findByText(/Implementation plan approved by alice/)).toBeTruthy()
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }))
  })

  it('asks again before rejecting, and sends the note', async () => {
    const shown = gate()
    vi.spyOn(api, 'listRunGates').mockResolvedValue({ run_id: 'run-1', live: true, gates: [shown] })
    const decide = vi.spyOn(api, 'decideRunGate').mockResolvedValue(decided(shown, 'reject'))
    render(<HumanGatePanel runId="run-1" tier="script" runEnded={false} onResume={null} />)
    fireEvent.change(await screen.findByPlaceholderText(/Why/), { target: { value: 'out of scope' } })
    fireEvent.click(screen.getByRole('button', { name: /Reject/ }))
    expect(decide).not.toHaveBeenCalled()
    expect(screen.getByText(/implementation does not start/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }))
    await waitFor(() => expect(decide).toHaveBeenCalledWith('run-1', 'plan', {
      decision: 'reject', binding: 'gate-v1:one', reason: 'out of scope',
    }))
  })

  it('Keep reviewing backs out of a rejection', async () => {
    vi.spyOn(api, 'listRunGates').mockResolvedValue({ run_id: 'run-1', live: true, gates: [gate()] })
    const decide = vi.spyOn(api, 'decideRunGate')
    render(<HumanGatePanel runId="run-1" tier="script" runEnded={false} onResume={null} />)
    fireEvent.click(await screen.findByRole('button', { name: /Reject/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Keep reviewing' }))
    expect(screen.getByRole('button', { name: /^Approve$/ })).toBeTruthy()
    expect(decide).not.toHaveBeenCalled()
  })

  it('shows the new version when the plan changed under the decision', async () => {
    vi.spyOn(api, 'listRunGates')
      .mockResolvedValueOnce({ run_id: 'run-1', live: true, gates: [gate()] })
      .mockResolvedValue({ run_id: 'run-1', live: true, gates: [gate({ content: 'PLAN v2', binding: 'gate-v1:two' })] })
    vi.spyOn(api, 'decideRunGate').mockRejectedValue(Object.assign(new Error('409'), { kind: 'gate_changed', detail: 'changed' }))
    render(<HumanGatePanel runId="run-1" tier="script" runEnded={false} onResume={null} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Approve$/ }))
    await waitFor(() => expect(screen.getByLabelText('Implementation plan to review').textContent).toBe('PLAN v2'))
    expect(notice).toHaveBeenCalledWith({ type: 'error', message: 'Implementation plan changed since it was shown. Review the new version.' })
  })

  it('offers Approve & resume for a run that stopped while it waited', async () => {
    const shown = gate()
    vi.spyOn(api, 'listRunGates').mockResolvedValue({ run_id: 'run-1', live: false, gates: [shown] })
    const decide = vi.spyOn(api, 'decideRunGate').mockResolvedValue(decided(shown, 'approve'))
    const onResume = vi.fn().mockResolvedValue(undefined)
    render(<HumanGatePanel runId="run-1" tier="script" runEnded onResume={onResume} />)
    expect(await screen.findByText(/stopped while it waited/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Approve & resume/ }))
    await waitFor(() => expect(onResume).toHaveBeenCalledTimes(1))
    expect(decide.mock.invocationCallOrder[0]).toBeLessThan(onResume.mock.invocationCallOrder[0])
  })

  it('does not resume when the approval was refused', async () => {
    vi.spyOn(api, 'listRunGates').mockResolvedValue({ run_id: 'run-1', live: false, gates: [gate()] })
    vi.spyOn(api, 'decideRunGate').mockRejectedValue(Object.assign(new Error('500'), { detail: 'boom' }))
    const onResume = vi.fn()
    render(<HumanGatePanel runId="run-1" tier="script" runEnded onResume={onResume} />)
    fireEvent.click(await screen.findByRole('button', { name: /Approve & resume/ }))
    await waitFor(() => expect(notice).toHaveBeenCalledWith({ type: 'error', message: 'boom' }))
    expect(onResume).not.toHaveBeenCalled()
  })

  it('lists a rejected gate as one line, saying implementation did not start', async () => {
    vi.spyOn(api, 'listRunGates').mockResolvedValue({
      run_id: 'run-1', live: false,
      gates: [gate({ state: 'rejected', decided_by: 'alice', reason: 'too broad', decided_at: '2026-12-12T10:06:00Z' })],
    })
    render(<HumanGatePanel runId="run-1" tier="script" runEnded onResume={null} />)
    expect(await screen.findByText(/Implementation plan rejected by alice/)).toBeTruthy()
    expect(screen.getByText(/implementation did not start/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull()
  })
})

describe('HumanGatePanel and the approval key', () => {
  it('without the key, offers a key field instead of Approve and Reject', async () => {
    localStorage.clear()
    vi.spyOn(api, 'listRunGates').mockResolvedValue({ run_id: 'run-1', live: true, gates: [gate()] })
    const decide = vi.spyOn(api, 'decideRunGate')
    render(<HumanGatePanel runId="run-1" tier="script" runEnded={false} onResume={null} />)
    const panel = await screen.findByRole('alert', { name: 'Approval needed: Implementation plan' })
    expect(within(panel).queryByRole('button', { name: /Approve/ })).toBeNull()
    expect(within(panel).queryByRole('button', { name: /Reject/ })).toBeNull()
    fireEvent.change(within(panel).getByLabelText(/Approval key/), { target: { value: ' pasted-key ' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Use key' }))
    expect(localStorage.getItem('cao.approval.key')).toBe('pasted-key')
    expect(within(panel).getByRole('button', { name: /^Approve$/ })).toBeTruthy()
    expect(decide).not.toHaveBeenCalled()
  })

  it('sends the key as X-CAO-Approval-Key, and never in the body', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(decided(gate(), 'approve')), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
    await api.decideRunGate('run-1', 'plan', { decision: 'approve', binding: 'gate-v1:one' })
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/workflows/runs/run-1/gates/plan:decide')
    expect(new Headers(init.headers).get('X-CAO-Approval-Key')).toBe('human-key')
    expect(String(init.body)).not.toContain('human-key')
  })

  it('forgets a refused key and asks for it again', async () => {
    vi.spyOn(api, 'listRunGates').mockResolvedValue({ run_id: 'run-1', live: true, gates: [gate()] })
    vi.spyOn(api, 'decideRunGate').mockRejectedValue(Object.assign(new Error('refused'), { status: 403, kind: 'approval_key_invalid' }))
    render(<HumanGatePanel runId="run-1" tier="script" runEnded={false} onResume={null} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Approve$/ }))
    expect(await screen.findByRole('button', { name: 'Use key' })).toBeTruthy()
    expect(localStorage.getItem('cao.approval.key')).toBeNull()
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/approval key was refused/) }))
  })
})
