"""Human approval gates inside a running script workflow.

A script calls ``cao_workflow.await_approval(gate_id, content)`` after a step whose answer a human
must accept before the run goes on, for example an architect's implementation plan. The run stays
``running`` while it waits. The Web UI shows the content and records Approve or Reject. The script
then continues, or stops when the plan is rejected.

WHAT AN APPROVAL IS BOUND TO. Each gate row carries a ``binding``: a digest over the run (its id and
the ``started_at`` of its journal row), the gate id, the SHA-256 of the exact content the script
submitted, the run's recorded working directory, and the run's ``plan_id`` (the #583 identity of the
script, its inputs and the repository state at start). A decision names the binding it was made
against, and the store applies it only while that binding is still the gate's binding. So a human
approves exactly the content and directory they were shown. Any change needs a new decision.
``started_at`` is part of the binding because a run id can be reused after its run is deleted. An
approval left behind by the deleted run must never apply to the new one.

THE SERVER ENFORCES THE DECISION, NOT ONLY THE SCRIPT. ``blocking_gate`` is consulted by
``/terminals/run-step`` before dispatch. While a gate is pending for the run's current generation,
or once any gate of the run is rejected, no further step of that run is dispatched. A script that
catches the rejection, or ignores a pending gate, still cannot start implementation. A pending gate
from an earlier generation does not block: a resume must be able to replay the steps before it.

REJECTED IS FINAL FOR THE RUN. A rejected gate is never reset, even if the script asks again with
different content. Start a new run for a new plan.

THIS IS A SAME-USER LOCAL CONTROL, like ``approval_gate``. The decision route is ``cao:admin`` only
and no MCP tool records a decision. But a workflow script runs as the same local user as CAO, so it
is not a privilege boundary. It guarantees that implementation does not start unnoticed, or on a
plan other than the one approved.
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from typing import List, Optional, Tuple

from cli_agent_orchestrator import constants
from cli_agent_orchestrator.services.secret_gate import redact_secrets
from cli_agent_orchestrator.utils.sqlite_connection import closing_transaction

PENDING = "pending"
APPROVED = "approved"
REJECTED = "rejected"

APPROVE = "approve"
REJECT = "reject"

#: Gate ids are short identifiers chosen by the script author, like step ids.
GATE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")

#: The most content one gate may carry. A plan is text for a human to read; far more than this is
#: a mistake, and refusing it keeps the table small.
MAX_CONTENT_BYTES = 256 * 1024
MAX_TITLE_CHARS = 200
MAX_REASON_CHARS = 2000

_BINDING_PREFIX = "gate-v1:"


class GateChangedError(Exception):
    """The decision names a binding that is no longer the gate's binding (HTTP 409)."""


class GateAlreadyDecidedError(Exception):
    """The gate already holds the other decision (HTTP 409)."""


@dataclass(frozen=True)
class HumanGate:
    run_id: str
    gate_id: str
    title: Optional[str]
    #: Redacted for display. The binding covers the content the script submitted.
    content: str
    content_sha256: str
    working_directory: Optional[str]
    plan_id: Optional[str]
    run_started_at: str
    binding: str
    state: str
    generation: str
    requested_at: str
    decided_at: Optional[str] = None
    decided_by: Optional[str] = None
    reason: Optional[str] = None

    def to_dict(self, *, include_content: bool = True) -> dict:
        data = asdict(self)
        if not include_content:
            data.pop("content")
        return data


_COLUMNS = (
    "run_id, gate_id, title, content, content_sha256, working_directory, plan_id, "
    "run_started_at, binding, state, generation, requested_at, decided_at, decided_by, reason"
)


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _connect() -> sqlite3.Connection:
    """Open a connection, creating the table first (``approval_store``'s pattern).

    Self-migrating on every connect because tests repoint ``DATABASE_FILE`` mid-process, and a
    missing table must not read as "no gate" (which would let steps through). The path is read at
    call time, like the journal's, so a repointed ``constants.DATABASE_FILE`` is honoured.
    """
    conn = sqlite3.connect(str(constants.DATABASE_FILE))
    conn.execute(
        "CREATE TABLE IF NOT EXISTS workflow_human_gate ("
        "run_id TEXT NOT NULL, "
        "gate_id TEXT NOT NULL, "
        "title TEXT, "
        "content TEXT NOT NULL, "
        "content_sha256 TEXT NOT NULL, "
        "working_directory TEXT, "
        "plan_id TEXT, "
        "run_started_at TEXT NOT NULL, "
        "binding TEXT NOT NULL, "
        "state TEXT NOT NULL, "
        "generation TEXT NOT NULL, "
        "requested_at TEXT NOT NULL, "
        "decided_at TEXT, "
        "decided_by TEXT, "
        "reason TEXT, "
        "PRIMARY KEY (run_id, gate_id))"
    )
    return conn


