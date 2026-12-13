"""Human approval gate routes, and the run-step refusal that enforces a gate's decision.

The load-bearing tests:

* ``TestRunStepEnforcement`` — while a gate waits, or after it is rejected, ``/terminals/run-step``
  refuses the run's next step and ``run_agent_step`` is never called. A rejected plan cannot trigger
  implementation even if the script catches the rejection.
* ``test_a_decision_on_content_that_changed_is_refused`` — an approval applies only to the binding
  the human was shown.
* ``test_the_decision_route_requires_the_admin_scope`` — the decision is a human act.
"""

import inspect
import json
from unittest.mock import AsyncMock, patch

import pytest

from cli_agent_orchestrator.constants import TERMINALS_RUN_STEP_ROUTE
from cli_agent_orchestrator.models.workflow import RunState
from cli_agent_orchestrator.services import human_gate, workflow_journal, workflow_service
from cli_agent_orchestrator.services.script_runner import ScriptRunRecord

_RUN_STEP = "cli_agent_orchestrator.api.main.run_agent_step"
STARTED = "2026-12-12T10:00:00Z"
PLAN_ID = "plan-v2:" + "a" * 64


@pytest.fixture
def journal(tmp_path, monkeypatch):
    from cli_agent_orchestrator.clients.database import (
        _migrate_workflow_run,
        _migrate_workflow_run_step,
    )

    monkeypatch.setattr(
        "cli_agent_orchestrator.constants.DATABASE_FILE", tmp_path / "wf.db", raising=True
    )
    # The human approval key file lives in CAO home; keep it per test.
    monkeypatch.setattr("cli_agent_orchestrator.constants.CAO_HOME_DIR", tmp_path, raising=True)
    _migrate_workflow_run()
    _migrate_workflow_run_step()
    workflow_service.run_registry.clear()
    yield
    workflow_service.run_registry.clear()


def _live_run(run_id="r1", *, generation="1", working_directory="/srv/app", tier="script"):
    workflow_journal.insert_run(
        run_id,
        "bridge",
        "{}",
        "{}",
        "running",
        STARTED,
        tier=tier,
        generation=generation,
        manifest_json=json.dumps({"plan_id": PLAN_ID}),
    )
    workflow_service.run_registry[run_id] = ScriptRunRecord(
        run_id=run_id,
        workflow_name="bridge",
        state=RunState.RUNNING,
        cancelled=False,
        current_step_id=None,
        step_states={},
        process=None,
        generation=generation,
        started_at=STARTED,
        finished_at=None,
        working_directory=working_directory,
    )


def _ask(client, run_id="r1", content="PLAN v1", generation="1", wait=0.0, gate_id="plan"):
    return client.post(
        f"/workflows/runs/{run_id}/gates",
        json={
            "gate_id": gate_id,
            "content": content,
            "title": "Implementation plan",
            "generation": generation,
            "wait_seconds": wait,
        },
    )


def _decide(client, binding, decision="approve", run_id="r1", reason=None):
    """Decide as the human: with the approval key, as the web UI sends it."""
    from cli_agent_orchestrator.security import approval_key

    return client.post(
        f"/workflows/runs/{run_id}/gates/plan:decide",
        json={"decision": decision, "binding": binding, "reason": reason},
        headers={approval_key.APPROVAL_KEY_HEADER: approval_key.load_or_create()},
    )


def _step(client, run_id="r1", generation="1", step_id="development"):
    return client.post(
        TERMINALS_RUN_STEP_ROUTE,
        json={
            "provider": "claude_code",
            "agent": "developer",
            "prompt": "implement",
            "env_vars": {
                "CAO_WORKFLOW_RUN_ID": run_id,
                "CAO_WORKFLOW_GENERATION": generation,
                "CAO_WORKFLOW_STEP_ID": step_id,
            },
        },
    )


