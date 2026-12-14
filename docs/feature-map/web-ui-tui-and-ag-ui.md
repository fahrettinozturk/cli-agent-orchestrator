# Web UI, TUI, and AG-UI

## What exists

- Below 1024 px, the phone shell offers Agents (Home), Inbox, New agent and More
  in a bottom bar. The desktop Agents tab is Sessions on phones. While the page
  is visible, Inbox polls each session and backs off after failures. Tap a row
  to open that agent. New opens its dialog on `#/new` and closes it when
  the hash changes. The return rule is described under How a user reaches it.
  A failed spawn from New keeps the form open; one from the Sessions Spawn Agent
  button closes it.
  Covering dialogs make the phone bar inert; the inline Add Agent form does not,
  even after its session is deselected.
  On desktop, phone-only Inbox and More hashes display Home instead.
- Ephemeral terminals show a small marker beside the profile in Home, the agent
  panel, Workspace agent tabs and switcher, and the phone agent detail view;
  ordinary terminals have no marker.
- The phone agent screen shows recent plain-text output, not full scrollback.
  Its rolling buffer can reset on input or truncate older bytes; the live terminal
  remains available separately (`src/cli_agent_orchestrator/services/terminal_service.py:6921`,
  `web/src/components/mobile/AgentDetail.tsx:82`).
- In the live terminal, a one-finger vertical swipe sends line-sized wheel events
  through xterm, so tmux mouse mode can scroll its history. Taps still focus the
  keyboard; desktop wheel input and terminal resizing are unchanged.
- The full-screen terminal header and each Workspace pane header have Copy
  terminal output. It copies xterm's scrollback and screen as plain text, with
  soft-wrapped rows joined into one line. It sends nothing to the terminal, and
  says Copied, Nothing to copy or Copy failed. Over plain HTTP, where browsers
  withhold the Clipboard API, it falls back to `execCommand('copy')`. It copies
  only what the browser's xterm holds (10,000 lines of scrollback since the page
  attached), not tmux's own history
  (`web/src/components/terminal/CopyTerminalButton.tsx`).