def _row(row: Optional[tuple]) -> Optional[HumanGate]:
    return HumanGate(*row) if row is not None else None


def content_digest(content: str) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def compute_binding(
    *,
    run_id: str,
    run_started_at: str,
    gate_id: str,
    content_sha256: str,
    working_directory: Optional[str],
    plan_id: Optional[str],
) -> str:
    """The identity a decision is bound to. A JSON array, so no two field lists can collide."""
    canonical = json.dumps(
        [run_id, run_started_at, gate_id, content_sha256, working_directory, plan_id],
        separators=(",", ":"),
    )
    return _BINDING_PREFIX + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def validate_request(gate_id: str, content: str, title: Optional[str]) -> None:
    """Raise ``ValueError`` for a request the route must refuse with 422."""
    if not GATE_ID_RE.match(gate_id):
        raise ValueError(
            "gate_id must be 1-64 characters: letters, digits, '_', '-' or '.', "
            "starting with a letter or digit"
        )
    if not content.strip():
        raise ValueError("content must not be empty: there would be nothing to approve")
    if len(content.encode("utf-8")) > MAX_CONTENT_BYTES:
        raise ValueError(f"content is larger than {MAX_CONTENT_BYTES} bytes")
    if title is not None and len(title) > MAX_TITLE_CHARS:
        raise ValueError(f"title is longer than {MAX_TITLE_CHARS} characters")


def _select(conn: sqlite3.Connection, run_id: str, gate_id: str) -> Optional[HumanGate]:
    return _row(
        conn.execute(
            f"SELECT {_COLUMNS} FROM workflow_human_gate WHERE run_id = ? AND gate_id = ?",
            (run_id, gate_id),
        ).fetchone()
    )


def request(
    *,
    run_id: str,
    run_started_at: str,
    gate_id: str,
    content: str,
    title: Optional[str],
    working_directory: Optional[str],
    plan_id: Optional[str],
    generation: str,
) -> HumanGate:
    """Open the gate, or return its current state when this run already opened it.

    * No row for this run (or only one left by a deleted run with the same id): a new PENDING row.
    * Same binding: the row unchanged, except that a PENDING row records the asking generation
      (a resumed run waits on the gate it opened before).
    * Different binding, not rejected: the content or directory changed, so any approval was for
      something else. The row becomes PENDING again with the new content.
    * Rejected: unchanged. Rejection is final for the run.
    """
    validate_request(gate_id, content, title)
    sha = content_digest(content)
    binding = compute_binding(
        run_id=run_id,
        run_started_at=run_started_at,
        gate_id=gate_id,
        content_sha256=sha,
        working_directory=working_directory,
        plan_id=plan_id,
    )
    shown, _fired = redact_secrets(content)
    now = _now()
    with closing_transaction(_connect()) as conn:
        current = _select(conn, run_id, gate_id)
        stale = current is not None and current.run_started_at != run_started_at
        if current is None or stale:
            conn.execute(
                "INSERT OR REPLACE INTO workflow_human_gate "
                f"({_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)",
                (
                    run_id,
                    gate_id,
                    title,
                    shown,
                    sha,
                    working_directory,
                    plan_id,
                    run_started_at,
                    binding,
                    PENDING,
                    generation,
                    now,
                ),
            )
        elif current.state == REJECTED:
            return current
        elif current.binding == binding:
            if current.state == PENDING and current.generation != generation:
                conn.execute(
                    "UPDATE workflow_human_gate SET generation = ? "
                    "WHERE run_id = ? AND gate_id = ? AND state = ?",
                    (generation, run_id, gate_id, PENDING),
                )
            else:
                return current
        else:
            conn.execute(
                "UPDATE workflow_human_gate SET title = ?, content = ?, content_sha256 = ?, "
                "working_directory = ?, plan_id = ?, binding = ?, state = ?, generation = ?, "
                "requested_at = ?, decided_at = NULL, decided_by = NULL, reason = NULL "
                "WHERE run_id = ? AND gate_id = ? AND state != ?",
                (
                    title,
                    shown,
                    sha,
                    working_directory,
                    plan_id,
                    binding,
                    PENDING,
                    generation,
                    now,
                    run_id,
                    gate_id,
                    REJECTED,
                ),
            )
        result = _select(conn, run_id, gate_id)
    assert result is not None
    return result


