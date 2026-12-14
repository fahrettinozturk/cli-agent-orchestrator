"""Provider-aware dispatch for answers to interactive terminal prompts."""

import re
import time
from typing import Callable, Dict, Optional

MAX_USER_PROMPT_ANSWER_LENGTH = 4000
_HERMES_CLARIFY_MARKERS = (
    "Hermes needs your input",
    "Other (type your answer)",
    "Other (type below)",
    "↑/↓ to select",
)


class UnsupportedPromptAnswerError(ValueError):
    pass


class HermesNumberedAnswerUnavailableError(ValueError):
    pass


def validate_answer(answer: str) -> Optional[str]:
    if not answer.strip():
        return "answer must not be empty"
    if len(answer) > MAX_USER_PROMPT_ANSWER_LENGTH:
        return f"answer must be {MAX_USER_PROMPT_ANSWER_LENGTH} characters or fewer"
    return None


def _hermes_prompt_window(output: str) -> str:
    from cli_agent_orchestrator.providers.hermes import _WAITING_BOTTOM_LINES
    from cli_agent_orchestrator.utils.text import strip_terminal_escapes

    window_lines = "\n".join(
        line for line in strip_terminal_escapes(output).splitlines()[-30:] if line.strip()
    ).splitlines()[-_WAITING_BOTTOM_LINES:]
    return "\n".join(window_lines)


def _hermes_prompt_positions(output: str) -> tuple[int, int, int, int]:
    window = _hermes_prompt_window(output)
    clarify = max(window.rfind(marker) for marker in _HERMES_CLARIFY_MARKERS)
    approval = max(
        window.rfind(marker)
        for marker in (
            "[o]nce",
            "Choice [o/s/D]:",
            "Choice [o/s/a/D]:",
        )
    )
    yes_no = max(
        (
            match.start()
            for match in re.finditer(
                r"^.*(?:\by/n\b|\byes/no\b)",
                window,
                re.IGNORECASE | re.MULTILINE,
            )
        ),
        default=-1,
    )
    answered = max(
        (match.start() for match in re.finditer(r"Choice \[o/s(?:/a)?/D\]:[ \t]*\S", window)),
        default=-1,
    )
    return clarify, approval, yes_no, answered


def prompt_chip_answers(provider: str, output: str) -> list[str]:
    if provider == "hermes":
        clarify, approval, yes_no, answered = _hermes_prompt_positions(output)
        if approval > max(clarify, yes_no, answered):
            return ["o"]
    if provider == "codex":
        from cli_agent_orchestrator.providers.codex import _has_approval_prompt_in_bottom
        from cli_agent_orchestrator.utils.text import strip_terminal_escapes

        clean_output = strip_terminal_escapes(output).rstrip()
        if not (
            "Press enter to confirm or esc to cancel" in clean_output
            and "Yes, proceed (y)" in clean_output
            and "No, and tell Codex what to do differently (esc)" in clean_output
            and _has_approval_prompt_in_bottom(clean_output)
        ):
            return []
        answers = ["y", "n"]
        from cli_agent_orchestrator.providers.codex import APPROVAL_MENU_CURSOR_PATTERN

        anchors = list(re.finditer(APPROVAL_MENU_CURSOR_PATTERN, clean_output, re.MULTILINE))
        modal = clean_output[anchors[-1].start() :] if anchors else ""
        if any(
            "2. Yes, and don't ask again" in line and "(p)" in line for line in modal.splitlines()
        ):
            answers.append("p")
        return answers
    return []


# Claude Code's numbered choice menu, as its permission dialogs render it:
#
#    Do you want to proceed?
#    ❯ 1. Yes
#      2. Yes, and always allow access to /home/user/project from this project
#      3. No
#
#    Esc to cancel · Tab to amend
#
# The cursor row "❯ N." anchors the menu; the option rows are the consecutive
# "N. label" rows around it. Pressing an option's number selects it. Blank rows
# are dropped first: the server reads the raw terminal stream, where Claude Code
# positions each row with a cursor move that strip_terminal_escapes turns into
# an extra line break, so "❯ 1. Yes" and "2. No" arrive with a blank between.
_CLAUDE_MENU_ROW = re.compile(r"^[ \t]*(?:❯[ \t]+)?(\d{1,2})\.[ \t]+(\S.*?)[ \t]*$")
_CLAUDE_MENU_CURSOR = re.compile(r"^[ \t]*❯[ \t]+\d{1,2}\.[ \t]+\S")
_CLAUDE_MENU_BOTTOM_LINES = 25
# A choice that changes more than this one request: it allows future requests
# too, or switches the session's permission mode. The UI asks once more first.
_PERSISTENT_CHOICE = re.compile(
    r"don't ask again|do not ask again|always allow|allow all|for this session|"
    r"auto mode|auto-accept|accept edits|bypass|yolo|don't ask|remember",
    re.IGNORECASE,
)


