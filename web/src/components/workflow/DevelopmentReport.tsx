// DevelopmentReport: a script run's final report, readable.
//
// A development workflow's report (the shape Agent Bridge's bridge_development
// emits: status, plan, cycles of developer / independent tests / review,
// repository, warnings) gets a structured view: the overall status, the
// implementation summary, changed files, the developer's and the independent
// test results, the reviewer's verdict and findings per correction cycle, the
// blockers left and the recommended next steps. Any other report is shown as a
// readable key / value tree (StructuredValue).
//
// Nothing is hidden or softened: a failed status, a problem, every warning,
// unverified or failing tests and a partial report are each called out, and the
// original JSON stays one click away. "Copy report" copies a Markdown version.

import { useState, type ReactNode } from 'react'
import { AlertTriangle, CheckCircle2, ClipboardCopy, CopyCheck, FlaskConical, GitBranch, ListChecks, MessageSquareWarning, Route, XCircle } from 'lucide-react'
import { copyText } from './runPageParts'

type Obj = Record<string, any>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter(x => typeof x === 'string') : [])

/** True for a report in the development workflow's shape. */
export function isDevelopmentReport(output: unknown): output is Obj {
  return isObj(output) && typeof output.status === 'string' && Array.isArray(output.cycles) && ('plan' in output || 'requirement' in output)
}

const GOOD = new Set(['APPROVED', 'PASSED', 'IMPLEMENTED', 'READY', 'COMPLETED'])

function tone(status: string | null | undefined): 'good' | 'bad' | 'warn' | 'none' {
  if (!status) return 'none'
  if (GOOD.has(status)) return 'good'
  if (['CHANGES_REQUIRED', 'INCONCLUSIVE', 'TIMED_OUT', 'RETRY_LIMIT_REACHED'].includes(status)) return 'warn'
  return 'bad'
}

const TONE_CLASS = {
  good: 'bg-emerald-900/40 text-emerald-200 ring-emerald-600/50',
  warn: 'bg-amber-900/40 text-amber-200 ring-amber-600/50',
  bad: 'bg-red-900/40 text-red-200 ring-red-600/50',
  none: 'bg-gray-800 text-gray-300 ring-gray-600/50',
}

function Badge({ status, children }: { status: string | null | undefined; children?: ReactNode }) {
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ${TONE_CLASS[tone(status)]}`}>
      {children ?? status ?? 'unknown'}
    </span>
  )
}

/** What to do next, by final status. */
export function nextSteps(report: Obj): string[] {
  const repo = report.target_repo ? ` in ${report.target_repo}` : ''
  switch (report.status) {
    case 'APPROVED':
      return [
        `Review the changes${repo} yourself (git status, git diff). Nothing was committed, pushed or merged.`,
        'Re-run the project\'s tests if you want your own confirmation, then commit when satisfied.',
      ]
    case 'PLAN_REJECTED':
      return ['Nothing was implemented. Refine the requirement, then start a new run from this one (Start from a previous run).']
    case 'RETRY_LIMIT_REACHED':
    case 'CHANGES_REQUIRED':
      return [
        'The reviewer still required changes after the last correction cycle. Read the open findings below.',
        `The developer's partial changes are left${repo}. Fix them by hand, or refine the requirement and start a new run.`,
      ]
    case 'BLOCKED':
      return ['Resolve the blockers listed below (for example a missing offline dependency), then resume this run or start a new one.']
    case 'TESTS_UNVERIFIED':
      return ['The repository changed after the independent tests ran, so the result could not be approved. Start a new run on a quiet working tree.']
    case 'POLICY_VIOLATION':
      return [`An agent moved git HEAD${repo}. Inspect the repository history (git log, git reflog) before anything else.`]
    case 'INVALID_OUTPUT':
    case 'STEP_FAILED':
      return ['An agent step failed or returned output the workflow could not accept (see Problem). Resume the run, or start a new run from this one.']
    case 'APPROVAL_UNAVAILABLE':
    case 'APPROVAL_UNVERIFIED':
      return ['The human approval gate could not be used or verified, so nothing was implemented. Check the CAO server, then run again.']
    case 'INVALID_INPUT':
      return ['Fix the inputs named in the problem (for example the working directory must equal target_repo), then run again.']
    default:
      return ['Read the problem and warnings below before acting on this result.']
  }
}