@pytest.mark.usefixtures("journal")
class TestRequestRoute:
    def test_opens_a_pending_gate_bound_to_the_runs_directory_and_plan(self, client):
        response = _ask(client)
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["state"] == "pending"
        assert "content" not in body
        assert body["working_directory"] == "/srv/app"
        assert body["plan_id"] == PLAN_ID
        assert body["binding"] == human_gate.compute_binding(
            run_id="r1",
            run_started_at=STARTED,
            gate_id="plan",
            content_sha256=human_gate.content_digest("PLAN v1"),
            working_directory="/srv/app",
            plan_id=PLAN_ID,
        )

    def test_waits_and_answers_pending_when_nobody_decides(self, client):
        body = _ask(client, wait=0.6).json()
        assert body["state"] == "pending"

    def test_answers_the_decision_once_made(self, client):
        binding = _ask(client).json()["binding"]
        _decide(client, binding)
        body = _ask(client, wait=5).json()
        assert body["state"] == "approved"
        assert body["decided_by"]

    def test_a_stale_generation_is_fenced_out(self, client):
        assert _ask(client, generation="0").status_code == 409

    def test_a_run_with_no_live_record_is_refused(self, client):
        workflow_service.run_registry.clear()
        assert _ask(client).status_code == 403

    def test_unknown_run(self, client):
        assert _ask(client, run_id="nope").status_code == 404

    def test_malformed_gate(self, client):
        assert _ask(client, content="  ").status_code == 422

    def test_wait_is_bounded(self, client):
        assert _ask(client, wait=3600).status_code == 422

    @pytest.fixture(autouse=True)
    def _run(self, journal):
        _live_run()


@pytest.mark.usefixtures("journal")
def test_a_yaml_run_has_no_gates(client):
    workflow_journal.insert_run("y1", "wf", "{}", "{}", "running", STARTED, tier="yaml")
    assert _ask(client, run_id="y1").status_code == 400


@pytest.mark.usefixtures("journal")
class TestListAndDecide:
    @pytest.fixture(autouse=True)
    def _run(self, journal):
        _live_run()

    def test_lists_the_content_to_review(self, client):
        _ask(client, content="1. Add endpoint\n2. Add tests")
        body = client.get("/workflows/runs/r1/gates").json()
        assert body["live"] is True
        [gate] = body["gates"]
        assert gate["content"] == "1. Add endpoint\n2. Add tests"
        assert gate["state"] == "pending"
        assert gate["working_directory"] == "/srv/app"
        assert gate["title"] == "Implementation plan"

    def test_a_run_without_gates_lists_none(self, client):
        assert client.get("/workflows/runs/r1/gates").json()["gates"] == []

    def test_unknown_run(self, client):
        assert client.get("/workflows/runs/nope/gates").status_code == 404

    def test_approve(self, client):
        binding = _ask(client).json()["binding"]
        response = _decide(client, binding)
        assert response.status_code == 200, response.text
        assert response.json()["state"] == "approved"
        assert response.json()["changed"] is True
        assert _decide(client, binding).json()["changed"] is False

    def test_reject_with_reason(self, client):
        binding = _ask(client).json()["binding"]
        body = _decide(client, binding, "reject", reason="out of scope").json()
        assert body["state"] == "rejected" and body["reason"] == "out of scope"
        assert _ask(client).json()["state"] == "rejected"

    def test_a_decision_on_content_that_changed_is_refused(self, client):
        shown = _ask(client, content="PLAN v1").json()["binding"]
        _ask(client, content="PLAN v2")
        response = _decide(client, shown)
        assert response.status_code == 409
        assert response.json()["detail"]["kind"] == "gate_changed"
        assert client.get("/workflows/runs/r1/gates").json()["gates"][0]["state"] == "pending"

    def test_a_rejected_gate_cannot_then_be_approved(self, client):
        binding = _ask(client).json()["binding"]
        _decide(client, binding, "reject")
        response = _decide(client, binding)
        assert response.status_code == 409
        assert response.json()["detail"]["kind"] == "gate_decided"

    def test_unknown_gate(self, client):
        assert _decide(client, "gate-v1:x").status_code == 404

    def test_unknown_decision(self, client):
        binding = _ask(client).json()["binding"]
        assert _decide(client, binding, "maybe").status_code == 422

    def test_a_stopped_run_can_still_be_decided_and_reports_not_live(self, client):
        binding = _ask(client).json()["binding"]
        workflow_service.run_registry.clear()
        assert client.get("/workflows/runs/r1/gates").json()["live"] is False
        assert _decide(client, binding).json()["state"] == "approved"