- A finished run's Result panel shows the script's final report (its last
  `emit_output`) as the Run report, for completed, failed, rejected, timed-out
  and cancelled runs; anything but a completed run is marked partial. It comes
  from `output` / `output_partial` on `GET /workflows/runs/{id}/result`
  (`workflow_run.output_json`, written by `script_runner._finalize`;
  `web/src/components/workflow/RunResultPanel.tsx`). A development report (the
  shape Agent Bridge's `bridge_development` emits: `status`, `plan`, `cycles`)
  is shown readable: overall status, problem, every warning, implementation
  summary, changed files and whether HEAD moved, per correction cycle the
  developer's own tests, the independent test run and the reviewer's verdict
  and findings, the remaining blockers and recommended next steps. Any other
  object is a key / value tree. The original JSON stays under "Original JSON",
  and Copy report copies Markdown (development report) or the JSON
  (`web/src/components/workflow/DevelopmentReport.tsx`).
- The Workflows tab's run form (`WorkflowLauncher` embedded in
  `WorkflowDetail`): writing inputs (`requirement`, `prompt`, `task`,
  `description` and the like, or any value with a line break) get a large
  resizable text area; the value is sent exactly as typed. A Python workflow's
  form has a Project picker (saved and recently used directories, in this
  browser's localStorage, `web/src/components/workflow/projects.ts`); picking
  one fills the working directory and every repository input (`target_repo`,
  `repo`, `project_dir` ...) with the same path, and editing the directory moves
  those inputs along while they still name the old one. Start from a previous
  run copies a run's exact inputs and working directory from
  `GET /workflows/runs/{id}/launch`. Optional declared inputs and the run id sit
  under Advanced settings, open by itself when one has a value.
- While a run is live, the run page shows `RunNowPanel` under the run bar:
  Running, Waiting for your approval (a gate is pending), Waiting for
  permission (a step's terminal is `waiting_user_answer`) or Failed; each
  running step's agent, elapsed time (`steps[].updated_at` for script steps),
  latest agent activity and when the screen was last read. Activity is a change
  in what the agent wrote with spinner, timer and footer rows and digits taken
  out, so a repainting spinner is not activity. A waiting step is marked in the
  step rail, and its prompt is shown with the provider's own answers from
  `/answer-options` `choices` (Claude Code's numbered menu, Codex's approval
  choices); a choice marked `persistent` (allows future requests, or another
  permission mode) needs a second click. Answers go through the guarded
  `/answer` with the status generation and prompt digest; arrow keys, Enter and
  Esc too. Open interactive terminal is the fallback for anything else. The
  page watches steps through `/steps/{id}/screen`, which now carries the
  terminal's `status`, `status_generation`, `provider` and `agent_profile`
  (`web/src/components/workflow/RunNowPanel.tsx`).
- A Python run waiting at `await_approval` shows its gate on the run page, under
  the run bar: the content (such as the architect's plan) rendered as a
  document from its Markdown (headings, lists, long code blocks folded; built
  as React elements, never HTML; `MarkdownDocument.tsx`) with "Exact text" for
  the verbatim content the decision is bound to, the run's working directory,
  the plan id and content sha256, a note field, Approve and Reject (which asks
  again) in a bar under the plan.
  The decision is sent with the gate's binding as shown; a gate whose content
  changed meanwhile answers 409 `gate_changed`, and the page shows the new
  version. Decided gates stay as one line with their content behind a toggle.
  A run that stopped while it waited offers Approve & resume. Deciding sends
  the human approval key as `X-CAO-Approval-Key`; the browser gets it from the
  `#approval=` link `cao-server` prints at startup, from the tab
  `cao-server --open-approval-link` opens in the default browser once it
  answers (loopback hosts only; the key goes to the browser, not the log), or
  from a field the gate shows until it has one (`security/approval_key.py`,
  `web/src/auth.ts`)
  (`web/src/components/workflow/HumanGatePanel.tsx`,
  `src/cli_agent_orchestrator/services/human_gate.py`).
- `status_generation` versions the terminal status, but two different prompts
  can share a generation. The phone sends the digest of the server's recent
  output and output generation, plus the server run ID from `/answer-options`.
  `/answer` requires both for keys and answers; missing or stale bindings,
  server restarts, and repeated answers receive 409
  (`src/cli_agent_orchestrator/api/main.py:6057`,
  `src/cli_agent_orchestrator/api/main.py:6141`).
- Quick replies are one-tap answers for recognized prompts: Hermes once approval
  and Codex's verified approval modal. `/answer` also takes a Claude Code menu
  row's number, sent as that number key (never pasted with Enter), only for a
  live numbered menu at the bottom of the screen; the run page offers those,
  the phone bar does not yet. Hermes numbered prompts and unknown prompts have
  no mapped quick replies; use the available navigation
  keys where appropriate or open the live terminal. Typed answers while waiting
  use guarded `/answer` only for mapped prompts; unmapped answers receive 422.
  Backends without `status_generation` direct phone users to the live terminal.
  Messages when not waiting use guarded `/input`; a 409 refreshes the view.

## How a user reaches it

- Tap the phone bottom bar or open `#/inbox`, `#/more` or `#/new`. Cancel or a
  successful spawn returns by browser Back when New was opened in this page;
  a direct `#/new` link returns to Sessions without adding a history entry.
- Look beside an ephemeral profile in the Home and agent panel lists, in the
  Workspace agent tabs or quick switcher (Alt+K, or Ctrl/Cmd+K outside a terminal),
  and in the phone agent detail view to see its `ephemeral` marker.
- Open an agent from Home on a phone, or navigate to `#/agent/<terminal-id>`.
  Tabs have their own hash routes.
- When the terminal waits for an answer and reports `status_generation`, tap a
  supported quick reply. Sending an answer hides quick replies until
  `status_generation` changes. If the prompt remains open at the answered
  generation, the bar first shows **Answer sent; waiting for the agent.**
  Only if a status read started at least six seconds after the answer still
  reports waiting at that generation does it offer **Open live terminal**;
  it never offers a phone retry or arrow keys. Before committing, navigation
  arrows remain available for numbered Hermes prompts. After an arrow or a
  changed-prompt 409, the bar reloads options and asks the user to check the
  prompt before tapping again (`web/src/components/mobile/MessageBar.tsx:175`).
  If quick replies fail to load, the bar explains the failure and offers a retry;
  it does not treat that failure as a known empty menu.

## How to drive it

```bash
uv run --python 3.12 --all-extras pytest -q -o addopts='' -p no:cacheprovider test/api/test_prompt_answer_route.py test/api/test_scope_coverage.py::test_prompt_answer_requires_write_scope
```

Expect the provider, stale-prompt, double-tap and write-scope cases to pass.
For the Workflows tab run form, gate document, live status, inline answers and
readable report, run
`cd web && npm test -- src/test/workflow-ux-phase1.test.tsx` and
`uv run pytest -q test/api/test_workflow_run_launch_route.py test/api/test_open_approval_link.py test/api/test_workflow_run_view_routes.py`.
Observed on this branch: `60 passed, 2 warnings in 1.24s` (pytest command above with the isolated test temp root;
warnings from existing Pydantic model config deprecations).
With Node installed, run `cd web && npm test -- --run src/test/message-bar.test.tsx src/test/latest-output.test.tsx`.
Run `cd web && npm test -- src/test/xterm-session.test.ts` to check swipe direction,
tap focus, desktop wheel, multi-touch and listener cleanup.
For the phone shell, run `cd web && npm test -- src/test/bottom-bar.test.tsx src/test/inbox-screen.test.tsx src/test/more-screen.test.tsx src/test/app-routes.test.tsx`.
Expect four passing test files covering navigation, Inbox loading and failures, More, and hash routes.
From `web/`, run `npm run test:e2e:install` once, then
`npx playwright test e2e/phone.spec.ts e2e/desktop.spec.ts --project=chromium-390x844 --project=desktop-1280 --project=desktop-1024 --workers=1`.
Expect phone and desktop Chromium checks to pass against the fixture-backed production build.
To exercise the ephemeral marker, run:

```bash
npm --prefix web test -- --run src/test/agent-description-views.test.tsx src/test/agent-detail.test.tsx src/test/workspace-panel.test.tsx
```

Expect the marker on ephemeral terminal rows only.

For human approval gates:

```bash
uv run pytest -q test/services/test_human_gate.py test/api/test_human_gate_routes.py test/cao_workflow/test_await_approval.py
cd web && npm test -- src/test/human-gate-panel.test.tsx src/test/auth.test.ts
```

To see the key enforced against a running server, decide a pending gate with
no key: expect `403` with kind `approval_key_invalid`, and the gate still
pending.

```bash
curl -s -X POST "http://127.0.0.1:9889/workflows/runs/$RUN/gates/plan:decide" \
  -H 'Content-Type: application/json' -d "{\"decision\":\"approve\",\"binding\":\"$BINDING\"}"
```

For the run report:

```bash
uv run pytest -q test/services/test_script_runner.py -k report test/api/test_workflow_runs.py -k run_report
cd web && npm test -- src/test/workflow-run-view.test.tsx
```

Expect the store, the routes (including run-step refusing a step while a gate
waits and after a rejection), the shim and the panel to pass. Use Node 22, as
CI does: under Node 23 vitest workers fail to start (`undici`).

## What usually lies

- Symptom: the gate says "This browser is not authorized to approve yet"
  although the approval link was opened. Cause: the key is stored per address;
  `127.0.0.1:9889` and `localhost:9889` are different. Fix: open the UI at the
  address the link uses (the panel names the address it is shown at).
- Symptom: no answer buttons for a waiting Claude Code prompt. Cause: only a
  numbered menu with its `❯` cursor row, numbered from 1 without gaps, maps;
  anything else fails closed. Fix: Open interactive terminal.

- Symptom: Approve answers "The approval key was refused" after a reinstall or
  on a new machine. Cause: the browser holds a key from another CAO home, or
  `approval.key` was deleted and recreated. Fix: open the link the current
  `cao-server` printed at startup.
- Symptom: a failed run has no Run report. Cause: the script never called
  `emit_output`, or the server stopped while the run was going (an in-flight
  report is not persisted). Fix: call `emit_output` before exiting non-zero and
  after each stage.

- Symptom: a run waits at an approval gate and then fails with a timeout.
  Cause: the wait counts against the script's 8,700 s wall-clock bound. Fix:
  the gate is still open; Approve & resume on the run page continues it, and the
  steps before the gate replay their stored answers.
- Symptom: the gate's Working directory is cao-server's directory, not the
  project. Cause: the run was started with an empty Working directory, and a
  per-step `working_directory` does not change what the gate binds. Fix: set the
  launcher's Working directory to the project root.

- Symptom: old terminal text disappears after input. Cause: the latest rolling
  buffer is not full history. Fix: use the live terminal or on-disk log for
  history (`src/cli_agent_orchestrator/services/terminal_service.py:6921`).
- Symptom: a waiting prompt receives 409. Cause: the status generation, bound
  output, or server run changed, or that version was already answered. A changed
  prompt makes the bar reload options; check the prompt before tapping again.
  For a confirmed still-open answered prompt, use **Open live terminal**—the
  phone cannot retry that generation (`src/cli_agent_orchestrator/api/main.py:6137`,
  `web/src/components/mobile/MessageBar.tsx:119`,
  `web/src/components/mobile/MessageBar.tsx:195`).
