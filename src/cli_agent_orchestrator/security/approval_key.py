"""The human approval key: the one credential that can decide a workflow's human gate.

Deciding a gate (``POST /workflows/runs/{run_id}/gates/{gate_id}:decide``) needs
this key in the ``X-CAO-Approval-Key`` header, on top of the route's scope check
and whether or not bearer auth is enabled. The point is to keep approval
authority apart from every credential an agent or a workflow script holds:

- agents receive ``CAO_AUTH_LOCAL_TOKEN`` through the tmux env forwarding (which
  forwards every ``CAO_*`` variable), and that token carries ``cao:admin``;
- a script run receives only its own non-admin ``CAO_WORKFLOW_TOKEN``
  (``security/workflow_tokens.py``).

So the key lives in no environment variable at all. It is a random value in
``<CAO_HOME_DIR>/approval.key``, created at 0600 on first use, and reaches the
browser through the link ``cao-server`` prints at startup
(``http://host:port/#approval=<key>``), which the web UI moves into local
storage and strips from the address bar.

The boundary this draws is the HTTP API. A process running as the same OS user
can still read the file (or the server's terminal), exactly as it could read the
CAO database; see "Who can approve" in ``docs/workflow-scripts-authoring-guide.md``.
"""

from __future__ import annotations

import hmac
import os
import secrets
import stat
from pathlib import Path
from typing import Optional

APPROVAL_KEY_HEADER = "X-CAO-Approval-Key"
_FILE_NAME = "approval.key"


class ApprovalKeyUnavailableError(RuntimeError):
    """The key file is missing and cannot be created, or is not safe to trust."""


def key_path() -> Path:
    """``<CAO_HOME_DIR>/approval.key``, read at call time so tests can relocate it."""
    from cli_agent_orchestrator import constants

    return Path(constants.CAO_HOME_DIR) / _FILE_NAME


def _read(path: Path) -> str:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ApprovalKeyUnavailableError(f"{path} is not a regular file")
        if info.st_uid != os.getuid():
            raise ApprovalKeyUnavailableError(f"{path} is not owned by this user")
        if info.st_mode & 0o077:
            # A key other users could read is not secret, so it is refused rather
            # than tightened. Recovery: delete the file; a new key is created.
            raise ApprovalKeyUnavailableError(
                f"{path} is readable by other users; delete it and restart cao-server "
                "to create a new key"
            )
        with os.fdopen(fd, "r", encoding="utf-8", closefd=False) as stream:
            value = stream.read().strip()
    finally:
        os.close(fd)
    if len(value) < 32:
        raise ApprovalKeyUnavailableError(f"{path} does not hold a usable key")
    return value


def load_or_create() -> str:
    """Return the approval key, creating ``approval.key`` at 0600 when absent.

    Raises :class:`ApprovalKeyUnavailableError` when the file exists but is not a
    regular file owned by this user with no group/other permission bits, or holds
    no usable key. Never returns a weak or shared value.
    """
    path = key_path()
    try:
        return _read(path)
    except FileNotFoundError:
        pass
    except OSError as exc:
        if isinstance(exc, ApprovalKeyUnavailableError):
            raise
        raise ApprovalKeyUnavailableError(f"cannot read {path}: {exc.strerror}") from exc
    key = secrets.token_urlsafe(32)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        # Another process created it first; use theirs.
        return _read(path)
    except OSError as exc:
        raise ApprovalKeyUnavailableError(f"cannot create {path}: {exc.strerror}") from exc
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, (key + "\n").encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    return key


def verify(presented: Optional[str]) -> bool:
    """Constant-time check of a presented key. Raises when no key can be loaded."""
    expected = load_or_create()
    if not presented:
        return False
    return hmac.compare_digest(presented.strip().encode("utf-8"), expected.encode("utf-8"))


__all__ = [
    "APPROVAL_KEY_HEADER",
    "ApprovalKeyUnavailableError",
    "key_path",
    "load_or_create",
    "verify",
]
