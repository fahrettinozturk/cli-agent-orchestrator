# providers

A provider is the code that drives one coding CLI in a terminal. It turns the CLI's
screen into a CAO status, and every handoff, assign and inbox delivery depends on that
status being right. Most provider bugs look like "the agent is stuck" or "the answer
never came", so this file is mostly about which signals to trust.

Code citations in this entry were checked against commit `5a417bb55c4c32a1c7cc0255d20d274252603283`.

## What exists

Memory injection uses a provider's runtime start prompt on interactive v2
launches, including sessions with a context manager; v1 preserves curator
selection for the first CAO-delivered task. On a v2 launch, provider plugins
remove existing CAO-managed project-file blocks even if legacy writes are opted
in; tracked files can appear changed in `git status`.

- **`ProviderType`** (`models/provider.py:4-21`): 13 real providers and `mock_cli`.
  Each has one class under `src/cli_agent_orchestrator/providers/`.
- **Statuses** a provider reports: `IDLE`, `PROCESSING`, `COMPLETED`,
  `WAITING_USER_ANSWER`, `ERROR`. A detector can also return `UNKNOWN`, which means "no
  signal" and never replaces a known status (`services/status_monitor.py:515-519`).

| Provider | Binary | Doc |
|---|---|---|
| `claude_code` | `claude` | [claude-code.md](../claude-code.md) |
| `codex` | `codex` | [codex-cli.md](../codex-cli.md) |
| `kiro_cli` | `kiro-cli` | [kiro-cli.md](../kiro-cli.md) |
| `kimi_cli` | `kimi` | [kimi-cli.md](../kimi-cli.md) |
| `qwen_cli` | `qwen` | [qwen-cli.md](../qwen-cli.md) |
| `copilot_cli` | `copilot` | [copilot-cli.md](../copilot-cli.md) |
| `opencode_cli` | `opencode` | [opencode-cli.md](../opencode-cli.md) |
| `hermes` | `hermes` | [hermes.md](../hermes.md) |
| `cursor_cli` | `agent` | [cursor-cli.md](../cursor-cli.md) |
| `antigravity_cli` | `agy` | [antigravity-cli.md](../antigravity-cli.md) |
| `omp` | `omp` | [omp-cli.md](../omp-cli.md) |
| `grok_cli` | `grok` | [grok-cli.md](../grok-cli.md) |
| `mcode` | `mcode` | [minimax-code.md](../minimax-code.md) |
| `mock_cli` | `mock_cli` (test fixture) | [mock-cli-provider.md](../mock-cli-provider.md) |

Binary names come from `GET /agents/providers` (`api/main.py:4192-4218`).

## How a user reaches it

- `cao launch --agents <profile> --provider <name>`. Without `--provider`, the profile's
  `provider:` decides.
- `cao install <profile> --provider <name>` writes the CLI's own agent file where the
  CLI needs one (Kiro, for example).
- Supervisors pick a worker's provider through its profile's `provider:` field;
  `handoff` and `assign` have no `provider` argument (`mcp_server/server.py:340-378`,
  `665-697`).

## How to drive it

Which provider CLIs can the server see?

```bash
curl -s http://localhost:9889/agents/providers | python3 -m json.tool
```
```json
[
    {"name": "kiro_cli", "binary": "kiro-cli", "installed": false},
    {"name": "claude_code", "binary": "claude", "installed": false},
    …
]
```

**With no credentials, use `mock_cli`.** Its binary ships only in the repo's test
fixtures, so you need a checkout:

```bash
export PATH="$PWD/test/providers/fixtures/bin:$PATH"   # in the repo root, before cao-server
cao-server &
cao launch --agents developer --provider mock_cli --headless "hello map"
```
```
Session created: cao-<id>
Terminal created: developer-<suffix>
hello map
```

```bash
cao session status cao-<id> --json
```
```json
{
  "session": "cao-<id>",
  "conductor": {
    "id": "<terminal-id>",
    "agent_profile": "developer",
    "provider": "mock_cli",
    "model": null,
    "model_honored": false,
    "status": "completed",
    "last_output": "hello map"
  }
}
```

