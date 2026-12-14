"""``GET /workflows/runs/{run_id}/launch``: what a run was started with, for "Run again".

Over a real temp journal: the inputs come back exactly as submitted (line breaks and
indentation included), a script run's working directory comes from its snapshot, a YAML
run has none, and an unknown run is a 404.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from cli_agent_orchestrator.services import workflow_journal, workflow_service


@pytest.fixture(autouse=True)
def _isolated_journal(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr("cli_agent_orchestrator.constants.DATABASE_FILE", tmp_path / "wf.db")
    workflow_journal._event_migrated_paths.clear()
    monkeypatch.setattr(workflow_service, "run_registry", {})
    yield
    workflow_journal._event_migrated_paths.clear()


REQUIREMENT = "Add a feature.\n\n## Details\n- keep `x`\n    indented line\n"


def _seed(run_id: str, *, tier: str, snapshot: dict, inputs: dict) -> None:
    workflow_journal.insert_run(
        run_id=run_id,
        workflow_name="bridge_development",
        spec_snapshot=json.dumps(snapshot),
        inputs_json=json.dumps(inputs),
        state="completed",
        started_at="2026-12-13T00:00:00Z",
        tier=tier,
    )


def test_script_run_returns_exact_inputs_and_working_directory(client):
    _seed(
        "run-a",
        tier="script",
        snapshot={"source": "print(1)", "working_directory": "/work/repo"},
        inputs={"requirement": REQUIREMENT, "target_repo": "/work/repo"},
    )
    body = client.get("/workflows/runs/run-a/launch").json()
    assert body == {
        "run_id": "run-a",
        "workflow_name": "bridge_development",
        "tier": "script",
        "inputs": {"requirement": REQUIREMENT, "target_repo": "/work/repo"},
        "working_directory": "/work/repo",
    }


def test_yaml_run_has_no_working_directory(client):
    _seed("run-b", tier="yaml", snapshot={"working_directory": "/ignored"}, inputs={"n": 3})
    body = client.get("/workflows/runs/run-b/launch").json()
    assert body["inputs"] == {"n": 3}
    assert body["working_directory"] is None


def test_unknown_run_is_404(client):
    assert client.get("/workflows/runs/nope/launch").status_code == 404
