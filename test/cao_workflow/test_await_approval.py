"""``cao_workflow.await_approval``: the script side of a human approval gate.

The transport is mocked. The server side is covered in ``test/api/test_human_gate_routes.py``.
"""

import json

import pytest

import cao_workflow
import cao_workflow._approval as approval_mod
from cao_workflow import Approval, PlanRejectedError, ShimError, ShimHTTPError, ShimIdentityError
from cao_workflow._transport import URLError, _Response
from cao_workflow.exceptions import ShimTransportError

_ENV = {
    "CAO_WORKFLOW_RUN_ID": "run/1",
    "CAO_WORKFLOW_GENERATION": "3",
    "CAO_API_BASE_URL": "http://127.0.0.1:9889",
}


@pytest.fixture
def full_env(monkeypatch):
    for key, value in _ENV.items():
        monkeypatch.setenv(key, value)


def _gate(state, **extra):
    return _Response(
        status=200,
        body=json.dumps({"gate_id": "plan", "state": state, "binding": "gate-v1:abc", **extra}),
    )


def _transport(monkeypatch, *responses):
    calls = []
    queue = list(responses)

    def _post(url, body, timeout=None):
        calls.append({"url": url, "body": body, "timeout": timeout})
        response = queue.pop(0)
        if isinstance(response, Exception):
            raise response
        return response

    monkeypatch.setattr(approval_mod, "_post", _post)
    return calls


def test_is_part_of_the_public_surface():
    assert "await_approval" in cao_workflow.__all__
    assert "Approval" in cao_workflow.__all__
    assert "PlanRejectedError" in cao_workflow.__all__
    assert issubclass(PlanRejectedError, ShimError)


def test_waits_through_pending_answers_until_approved(full_env, monkeypatch):
    calls = _transport(
        monkeypatch,
        _gate("pending"),
        _gate("pending"),
        _gate("approved", decided_by="alice", decided_at="2026-12-12T10:00:00Z"),
    )
    result = cao_workflow.await_approval("plan", "1. Do it", title="Implementation plan")
    assert result == Approval(
        gate_id="plan",
        binding="gate-v1:abc",
        decided_by="alice",
        decided_at="2026-12-12T10:00:00Z",
        reason=None,
    )
    assert len(calls) == 3
    first = calls[0]
    assert first["url"] == "http://127.0.0.1:9889/workflows/runs/run%2F1/gates"
    assert first["body"] == {
        "gate_id": "plan",
        "content": "1. Do it",
        "title": "Implementation plan",
        "generation": "3",
        "wait_seconds": 25.0,
    }
    assert first["timeout"] == 25.0


def test_a_rejection_raises_and_says_who_and_why(full_env, monkeypatch):
    _transport(monkeypatch, _gate("rejected", decided_by="alice", reason="out of scope"))
    with pytest.raises(PlanRejectedError) as info:
        cao_workflow.await_approval("plan", "1. Do it")
    assert info.value.gate_id == "plan"
    assert info.value.decided_by == "alice"
    assert str(info.value) == "approval gate 'plan' was rejected by alice: out of scope"


def test_a_refused_request_raises_with_its_own_name(full_env, monkeypatch):
    body = json.dumps({"detail": "run 'run/1': call carried generation '3'"})
    _transport(monkeypatch, _Response(status=409, body=body))
    with pytest.raises(ShimHTTPError) as info:
        cao_workflow.await_approval("plan", "x")
    assert info.value.status == 409
    assert str(info.value).startswith("approval gate returned HTTP 409")


def test_a_transport_failure_is_raised_without_retry(full_env, monkeypatch):
    calls = _transport(monkeypatch, URLError("refused"))
    with pytest.raises(ShimTransportError):
        cao_workflow.await_approval("plan", "x")
    assert len(calls) == 1


def test_an_unknown_state_is_an_error(full_env, monkeypatch):
    _transport(monkeypatch, _gate("maybe"))
    with pytest.raises(ShimError, match="unknown state"):
        cao_workflow.await_approval("plan", "x")


@pytest.mark.parametrize(
    "args, kwargs",
    [
        (("", "x"), {}),
        (("plan", {"plan": "x"}), {}),
        (("plan", "x"), {"poll_seconds": 0}),
        (("plan", "x"), {"poll_seconds": 31}),
    ],
)
def test_bad_arguments_fail_before_any_request(full_env, monkeypatch, args, kwargs):
    calls = _transport(monkeypatch)
    with pytest.raises(ShimError):
        cao_workflow.await_approval(*args, **kwargs)
    assert calls == []


def test_outside_a_workflow_run_names_the_missing_variables(monkeypatch):
    for key in _ENV:
        monkeypatch.delenv(key, raising=False)
    with pytest.raises(ShimIdentityError, match="await_approval"):
        cao_workflow.await_approval("plan", "x")


def test_the_default_http_error_wording_is_unchanged():
    assert str(ShimHTTPError(500, "")) == "run-step returned HTTP 500"


class _FakeResponse:
    def __init__(self, body):
        self._body = body

    def read(self):
        return self._body

    def getcode(self):
        return 200

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _capture_urlopen(monkeypatch):
    import cao_workflow._transport as transport

    seen = []

    def _urlopen(request, timeout=None):
        seen.append(request)
        return _FakeResponse(b"{}")

    monkeypatch.setattr(transport, "urlopen", _urlopen)
    return seen


def test_the_transport_sends_the_run_s_workflow_token(monkeypatch):
    """Auth on: the server put CAO_WORKFLOW_TOKEN in the env, and every shim POST carries it."""
    from cao_workflow._transport import _post

    monkeypatch.setenv("CAO_WORKFLOW_TOKEN", "caowf_abc")
    seen = _capture_urlopen(monkeypatch)
    _post("http://127.0.0.1:9889/x", {"a": 1})
    assert seen[0].get_header("Authorization") == "Bearer caowf_abc"
    assert cao_workflow.auth_headers() == {"Authorization": "Bearer caowf_abc"}


def test_without_a_token_requests_stay_anonymous(monkeypatch):
    from cao_workflow._transport import _post

    monkeypatch.delenv("CAO_WORKFLOW_TOKEN", raising=False)
    seen = _capture_urlopen(monkeypatch)
    _post("http://127.0.0.1:9889/x", {"a": 1})
    assert seen[0].get_header("Authorization") is None
    assert cao_workflow.auth_headers() == {}
