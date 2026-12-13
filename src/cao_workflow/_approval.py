"""``await_approval`` — pause a script run until a human approves some content.

The script asks the server to open a gate (``POST /workflows/runs/{run_id}/gates``) and keeps asking
until a human decides in the Web UI. Each request waits on the server for up to ``poll_seconds``,
so a waiting script makes about two requests a minute. The run stays ``running`` throughout.

Same transport discipline as ``run_step``: stdlib HTTP only, no retry, every failure raised.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Optional
from urllib.parse import quote

from cao_workflow._identity import _read_identity_env
from cao_workflow._transport import URLError, _post
from cao_workflow.exceptions import (
    PlanRejectedError,
    ShimError,
    ShimHTTPError,
    ShimTransportError,
)

#: The server caps one wait at 30 seconds; 25 leaves room for the transport.
_DEFAULT_POLL_SECONDS = 25.0
_MAX_POLL_SECONDS = 30.0


@dataclass(frozen=True)
class Approval:
    """A human approved the gate's content. Returned by ``await_approval``."""

    gate_id: str
    binding: str
    """The identity the approval is bound to: run, gate, content digest, working directory, plan id."""
    decided_by: Optional[str]
    decided_at: Optional[str]
    reason: Optional[str] = None


def await_approval(
    gate_id: str,
    content: str,
    *,
    title: Optional[str] = None,
    poll_seconds: float = _DEFAULT_POLL_SECONDS,
) -> Approval:
    """Wait until a human approves ``content`` in the Web UI, then return.

    Use it after a step whose answer must be accepted before the run goes on, such as an
    architect's plan::

        plan = step("codex", "architect", prompt, step_id="architecture", recovery="manual")
        await_approval("plan", plan.output, title="Implementation plan")
        step("claude_code", "developer", f"Implement:\\n{plan.output}", ...)

    The approval covers exactly this ``content`` in this run's working directory. If the script
    asks again with different content, the gate needs a new decision.

    Raises ``PlanRejectedError`` when the human rejects it. Let it end the script; the server
    refuses every further step of the run either way. Raises ``ShimHTTPError`` when the server
    refuses the request (for example a stale generation after a resume), ``ShimTransportError``
    when the server cannot be reached, and ``ShimIdentityError`` outside ``cao workflow run``.

    Give the step before the gate a ``step_id``. If the run stops while it waits (it reaches its
    wall-clock bound, or the server restarts), approve it in the Web UI and resume it: that step
    replays its stored answer, the gate finds the approval, and the run goes on.
    """
    if not isinstance(gate_id, str) or not gate_id:
        raise ShimError("await_approval() needs a non-empty gate_id string")
    if not isinstance(content, str):
        raise ShimError(
            f"await_approval() content must be a str, not {type(content).__name__}; "
            "pass the text the human should approve"
        )
    if not 0 < poll_seconds <= _MAX_POLL_SECONDS:
        raise ShimError(f"poll_seconds must be more than 0 and at most {_MAX_POLL_SECONDS:g}")

    run_id, generation, base_url = _read_identity_env("await_approval")
    url = f"{base_url}/workflows/runs/{quote(run_id, safe='')}/gates"
    body = {
        "gate_id": gate_id,
        "content": content,
        "title": title,
        "generation": generation,
        "wait_seconds": poll_seconds,
    }
    while True:
        try:
            response = _post(url, body, timeout=poll_seconds)
        except URLError as e:
            raise ShimTransportError(str(e)) from e
        if response.status != 200:
            raise ShimHTTPError(response.status, response.body, operation="approval gate")
        data = json.loads(response.body)
        state = data["state"]
        if state == "approved":
            return Approval(
                gate_id=gate_id,
                binding=data["binding"],
                decided_by=data.get("decided_by"),
                decided_at=data.get("decided_at"),
                reason=data.get("reason"),
            )
        if state == "rejected":
            raise PlanRejectedError(gate_id, data.get("decided_by"), data.get("reason"))
        if state != "pending":
            raise ShimError(f"approval gate '{gate_id}' answered an unknown state {state!r}")
