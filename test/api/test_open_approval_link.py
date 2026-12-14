"""``cao-server --open-approval-link``: the approval link opens in this machine's browser.

Opt-in, loopback only, after the server answers, and the key is never printed.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

from cli_agent_orchestrator.api import main as api_main
from cli_agent_orchestrator.security import approval_key


@pytest.fixture(autouse=True)
def _home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr("cli_agent_orchestrator.constants.CAO_HOME_DIR", tmp_path, raising=True)


class _Ok:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def test_loopback_opens_the_link_once_the_server_answers(monkeypatch, capsys):
    import urllib.request

    probes: list[str] = []
    monkeypatch.setattr(urllib.request, "urlopen", lambda url, timeout: probes.append(url) or _Ok())
    opened: list[str] = []
    thread = api_main._open_approval_link_when_ready(
        "127.0.0.1", 9999, open_url=lambda u: opened.append(u) or True
    )
    assert thread is not None
    thread.join(5)
    key = approval_key.load_or_create()
    assert probes == ["http://127.0.0.1:9999/health"]
    assert opened == [f"http://127.0.0.1:9999/#approval={key}"]
    err = capsys.readouterr().err
    assert "Opened the approval link" in err
    assert key not in err


@pytest.mark.parametrize("host", ["0.0.0.0", "192.168.1.5", "cao.example.com", ""])
def test_never_opens_for_a_non_loopback_bind(host, capsys):
    opened: list[str] = []
    assert api_main._open_approval_link_when_ready(host, 9999, open_url=opened.append) is None
    assert opened == []
    assert "not bound to a loopback host" in capsys.readouterr().err


def test_nothing_opens_when_the_server_never_answers(monkeypatch):
    import urllib.request

    def refuse(url, timeout):
        raise OSError("connection refused")

    monkeypatch.setattr(urllib.request, "urlopen", refuse)
    monkeypatch.setattr(api_main.time, "sleep", lambda s: None)
    opened: list[str] = []
    thread = api_main._open_approval_link_when_ready(
        "localhost", 9999, open_url=opened.append, wait_s=0.05
    )
    thread.join(5)
    assert opened == []


def test_flag_is_off_by_default(monkeypatch):
    import os

    # main() writes these; registering them here makes monkeypatch restore them.
    for name in ("CAO_API_HOST", "CAO_API_PORT", "CAO_AGENTS_DIR"):
        monkeypatch.setenv(name, os.environ.get(name, ""))
        monkeypatch.delenv(name)
    calls: list[tuple] = []
    monkeypatch.setattr(api_main, "_open_approval_link_when_ready", lambda *a, **k: calls.append(a))
    monkeypatch.setattr(api_main, "_print_approval_link", lambda *a: None)
    import uvicorn

    monkeypatch.setattr(uvicorn, "run", lambda *a, **k: None)
    monkeypatch.setattr(sys, "argv", ["cao-server", "--host", "127.0.0.1", "--port", "9999"])
    api_main.main()
    assert calls == []
    monkeypatch.setattr(
        sys, "argv", ["cao-server", "--host", "127.0.0.1", "--port", "9999", "--open-approval-link"]
    )
    api_main.main()
    assert calls == [("127.0.0.1", 9999)]