@pytest.mark.usefixtures("journal")
class TestRunStepEnforcement:
    @pytest.fixture(autouse=True)
    def _run(self, journal):
        _live_run()

    def _result(self):
        from cli_agent_orchestrator.models.terminal import AgentStepResult, TerminalStatus

        return AgentStepResult(
            terminal_id="abc12345", last_message="done", status=TerminalStatus.COMPLETED
        )

    def test_no_step_starts_while_the_plan_waits(self, client):
        _ask(client)
        with patch(_RUN_STEP, new=AsyncMock()) as run:
            response = _step(client)
        assert response.status_code == 409, response.text
        assert response.json()["detail"]["kind"] == "awaiting_human_approval"
        run.assert_not_called()

    def test_a_rejected_plan_never_triggers_implementation(self, client):
        binding = _ask(client).json()["binding"]
        _decide(client, binding, "reject")
        with patch(_RUN_STEP, new=AsyncMock()) as run:
            response = _step(client)
        assert response.status_code == 409
        assert response.json()["detail"]["kind"] == "plan_rejected"
        run.assert_not_called()

    def test_a_rejection_still_holds_after_a_resume(self, client):
        binding = _ask(client).json()["binding"]
        _decide(client, binding, "reject")
        workflow_service.update_run_generation("r1", "2")
        workflow_service.run_registry["r1"].generation = "2"
        with patch(_RUN_STEP, new=AsyncMock()) as run:
            response = _step(client, generation="2")
        assert response.status_code == 409
        run.assert_not_called()

    def test_implementation_runs_once_approved(self, client):
        binding = _ask(client).json()["binding"]
        _decide(client, binding)
        with patch(_RUN_STEP, new=AsyncMock(return_value=self._result())) as run:
            response = _step(client)
        assert response.status_code == 200, response.text
        run.assert_called_once()

    def test_a_resume_can_replay_the_steps_before_a_waiting_gate(self, client):
        _ask(client, generation="1")
        workflow_service.update_run_generation("r1", "2")
        workflow_service.run_registry["r1"].generation = "2"
        with patch(_RUN_STEP, new=AsyncMock(return_value=self._result())) as run:
            response = _step(client, generation="2", step_id="architecture")
        assert response.status_code == 200, response.text
        run.assert_called_once()

    def test_an_unreadable_gate_store_refuses_the_step(self, client, monkeypatch):
        def _boom(*_args):
            raise RuntimeError("database is locked")

        monkeypatch.setattr(human_gate, "blocking_gate", _boom)
        with patch(_RUN_STEP, new=AsyncMock()) as run:
            response = _step(client)
        assert response.status_code == 503
        run.assert_not_called()


def test_the_decision_route_requires_the_admin_scope():
    """Asserted on the route's source, as for plan approval: the scope check is default-off."""
    from cli_agent_orchestrator.api.main import decide_human_gate_endpoint

    assert "require_any_scope(SCOPE_ADMIN)" in inspect.getsource(decide_human_gate_endpoint)


def test_no_mcp_tool_can_decide_a_gate():
    """Neither MCP server reaches the gate routes: agents cannot approve their own plans."""
    import pathlib

    import cli_agent_orchestrator

    root = pathlib.Path(cli_agent_orchestrator.__file__).parent
    for package in ("mcp_server", "ops_mcp_server"):
        for path in (root / package).rglob("*.py"):
            assert "/gates" not in path.read_text(encoding="utf-8"), path