def get(run_id: str, gate_id: str) -> Optional[HumanGate]:
    with closing_transaction(_connect()) as conn:
        return _select(conn, run_id, gate_id)


def list_for_run(run_id: str, run_started_at: str) -> List[HumanGate]:
    """The gates of this run, oldest first. Rows left by a deleted run with the same id are skipped."""
    with closing_transaction(_connect()) as conn:
        rows = conn.execute(
            f"SELECT {_COLUMNS} FROM workflow_human_gate "
            "WHERE run_id = ? AND run_started_at = ? ORDER BY requested_at, gate_id",
            (run_id, run_started_at),
        ).fetchall()
    return [HumanGate(*r) for r in rows]


def decide(
    *,
    run_id: str,
    gate_id: str,
    binding: str,
    decision: str,
    decided_by: str,
    reason: Optional[str] = None,
) -> Tuple[HumanGate, bool]:
    """Record ``decision`` for the gate, only while ``binding`` is still its binding.

    Returns ``(gate, changed)``. Repeating the decision the gate already holds is a no-op that
    reports ``changed=False``. Raises ``KeyError`` for no such gate, ``GateChangedError`` when the
    binding moved on, and ``GateAlreadyDecidedError`` when the gate holds the other decision.
    """
    if decision not in (APPROVE, REJECT):
        raise ValueError("decision must be 'approve' or 'reject'")
    if reason is not None and len(reason) > MAX_REASON_CHARS:
        raise ValueError(f"reason is longer than {MAX_REASON_CHARS} characters")
    target = APPROVED if decision == APPROVE else REJECTED
    with closing_transaction(_connect()) as conn:
        # One conditional UPDATE: the binding check and the write cannot be split by a concurrent
        # re-request that changes the content.
        cursor = conn.execute(
            "UPDATE workflow_human_gate SET state = ?, decided_at = ?, decided_by = ?, reason = ? "
            "WHERE run_id = ? AND gate_id = ? AND binding = ? AND state = ?",
            (target, _now(), decided_by, reason, run_id, gate_id, binding, PENDING),
        )
        changed = cursor.rowcount == 1
        current = _select(conn, run_id, gate_id)
    if current is None:
        raise KeyError(f"run '{run_id}' has no gate '{gate_id}'")
    if changed:
        return current, True
    if current.binding != binding:
        raise GateChangedError(
            f"gate '{gate_id}' now holds different content or a different working directory "
            "than the one you decided on; review it again"
        )
    if current.state == target:
        return current, False
    raise GateAlreadyDecidedError(f"gate '{gate_id}' is already {current.state}")


def blocking_gate(run_id: str, generation: str, run_started_at: str) -> Optional[HumanGate]:
    """The gate that forbids dispatching another step of this run, or ``None``.

    A rejected gate of this run blocks always. A pending gate blocks when the current generation
    opened it. A store that cannot be read raises, and the caller refuses the step (fail closed).
    """
    with closing_transaction(_connect()) as conn:
        row = conn.execute(
            f"SELECT {_COLUMNS} FROM workflow_human_gate "
            "WHERE run_id = ? AND run_started_at = ? "
            "AND (state = ? OR (state = ? AND generation = ?)) "
            "ORDER BY CASE state WHEN ? THEN 0 ELSE 1 END LIMIT 1",
            (run_id, run_started_at, REJECTED, PENDING, generation, REJECTED),
        ).fetchone()
    return _row(row)