/** Every blocker the report mentions, de-duplicated, with where it came from. */
export function remainingBlockers(report: Obj): string[] {
  const out: string[] = []
  const add = (source: string, items: unknown) => {
    for (const item of strings(items)) {
      const line = `${source}: ${item}`
      if (!out.includes(line)) out.push(line)
    }
  }
  if (isObj(report.plan)) add('Plan', report.plan.blockers)
  const last = Array.isArray(report.cycles) && report.cycles.length ? report.cycles[report.cycles.length - 1] : null
  if (isObj(last)) {
    if (isObj(last.developer)) add('Developer', last.developer.blockers)
    if (isObj(last.independent_tests)) add('Independent tests', last.independent_tests.blockers)
    if (isObj(last.review)) add('Reviewer', last.review.blockers)
  }
  if (report.status !== 'APPROVED' && isObj(report.problem) && typeof report.problem.message === 'string') {
    add('Problem', [report.problem.message])
  }
  return out
}

function testsLine(tests: Obj | null | undefined): string {
  if (!isObj(tests)) return 'no counts'
  const t = tests
  if (typeof t.total !== 'number') return 'no counts'
  return `${t.total} tests, ${t.failures ?? 0} failures, ${t.errors ?? 0} errors, ${t.skipped ?? 0} skipped`
}

/** The report as Markdown, for "Copy report". */
export function developmentReportMarkdown(report: Obj, partial: boolean): string {
  const lines: string[] = []
  const bullet = (items: string[]) => (items.length ? items.map(i => `- ${i}`) : ['- (none)'])
  lines.push(`# Development report: ${report.status}${partial ? ' (partial: the run did not complete)' : ''}`, '')
  if (report.stage) lines.push(`Stage: ${report.stage}`)
  if (report.final_verdict) lines.push(`Final review verdict: ${report.final_verdict}`)
  lines.push(`Correction cycles: ${report.correction_cycles_used ?? 0} of ${report.max_correction_cycles ?? '?'}`)
  if (report.target_repo) lines.push(`Repository: ${report.target_repo}`)
  lines.push('')
  if (isObj(report.problem)) {
    lines.push('## Problem', String(report.problem.message ?? ''), ...bullet(strings(report.problem.details)), '')
  }
  if (strings(report.warnings).length) lines.push('## Warnings', ...bullet(strings(report.warnings)), '')
  if (typeof report.requirement === 'string') lines.push('## Requirement', report.requirement, '')
  if (isObj(report.plan) && report.plan.summary) lines.push('## Plan summary', String(report.plan.summary), '')
  const cycles: Obj[] = Array.isArray(report.cycles) ? report.cycles.filter(isObj) : []
  cycles.forEach((cycle, i) => {
    lines.push(`## Cycle ${cycle.cycle ?? i}`)
    if (isObj(cycle.developer)) {
      const d = cycle.developer
      lines.push(`### Developer: ${d.status}`, String(d.summary ?? ''), '', 'Modified files:', ...bullet(strings(d.modified_files)))
      lines.push(`Developer tests: ${d.tests_passed ? 'passed' : 'NOT passed'}. ${d.test_summary ?? ''}`, '')
    }
    if (isObj(cycle.independent_tests)) {
      const t = cycle.independent_tests
      lines.push(`### Independent tests: ${t.status}`, `${testsLine(t.tests)}; snapshot ${t.snapshot_id ?? 'unknown'}`)
      if (t.evidence_dir) lines.push(`Evidence: ${t.evidence_dir}`)
      lines.push(...bullet(strings(t.blockers)), '')
    }
    if (isObj(cycle.review)) {
      const r = cycle.review
      lines.push(`### Review: ${r.verdict}`, String(r.summary ?? ''))
      lines.push(`Independent evidence inspected: ${r.independent_tests_reviewed ? 'yes' : 'NO'}; reviewer ran tests: ${r.reviewer_ran_tests ? 'yes' : 'no'}`)
      for (const f of (Array.isArray(r.findings) ? r.findings : []).filter(isObj)) {
        lines.push(`- [${f.severity}] ${f.id} ${f.file ? `(${f.file})` : ''}: ${f.description} → ${f.required_change}`)
      }
      lines.push('')
    }
  })
  if (isObj(report.repository)) {
    lines.push('## Repository', `HEAD before: ${report.repository.head_before ?? 'unknown'}`, `HEAD after: ${report.repository.head_after ?? 'unknown'}`)
    lines.push('Changed paths:', ...bullet(strings(report.repository.changed_paths_after)), '')
  }
  lines.push('## Remaining blockers', ...bullet(remainingBlockers(report)), '')
  lines.push('## Recommended next steps', ...bullet(nextSteps(report)), '')
  return lines.join('\n')
}

