"""Per-run bearer tokens for script-tier workflow runs (auth-enabled servers only).

A script run's environment is constructed, not inherited (``script_runner.build_env``),
so it never carries ``CAO_AUTH_LOCAL_TOKEN``. With bearer auth enabled, the
``cao_workflow`` shim therefore had no credential and every ``run_step`` /
``await_approval`` call was refused with 401. Handing the script the local token
would give it ``cao:admin``; instead each spawn gets its own random token,
``CAO_WORKFLOW_TOKEN``, that grants ``cao:read`` and ``cao:write`` only.

- Issued at spawn (fresh run and resume), revoked when the run settles.
- Held in server memory only, so a server restart revokes every token (the
  script processes it spawned do not outlive it as live runs anyway).
- Never ``cao:admin``, so it cannot reach the admin tier, and deciding a human
  gate needs the separate approval key (``security/approval_key.py``) regardless.
"""

from __future__ import annotations

import hashlib
import secrets
import threading
from typing import Dict, List, Optional

from cli_agent_orchestrator.security.auth import SCOPE_READ, SCOPE_WRITE

WORKFLOW_TOKEN_ENV = "CAO_WORKFLOW_TOKEN"
_PREFIX = "caowf_"

_lock = threading.Lock()
# sha256(token) -> run_id. Only digests are kept, so a memory dump of the
# registry does not hand out usable tokens.
_by_digest: Dict[str, str] = {}
_by_run: Dict[str, str] = {}


def _digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def issue(run_id: str) -> str:
    """Mint a fresh token for ``run_id``, revoking the run's previous one."""
    token = _PREFIX + secrets.token_urlsafe(32)
    digest = _digest(token)
    with _lock:
        old = _by_run.pop(run_id, None)
        if old is not None:
            _by_digest.pop(old, None)
        _by_digest[digest] = run_id
        _by_run[run_id] = digest
    return token


def revoke(run_id: str) -> None:
    """Drop ``run_id``'s token, if any. Idempotent."""
    with _lock:
        digest = _by_run.pop(run_id, None)
        if digest is not None:
            _by_digest.pop(digest, None)


def run_for(token: str) -> Optional[str]:
    """The run a live token belongs to, or ``None``."""
    if not token or not token.startswith(_PREFIX):
        return None
    with _lock:
        return _by_digest.get(_digest(token))


def scopes_for(token: str) -> Optional[List[str]]:
    """``[cao:read, cao:write]`` for a live workflow token, else ``None``."""
    if run_for(token) is None:
        return None
    return [SCOPE_READ, SCOPE_WRITE]


def _reset_for_tests() -> None:
    with _lock:
        _by_digest.clear()
        _by_run.clear()


__all__ = ["WORKFLOW_TOKEN_ENV", "issue", "revoke", "run_for", "scopes_for"]