What the provider read from the screen:

```bash
curl -s "http://localhost:9889/terminals/<terminal-id>/output?mode=last"
```
```json
{"output": "hello map", "mode": "last"}
```

`mode=full` returns the raw pane text (`> MOCK: hello map` then the `❯` prompt).
`GET /terminals/<terminal-id>` re-detects the status; `GET /sessions/cao-<id>/terminals`
lists every terminal with `provider`, `status` and `identity_verified`.

For a real provider, run the same three steps with `--provider <name>`, using any
provider that shows `installed: true` above. Mock-free provider tests are gated: `CAO_RUN_LIVE_PROVIDER_TESTS=1` with the
`live_provider` marker, or `pytest -m e2e` (see each provider doc's end-to-end section).
Unit tests replay captured screens in `test/providers/fixtures/*_output.txt`.

## What usually lies (all providers)

- **A Claude Code permission dialog is recognised by its footer, which changes between
  versions.** 2.1.310 draws `Esc to cancel · Tab to amend`; 2.1.346 draws
  `tab to amend · ctrl+x r to report unwanted prompt · esc to cancel`. Both are in
  `WAITING_USER_ANSWER_PATTERN`; an unmatched new footer reads COMPLETED and a workflow step
  stalls at the dialog with nothing asking you to answer it. Drive: capture the pane of a
  waiting worker (`tmux capture-pane -p -t <pane>`) and check
  `ClaudeCodeProvider(...).get_status(text)` reads `waiting_user_answer`.
- **The monitor's composited screen (400x200) is bigger than the pane.** Claude Code redraws
  a finished turn inside its pane-sized viewport and leaves the rows below untouched, so an
  answered dialog can linger at the composite's bottom. A screen-path WAITING verdict is
  therefore confirmed against the real pane (`_rendered_pane_rows`); if the pane cannot be
  read the verdict stands.
- **Answers to a Claude Code dialog are bound to the rendered pane, not the raw stream.**
  Claude redraws a waiting dialog about once a second, so its raw stream and
  `output_generation` keep moving under an unchanged dialog; `answer-options` and `/answer`
  read and hash the rendered pane for `claude_code` (`_prompt_screen` in `api/main.py`).
- **`installed: true` only means a binary with that name is on the server's `PATH`.**
  It says nothing about login, version or whether the CLI starts
  (`api/main.py:4214-4217`). `cursor_cli` looks for a binary called `agent`, so any
  `agent` on `PATH` counts (`api/main.py:4208`). `mock_cli` is not listed at all.
- **`GET /sessions/{name}/terminals` shows the last status the monitor applied.** It
  doesn't re-detect, so a terminal nothing polls can still say `processing` after it went
  idle ([api.md](../api.md), line 226). `GET /terminals/{id}` re-detects.
- **`mode=full` is not the whole history.** It's the rolling buffer, 32 KB by default
  ([api.md](../api.md), lines 276-280). The full log of a live terminal is
  `logs/terminal/<terminal-id>.log` in the CAO home. After the terminal is deleted, its
  saved screen is `logs/terminal/<terminal-id>.scrollback`
  (`services/terminal_service.py:6931-6932`).
- **The inbox delivers one pending message per idle cycle.** Several corrections sent
  to a busy worker are acted on one by one, each after a full turn, and a "stop" lands
  only after the worker has acted. Send one consolidated message
  (`services/inbox_service.py:244-248`).
- **`mock_cli` is not on `PATH` in an installed CAO.** `cao launch --provider mock_cli`
  fails outside a repo checkout until you add `test/providers/fixtures/bin`
  ([mock-cli-provider.md](../mock-cli-provider.md#design)). It also writes no MCP
  config, so it can't test MCP delivery. The opening list in mock-cli-provider.md names 9
  providers; there are 13.

## claude_code

- **An answer that never arrives: look for `Not sent — no agent named '<id>' is
  reachable` in the pane.** The agent replied with Claude Code's own `SendMessage`, not
  CAO's `send_message`, and the reply went nowhere. CAO now removes `SendMessage` and 13
  other Claude Code coordination tools from every agent whose grant is not `"*"`
  (`utils/tool_mapping.py:170-186`;
  [tool-restrictions.md](../tool-restrictions.md#claude-code-built-ins-cao-always-removes)).
  An agent with `"*"`, or one running on a CAO older than that change, still has it. Read
  the pane with `GET /terminals/<terminal-id>/output?mode=full`.
- **Ephemeral Claude Code helpers are cut down further.** `Agent`, `Task`, `Monitor`,
  `Skill`, `AskUserQuestion`, `EnterPlanMode` and `ExitPlanMode` are removed whatever the
  grant (`utils/tool_mapping.py:208-218`). A helper that "can't use skills" is expected:
  CAO skills stay reachable through the `load_skill` MCP tool.
- **Unknown `--disallowedTools` names are not a reliable deny.** The code records
  `TeamCreate` and `TeamDelete` being ignored by Claude Code 2.1.318
  (`utils/tool_mapping.py:165-167`); verify the effective deny list on your build.
- **`WAITING_USER_ANSWER` means a dialog is open, and the inbox holds messages until it
  closes.** Pasting into Claude Code's choice widget would answer the dialog, so even eager
  delivery (`CAO_EAGER_INBOX_DELIVERY=true`) skips that state
  (`services/inbox_service.py:370-384`; [claude-code.md](../claude-code.md#eager-inbox-delivery)).
- **A slow start that "times out" may still be running.** CAO answers the bypass and
  folder-trust dialogs and declines the Bedrock model-upgrade nudge
  (`providers/claude_code.py:947-965`). A dialog it doesn't know waits out
  `provider_init_timeout` (60 s). A supervisor already working when the wait ends can
  still count as started ([claude-code.md](../claude-code.md#how-cao-knows-claude-code-has-started)).

## codex

- **Codex 0.174.0 can appear stuck after finishing a task.** This release draws
  horizontal borders around the idle input area (composer). Older CAO versions
  can mistake these borders for conversation text and miss the completion footer.
  CAO now recognizes matching borders around known idle placeholders and excludes
  them from response extraction. Unknown placeholders and malformed borders are
  not treated as a bordered idle composer. See
  [codex-cli.md](../codex-cli.md#implementation-notes) for detection rules and
  limitations.

- **`UNKNOWN` right after you send a message is normal.** When Codex shows the user
  message with nothing under it yet, CAO can't tell a redraw from a turn that hasn't drawn
  its first row, so it returns `UNKNOWN` and the last status stays
  (`providers/codex.py:2861-2871`; `services/status_monitor.py:515-519`).
  A missing status bar can also cause `UNKNOWN` when CAO cannot establish
  that the turn has completed. Wait for the next poll before calling it stuck.
- **Your Codex sandbox settings don't apply to a default CAO worker.** CAO passes
  `--yolo` (`--dangerously-bypass-approvals-and-sandbox`), so the
  `[sandbox_*]` tables in `~/.codex/config.toml`, network settings included, are inert.
  `codexProfile` drops `--yolo`, but `allowedTools: ["*"]` forces it back
  (`providers/codex.py:1718-1771`; [codex-cli.md](../codex-cli.md#launch-flags)).
- **A restricted Codex worker is told its grant in Codex's own tool names.** CAO's
  names (`fs_read`, `fs_list`, `execute_bash`) match no Codex tool, and an architect told
  only "You only have access to these tools: fs_read, fs_list, execute_bash" treated
  `exec_command` as forbidden and returned BLOCKED. The instruction now maps each grant
  (`execute_bash` and reading to `exec_command`, `fs_write` to `apply_patch`) and says
  what is not granted (`_codex_tool_instruction` in `providers/codex.py`). It is prompt
  text only: Codex's sandbox and approval policy still enforce the limits.
- **A `codexProfile` with `approval_policy = "never"` still returns workflow output.**
  Codex 0.177 asks before each MCP tool call, and under "never" it refuses the call
  instead ("MCP tool call requires approval, but approval policy is never"). A
  workflow step then fails `INVALID_OUTPUT` even though the agent called
  `workflow_return`. CAO passes `tools.workflow_return.approval_mode="approve"` for its
  own MCP server only. Its other tools, the sandbox and the policy stay as the profile
  sets them.
- **The launch command shows the reasoning effort CAO requested.** CAO sends
  `model_reasoning_effort` as a `-c` override (`providers/codex.py:1988-1992`).
- **A Codex release with a new folder-trust dialog stalls startup.** CAO knows three
  versions of the dialog, the newest from Codex 0.156 (`providers/codex.py:251-263`).
  If a new release shows different text, the start waits out `provider_init_timeout`.
- **Codex 0.177 looks ready before it is.** It draws its composer under a banner that
  reads `loading`, then under the directory with a bare `? for shortcuts` footer, and
  only then shows the folder-trust dialog. CAO waits for the `<model> · <dir>` status
  line (or the idle gap with no dialog) before calling the start ready, so a task is
  never typed into that dialog (`_startup_session_pending` in `providers/codex.py`;
  frames in `test/providers/fixtures/codex_0177_startup_*.txt`).
- **CAO answers a trust dialog only for the terminal's own directory.** The 0.156+
  dialog names its folder. Any other folder, or one CAO can't compare, stops the start
  with an error naming both, and CAO sends no key. Trust it in Codex yourself, or launch
  in that folder.
- **A dialog that appears just before a task is typed refuses the task.** `send_input`
  re-reads the status as its last step and raises `TerminalInputBlockedError` ("nothing
  was sent") instead of typing into a waiting dialog.

## kiro_cli

- **A Kiro terminal can show a status but refuse input.** CAO types into a `kiro_cli`
  terminal only after its identity check passes (`identity_verified: true`). Until then,
  input is refused whatever `status` says: transiently while it's still starting, and
  permanently if the start failed (`services/terminal_service.py:4083-4128`;
  `providers/kiro_cli.py:588`, `821`, `888`). Check `identity_verified` on
  `GET /sessions/{name}/terminals`. Other providers show `null`.
- **Kiro v3 runs only on listed kiro-cli versions.** 2.35.1 is measured. The listed
  versions from 2.36.0 through 3.1.0 are pending and refused unless the operator
  opts in with `kiro.v3_allow_unverified_versions`. Any other version is refused with
  `kiro_v3_unsupported_version`, and v2 is unaffected
  (`providers/kiro_v3_schema.py:393-404`;
  [kiro-cli.md](../kiro-cli.md#supported-kiro-cli-versions)). A newer kiro-cli on the
  machine is the usual cause.
- **v3 refuses a non-default Kiro home.** `KIRO_HOME` other than `~/.kiro` fails with
  `kiro_v3_home_unsupported` (`services/kiro_v3_launch.py:190-200`), and
  `CAO_AGENTS_DIR` fails with `kiro_v3_agents_dir_unsupported`. A test with a scratch Kiro
  home therefore can't launch v3. The refusal table is in
  [kiro-cli.md](../kiro-cli.md#when-a-v3-launch-is-refused).
- **CAO never answers Kiro's approval prompt on v3.** The terminal reads as
  `WAITING_USER_ANSWER` until you or a supervisor answer it
  ([kiro-cli.md](../kiro-cli.md#faq)).
- **On a loaded machine, a v3 start can outlast the client's wait.** With
  `provider_init_timeout` above about 90 s, `cao launch` reports a failure while the
  server goes on to start the agent ([kiro-cli.md](../kiro-cli.md#known-limitations)).

## Other providers

No in-depth entries yet. Facts checked so far:

- `hermes`: CAO writes no MCP config for it. Configure the CAO MCP server in the Hermes
  profile yourself ([hermes.md](../hermes.md#mcp-configuration)).
- `opencode_cli`: inbox delivery is polled, logged as `trigger: opencode-poll`
  (`services/inbox_service.py:1016-1027`).
- `cursor_cli`: the binary is called `agent` (see above).

Entries for `kimi_cli`, `qwen_cli`, `copilot_cli`, `antigravity_cli`, `omp`, `grok_cli`
and `mcode`: to come. Start from each provider's doc page.