function Section({ icon, title, children, testId }: { icon: ReactNode; title: string; children: ReactNode; testId?: string }) {
  return (
    <section className="space-y-1.5" data-testid={testId}>
      <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-gray-400">{icon}{title}</h4>
      {children}
    </section>
  )
}

function List({ items, empty = 'None.' }: { items: string[]; empty?: string }) {
  if (!items.length) return <p className="text-xs text-gray-500">{empty}</p>
  return (
    <ul className="list-disc space-y-0.5 pl-5 text-xs text-gray-200">
      {items.map((item, i) => <li key={i} className="whitespace-pre-wrap break-words">{item}</li>)}
    </ul>
  )
}

export function CopyReportButton({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  return (
    <button
      type="button"
      onClick={async () => {
        setState((await copyText(text)) ? 'copied' : 'failed')
        setTimeout(() => setState('idle'), 2000)
      }}
      className="inline-flex items-center gap-1 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-200 hover:bg-gray-800"
    >
      {state === 'copied' ? <CopyCheck size={13} aria-hidden="true" /> : <ClipboardCopy size={13} aria-hidden="true" />}
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy report'}
    </button>
  )
}

export function DevelopmentReport({ report, partial }: { report: Obj; partial: boolean }) {
  const cycles: Obj[] = report.cycles.filter(isObj)
  const last = cycles.length ? cycles[cycles.length - 1] : null
  const dev = isObj(last?.developer) ? last!.developer : null
  const repo = isObj(report.repository) ? report.repository : null
  const changed = strings(repo?.changed_paths_after)
  const before = new Set(strings(repo?.changed_paths_before))
  const headMoved = repo && repo.head_before && repo.head_after && repo.head_before !== repo.head_after
  const warnings = strings(report.warnings)
  const blockers = remainingBlockers(report)
  const plan = isObj(report.plan) ? report.plan : null

  return (
    <div className="space-y-4 text-sm" data-testid="development-report">
      <div className={`space-y-1 rounded-lg px-3 py-2 ring-1 ${TONE_CLASS[tone(report.status)]}`} data-testid="report-status">
        <p className="flex flex-wrap items-center gap-2 text-base font-semibold">
          {tone(report.status) === 'good' ? <CheckCircle2 size={18} aria-hidden="true" /> : <XCircle size={18} aria-hidden="true" />}
          {report.status}
          {partial && <span className="rounded bg-amber-900/60 px-1.5 py-0.5 text-xs text-amber-200">partial: the run did not complete</span>}
        </p>
        <p className="text-xs opacity-90">
          {report.stage ? `Stopped at: ${report.stage} · ` : ''}
          Final review verdict: {report.final_verdict ?? 'none'} · Correction cycles: {report.correction_cycles_used ?? 0} of {report.max_correction_cycles ?? '?'}
          {report.target_repo ? ` · ${report.target_repo}` : ''}
        </p>
      </div>

      {isObj(report.problem) && (
        <div role="alert" className="space-y-1 rounded-lg border border-red-800/70 bg-red-950/30 px-3 py-2 text-xs text-red-200" data-testid="report-problem">
          <p className="font-semibold">Problem{report.problem.step_id ? ` (step ${report.problem.step_id})` : ''}: {report.problem.message}</p>
          <List items={strings(report.problem.details)} empty="" />
        </div>
      )}

      {warnings.length > 0 && (
        <div className="space-y-1 rounded-lg border border-amber-800/70 bg-amber-950/30 px-3 py-2 text-xs text-amber-200" data-testid="report-warnings">
          <p className="flex items-center gap-1.5 font-semibold"><AlertTriangle size={13} aria-hidden="true" /> Warnings ({warnings.length})</p>
          <List items={warnings} />
        </div>
      )}

      <Section icon={<ListChecks size={13} aria-hidden="true" />} title="Implementation summary" testId="report-summary">
        {dev ? (
          <p className="whitespace-pre-wrap text-gray-200">{dev.summary}</p>
        ) : (
          <p className="text-xs text-gray-500">No implementation ran{plan ? '; the plan is below.' : '.'}</p>
        )}
        {plan?.summary && (
          <details className="text-xs text-gray-400">
            <summary className="cursor-pointer select-none hover:text-gray-200">Approved plan: {String(plan.summary).slice(0, 120)}{String(plan.summary).length > 120 ? '…' : ''}</summary>
            <div className="mt-1 space-y-1">
              <p className="whitespace-pre-wrap text-gray-300">{plan.summary}</p>
              <List items={(Array.isArray(plan.files) ? plan.files : []).filter(isObj).map((f: Obj) => `${f.action}: ${f.path} (${f.purpose})`)} />
            </div>
          </details>
        )}
      </Section>

      <Section icon={<GitBranch size={13} aria-hidden="true" />} title="Changed files" testId="report-changed-files">
        {changed.length ? (
          <ul className="space-y-0.5 font-mono text-xs text-gray-200">
            {changed.map(path => (
              <li key={path}>
                {path}
                {before.has(path) && <span className="ml-2 font-sans text-gray-500">(already changed before the run)</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-gray-500">No changed files recorded.</p>
        )}
        {repo && (
          <p className={`text-xs ${headMoved ? 'text-red-300' : 'text-gray-500'}`}>
            HEAD {headMoved ? 'MOVED' : 'unchanged'}: {repo.head_before ?? 'unknown'}{headMoved ? ` → ${repo.head_after}` : ''}
          </p>
        )}
      </Section>

      <Section icon={<Route size={13} aria-hidden="true" />} title={`Correction cycles (${cycles.length})`} testId="report-cycles">
        {cycles.length === 0 && <p className="text-xs text-gray-500">No developer round ran.</p>}
        <ol className="space-y-3">
          {cycles.map((cycle, i) => <CycleView key={i} cycle={cycle} index={i} />)}
        </ol>
      </Section>

      <Section icon={<MessageSquareWarning size={13} aria-hidden="true" />} title="Remaining blockers" testId="report-blockers">
        <List items={blockers} empty="None reported." />
      </Section>

      <Section icon={<CheckCircle2 size={13} aria-hidden="true" />} title="Recommended next steps" testId="report-next-steps">
        <List items={nextSteps(report)} />
      </Section>
    </div>
  )
}

function CycleView({ cycle, index }: { cycle: Obj; index: number }) {
  const dev = isObj(cycle.developer) ? cycle.developer : null
  const tests = isObj(cycle.independent_tests) ? cycle.independent_tests : null
  const review = isObj(cycle.review) ? cycle.review : null
  const findings: Obj[] = review && Array.isArray(review.findings) ? review.findings.filter(isObj) : []
  return (
    <li className="space-y-2 rounded-lg border border-gray-800 bg-gray-950/40 p-3" data-testid={`report-cycle-${index}`}>
      <p className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
        <span className="font-semibold text-gray-200">Cycle {cycle.cycle ?? index}</span>
        {dev && <>Developer <Badge status={dev.status} /></>}
        {tests && <>Independent tests <Badge status={tests.status} /></>}
        {review && <>Review <Badge status={review.verdict} /></>}
      </p>

      {dev && (
        <div className="space-y-1 text-xs" data-testid="report-developer-tests">
          <p className="text-gray-400">Developer's own tests:{' '}
            <span className={dev.tests_passed ? 'text-emerald-300' : 'font-semibold text-red-300'}>{dev.tests_passed ? 'passed' : 'not passed'}</span>
            {strings(dev.test_commands).length > 0 && <> · <code className="font-mono text-gray-300">{strings(dev.test_commands).join(' ; ')}</code></>}
          </p>
          {dev.test_summary && <p className="whitespace-pre-wrap text-gray-300">{dev.test_summary}</p>}
          {strings(dev.known_issues).length > 0 && <><p className="text-amber-300">Known issues</p><List items={strings(dev.known_issues)} /></>}
        </div>
      )}

      {tests && (
        <div className={`space-y-1 rounded-md border px-2 py-1.5 text-xs ${tone(tests.status) === 'good' ? 'border-emerald-900/70' : 'border-red-900/70 bg-red-950/20'}`} data-testid="report-independent-tests">
          <p className="flex items-center gap-1.5 text-gray-300">
            <FlaskConical size={12} aria-hidden="true" />
            Independent test run (the workflow's confined runner, not an agent): <Badge status={tests.status} /> {testsLine(tests.tests)}
          </p>
          {Array.isArray(tests.commands) && tests.commands.filter(isObj).map((c: Obj, j: number) => (
            <p key={j} className="font-mono text-gray-400">
              $ {c.command} → {c.timed_out ? `timed out after ${c.timeout_seconds}s` : `exit ${c.exit_code ?? '?'}`}{c.blocker ? ` · ${c.blocker}` : ''}
            </p>
          ))}
          <p className="text-gray-500">
            Snapshot {String(tests.snapshot_id ?? 'unknown').slice(0, 16)}{tests.snapshot_id ? '…' : ''}
            {tests.evidence_dir ? <> · evidence <code className="font-mono text-gray-400">{tests.evidence_dir}</code></> : null}
          </p>
          {strings(tests.blockers).length > 0 && <List items={strings(tests.blockers)} />}
          {typeof tests.log_excerpt === 'string' && tests.log_excerpt && (
            <details>
              <summary className="cursor-pointer select-none text-gray-400 hover:text-gray-200">Log excerpt</summary>
              <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-gray-950 p-2 font-mono text-[11px] text-gray-300">{tests.log_excerpt}</pre>
            </details>
          )}
        </div>
      )}

      {review && (
        <div className="space-y-1 text-xs" data-testid="report-review">
          <p className="whitespace-pre-wrap text-gray-200">{review.summary}</p>
          <p className="text-gray-400">
            Independent evidence inspected by the reviewer:{' '}
            <span className={review.independent_tests_reviewed ? 'text-emerald-300' : 'font-semibold text-red-300'}>{review.independent_tests_reviewed ? 'yes' : 'no'}</span>
            {' · '}Tests run by the reviewer itself: {review.reviewer_ran_tests ? 'yes' : 'no'}
          </p>
          {review.test_evidence && <p className="whitespace-pre-wrap text-gray-400">{review.test_evidence}</p>}
          {findings.length > 0 ? (
            <table className="w-full table-fixed border-collapse text-left">
              <thead className="text-gray-500">
                <tr><th className="w-20 py-0.5">Severity</th><th className="w-40">File</th><th>Finding</th><th>Required change</th></tr>
              </thead>
              <tbody>
                {findings.map((f, j) => (
                  <tr key={j} className="border-t border-gray-800 align-top">
                    <td className="py-1"><Badge status={f.severity === 'minor' ? 'CHANGES_REQUIRED' : 'FAILED'}>{f.severity}</Badge></td>
                    <td className="break-all py-1 font-mono text-gray-300">{f.file || '—'}</td>
                    <td className="whitespace-pre-wrap py-1 pr-2 text-gray-200">{f.id ? `${f.id}: ` : ''}{f.description}</td>
                    <td className="whitespace-pre-wrap py-1 text-gray-300">{f.required_change}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-gray-500">No findings.</p>
          )}
          {strings(review.blockers).length > 0 && <><p className="text-red-300">Reviewer blockers</p><List items={strings(review.blockers)} /></>}
        </div>
      )}
    </li>
  )
}

// ── Any other report ─────────────────────────────────────────────────────────

/** A JSON value as nested key / value rows. Strings keep their line breaks. */
export function StructuredValue({ value, depth = 0 }: { value: unknown; depth?: number }): ReactNode {
  if (value === null || value === undefined) return <span className="text-gray-500">—</span>
  if (typeof value === 'boolean') return <span className={value ? 'text-emerald-300' : 'text-red-300'}>{value ? 'yes' : 'no'}</span>
  if (typeof value === 'number') return <span className="tabular-nums text-gray-100">{value}</span>
  if (typeof value === 'string') return <span className="whitespace-pre-wrap break-words text-gray-100">{value}</span>
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-gray-500">none</span>
    if (depth > 4) return <code className="break-all text-gray-400">{JSON.stringify(value)}</code>
    return (
      <ol className="list-decimal space-y-1 pl-5">
        {value.map((item, i) => <li key={i}><StructuredValue value={item} depth={depth + 1} /></li>)}
      </ol>
    )
  }
  const entries = Object.entries(value as Obj)
  if (depth > 4) return <code className="break-all text-gray-400">{JSON.stringify(value)}</code>
  return (
    <dl className="grid grid-cols-[minmax(6rem,auto)_minmax(0,1fr)] gap-x-3 gap-y-1">
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-gray-500">{k.replace(/_/g, ' ')}</dt>
          <dd><StructuredValue value={v} depth={depth + 1} /></dd>
        </div>
      ))}
    </dl>
  )
}