def _claude_menu_choices(output: str) -> list[tuple[str, str]]:
    """The (number, label) rows of the numbered menu at the bottom of a Claude Code screen."""
    from cli_agent_orchestrator.utils.text import strip_terminal_escapes

    lines = [line for line in strip_terminal_escapes(output).splitlines() if line.strip()][
        -_CLAUDE_MENU_BOTTOM_LINES:
    ]
    cursor = max((i for i, line in enumerate(lines) if _CLAUDE_MENU_CURSOR.match(line)), default=-1)
    if cursor < 0:
        return []
    start = cursor
    while start > 0 and _CLAUDE_MENU_ROW.match(lines[start - 1]):
        start -= 1
    rows: list[tuple[str, str]] = []
    for line in lines[start:]:
        match = _CLAUDE_MENU_ROW.match(line)
        if not match:
            break
        rows.append((match.group(1), match.group(2)))
    numbers = [int(number) for number, _ in rows]
    # Exactly 1..N in order, so a number key selects the row shown with it.
    if len(rows) < 2 or numbers != list(range(1, len(rows) + 1)):
        return []
    return rows


def _codex_choice_label(answer: str, output: str) -> str:
    from cli_agent_orchestrator.utils.text import strip_terminal_escapes

    marker = {"y": "(y)", "p": "(p)", "n": "(esc)"}[answer]
    for line in reversed(strip_terminal_escapes(output).splitlines()):
        if marker in line:
            label = re.sub(r"^[\s›>]*\d+\.\s*", "", line).strip()
            if label:
                return label
    return {"y": "Yes, proceed", "p": "Yes, and don't ask again", "n": "No"}[answer]


def prompt_answer_choices(provider: str, output: str) -> list[Dict[str, object]]:
    """The answers a waiting prompt accepts, each with the label the provider shows for it.

    ``persistent`` marks a choice that allows more than the request on screen (future
    requests, or a different permission mode), so a client can ask once more.
    """
    if provider == "claude_code":
        return [
            {
                "answer": number,
                "label": label,
                "persistent": bool(_PERSISTENT_CHOICE.search(label)),
            }
            for number, label in _claude_menu_choices(output)
        ]
    choices: list[Dict[str, object]] = []
    for answer in prompt_chip_answers(provider, output):
        label = _codex_choice_label(answer, output) if provider == "codex" else answer
        choices.append(
            {
                "answer": answer,
                "label": label,
                "persistent": answer == "p" or bool(_PERSISTENT_CHOICE.search(str(label))),
            }
        )
    return choices


def dispatch_http_prompt_chip(
    terminal_id: str,
    answer: str,
    provider: str,
    output: str,
    send_key: Callable[[str], None],
    paste_answer: Callable[[str], None],
) -> Dict[str, object]:
    if provider == "hermes" and answer in {"1", "2", "3", "4"}:
        clarify, approval, yes_no, answered = _hermes_prompt_positions(output)
        if clarify >= 0 and clarify > max(approval, yes_no, answered):
            raise HermesNumberedAnswerUnavailableError(
                "Answering numbered Hermes prompts from the phone is not available yet; "
                "use the arrow keys and Enter, or open the live terminal."
            )
    if provider == "claude_code":
        # Only a number shown in the menu on screen now; pressing it selects that row.
        if answer not in {number for number, _ in _claude_menu_choices(output)}:
            raise UnsupportedPromptAnswerError("unsupported_prompt_answer")
        send_key(answer)
        return {"success": True, "terminal_id": terminal_id, "message": "Prompt answer delivered."}
    if answer not in prompt_chip_answers(provider, output):
        raise UnsupportedPromptAnswerError("unsupported_prompt_answer")
    if provider == "codex":
        send_key({"y": "y", "p": "p", "n": "Escape"}[answer])
    else:
        paste_answer(answer)
    return {"success": True, "terminal_id": terminal_id, "message": "Prompt answer delivered."}


def dispatch_prompt_answer(
    terminal_id: str,
    answer: str,
    provider: str,
    read_output: Callable[[], str],
    send_key: Callable[[str], None],
    paste_answer: Callable[[str], None],
    sleep: Callable[[float], None] = time.sleep,
) -> Dict[str, object]:
    if provider == "hermes":
        output = read_output()
        if any(
            marker in output
            for marker in (
                "Hermes needs your input",
                "Other (type your answer)",
                "Other (type below)",
                "↑/↓ to select",
            )
        ):
            stripped_answer = answer.strip()
            if stripped_answer.isdigit() and 1 <= int(stripped_answer) <= 4:
                selected_index = int(stripped_answer)
                for _ in range(selected_index - 1):
                    send_key("Down")
                    sleep(0.05)
                send_key("Enter")
                message = f"Hermes clarify option {selected_index} selected."
            else:
                for _ in range(3):
                    send_key("Down")
                    sleep(0.05)
                send_key("Enter")
                sleep(0.2)
                paste_answer(answer)
                message = "Hermes clarify custom answer delivered."
            return {"success": True, "terminal_id": terminal_id, "message": message}

    paste_answer(answer)
    return {
        "success": True,
        "terminal_id": terminal_id,
        "message": "User prompt answer delivered.",
    }