# ---------------------------------------------------------------------------
# Human approval authority: the approval key, apart from every agent credential
# ---------------------------------------------------------------------------
class TestApprovalKeyIsRequired:
    """Deciding needs the human approval key, whatever scope the caller holds.

    Agents hold ``CAO_AUTH_LOCAL_TOKEN`` (full scopes, admin included) through the
    tmux env forwarding, and with auth off every caller has every scope. So an
    agent's HTTP call must be refused on the key, not on the scope.
    """

    @pytest.fixture(autouse=True)
    def _gate(self, journal, client):
        _live_run()
        self.binding = _ask(client).json()["binding"]

    def _post(self, client, headers):
        return client.post(
            "/workflows/runs/r1/gates/plan:decide",
            json={"decision": "approve", "binding": self.binding},
            headers=headers,
        )

    def _still_pending(self):
        assert human_gate.get("r1", "plan").state == "pending"

    def test_no_key_is_refused_and_the_gate_stays_pending(self, client):
        response = self._post(client, {})
        assert response.status_code == 403
        assert response.json()["detail"]["kind"] == "approval_key_invalid"
        self._still_pending()

    def test_a_wrong_key_is_refused(self, client):
        from cli_agent_orchestrator.security import approval_key

        approval_key.load_or_create()
        response = self._post(client, {"X-CAO-Approval-Key": "x" * 43})
        assert response.status_code == 403
        self._still_pending()

    def test_a_reject_without_the_key_is_refused_too(self, client):
        response = client.post(
            "/workflows/runs/r1/gates/plan:decide",
            json={"decision": "reject", "binding": self.binding},
        )
        assert response.status_code == 403
        self._still_pending()

    def test_the_local_admin_token_alone_cannot_decide(self, client, monkeypatch):
        """The agent's credential: auth on, the local token (admin) as bearer, no key."""
        monkeypatch.setenv("CAO_AUTH_LOCAL_TOKEN", "operator-local-token")
        response = self._post(client, {"Authorization": "Bearer operator-local-token"})
        assert response.status_code == 403
        assert response.json()["detail"]["kind"] == "approval_key_invalid"
        self._still_pending()

    def test_the_local_token_with_the_key_decides(self, client, monkeypatch):
        from cli_agent_orchestrator.security import approval_key

        monkeypatch.setenv("CAO_AUTH_LOCAL_TOKEN", "operator-local-token")
        response = self._post(
            client,
            {
                "Authorization": "Bearer operator-local-token",
                "X-CAO-Approval-Key": approval_key.load_or_create(),
            },
        )
        assert response.status_code == 200
        assert response.json()["state"] == "approved"

    def test_a_workflow_token_cannot_decide_even_with_the_key(self, client, monkeypatch):
        """A script's own token is read+write only: the admin tier refuses it first."""
        from cli_agent_orchestrator.security import approval_key, workflow_tokens

        monkeypatch.setenv("CAO_AUTH_LOCAL_TOKEN", "operator-local-token")
        token = workflow_tokens.issue("r1")
        try:
            response = self._post(
                client,
                {
                    "Authorization": f"Bearer {token}",
                    "X-CAO-Approval-Key": approval_key.load_or_create(),
                },
            )
        finally:
            workflow_tokens.revoke("r1")
        assert response.status_code == 403
        self._still_pending()

    def test_an_untrustworthy_key_file_refuses_every_decision(self, client):
        import os

        from cli_agent_orchestrator.security import approval_key

        key = approval_key.load_or_create()
        os.chmod(approval_key.key_path(), 0o644)
        response = self._post(client, {"X-CAO-Approval-Key": key})
        assert response.status_code == 503
        assert response.json()["detail"]["kind"] == "approval_key_unavailable"
        self._still_pending()

    def test_the_key_never_appears_in_a_gate_read(self, client):
        from cli_agent_orchestrator.security import approval_key

        key = approval_key.load_or_create()
        assert key not in client.get("/workflows/runs/r1/gates").text


class TestApprovalKeyFile:
    @pytest.fixture(autouse=True)
    def _home(self, tmp_path, monkeypatch):
        monkeypatch.setattr("cli_agent_orchestrator.constants.CAO_HOME_DIR", tmp_path, raising=True)

    def test_created_owner_only_and_stable(self):
        import os
        import stat

        from cli_agent_orchestrator.security import approval_key

        first = approval_key.load_or_create()
        assert len(first) >= 32
        assert stat.S_IMODE(os.stat(approval_key.key_path()).st_mode) == 0o600
        assert approval_key.load_or_create() == first

    def test_a_symlinked_key_file_is_refused(self, tmp_path):
        from cli_agent_orchestrator.security import approval_key

        target = tmp_path / "elsewhere"
        target.write_text("k" * 43)
        target.chmod(0o600)
        approval_key.key_path().symlink_to(target)
        with pytest.raises(approval_key.ApprovalKeyUnavailableError):
            approval_key.load_or_create()

    def test_verify_is_false_for_empty_input(self):
        from cli_agent_orchestrator.security import approval_key

        assert approval_key.verify(None) is False
        assert approval_key.verify("") is False
        assert approval_key.verify(approval_key.load_or_create()) is True


# ---------------------------------------------------------------------------
# Authenticated workflow execution: a script's own, non-admin token
# ---------------------------------------------------------------------------
class TestWorkflowToken:
    @pytest.fixture(autouse=True)
    def _auth_on(self, journal, monkeypatch):
        monkeypatch.setenv("CAO_AUTH_LOCAL_TOKEN", "operator-local-token")
        from cli_agent_orchestrator.security import workflow_tokens

        workflow_tokens._reset_for_tests()
        yield
        workflow_tokens._reset_for_tests()

    def test_build_env_carries_a_workflow_token_and_never_the_local_token(self):
        from cli_agent_orchestrator.security import approval_key
        from cli_agent_orchestrator.services.script_runner import build_env

        env = build_env("r1", "1", {})
        assert env["CAO_WORKFLOW_TOKEN"].startswith("caowf_")
        assert "operator-local-token" not in env.values()
        assert "CAO_AUTH_LOCAL_TOKEN" not in env
        assert approval_key.load_or_create() not in env.values()

    def test_the_shim_asks_for_approval_with_its_token(self, client):
        """The gate request the shim sends authenticates with CAO_WORKFLOW_TOKEN alone."""
        from cli_agent_orchestrator.services.script_runner import build_env

        _live_run()
        env = build_env("r1", "1", {})
        anonymous = _ask(client)
        assert anonymous.status_code == 401
        with_token = client.post(
            "/workflows/runs/r1/gates",
            json={"gate_id": "plan", "content": "PLAN v1", "generation": "1", "wait_seconds": 0},
            headers={"Authorization": f"Bearer {env['CAO_WORKFLOW_TOKEN']}"},
        )
        assert with_token.status_code == 200
        assert with_token.json()["state"] == "pending"
        read_back = client.get(
            "/workflows/runs/r1/gates",
            headers={"Authorization": f"Bearer {env['CAO_WORKFLOW_TOKEN']}"},
        )
        assert read_back.status_code == 200
        assert read_back.json()["gates"][0]["state"] == "pending"

    def test_the_token_is_not_admin(self, client):
        from cli_agent_orchestrator.security import workflow_tokens

        token = workflow_tokens.issue("r1")
        response = client.post(
            "/workflows/plans/approve",
            json={"plan_id": PLAN_ID},
            headers={"Authorization": f"Bearer {token}"},
        )
        assert response.status_code == 403

    def test_a_settled_run_s_token_stops_working(self, client):
        from cli_agent_orchestrator.security import workflow_tokens

        _live_run()
        token = workflow_tokens.issue("r1")
        headers = {"Authorization": f"Bearer {token}"}
        assert client.get("/workflows/runs/r1/gates", headers=headers).status_code == 200
        workflow_tokens.revoke("r1")
        assert client.get("/workflows/runs/r1/gates", headers=headers).status_code == 401

    def test_a_resume_s_new_token_replaces_the_old_one(self):
        from cli_agent_orchestrator.security import workflow_tokens

        first = workflow_tokens.issue("r1")
        second = workflow_tokens.issue("r1")
        assert workflow_tokens.run_for(first) is None
        assert workflow_tokens.run_for(second) == "r1"

    def test_auth_off_adds_no_token(self, monkeypatch):
        from cli_agent_orchestrator.services.script_runner import build_env

        monkeypatch.delenv("CAO_AUTH_LOCAL_TOKEN")
        assert "CAO_WORKFLOW_TOKEN" not in build_env("r1", "1", {})
