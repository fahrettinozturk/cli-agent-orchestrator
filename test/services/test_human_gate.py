"""The human approval gate store (``services/human_gate.py``).

The tests that carry its load:

* the binding covers the content, the working directory, the plan id and the run instance, so an
  approval never applies to anything other than what the human saw;
* a decision against a binding that moved on is refused, never applied to the new content;
* rejection is final for the run;
* ``blocking_gate`` stops steps while a gate is pending in this generation, and after a rejection.
"""

import pytest

from cli_agent_orchestrator import constants
from cli_agent_orchestrator.services import human_gate

STARTED = "2026-12-12T10:00:00Z"


@pytest.fixture(autouse=True)
def db(tmp_path, monkeypatch):
    monkeypatch.setattr(constants, "DATABASE_FILE", tmp_path / "cao.db")


def _open(
    content="PLAN v1",
    *,
    run_id="r1",
    gate_id="plan",
    generation="1",
    started=STARTED,
    working_directory="/srv/app",
    plan_id="plan-v2:abc",
    title="Implementation plan",
):
    return human_gate.request(
        run_id=run_id,
        run_started_at=started,
        gate_id=gate_id,
        content=content,
        title=title,
        working_directory=working_directory,
        plan_id=plan_id,
        generation=generation,
    )


def _decide(gate, decision, binding=None, reason=None):
    return human_gate.decide(
        run_id=gate.run_id,
        gate_id=gate.gate_id,
        binding=binding or gate.binding,
        decision=decision,
        decided_by="alice",
        reason=reason,
    )


class TestBinding:
    def test_covers_every_part_of_what_is_approved(self):
        base = dict(
            run_id="r1",
            run_started_at=STARTED,
            gate_id="plan",
            content_sha256="a" * 64,
            working_directory="/srv/app",
            plan_id="plan-v2:abc",
        )
        reference = human_gate.compute_binding(**base)
        assert reference.startswith("gate-v1:")
        for field, other in (
            ("run_id", "r2"),
            ("run_started_at", "2026-12-12T11:00:00Z"),
            ("gate_id", "plan2"),
            ("content_sha256", "b" * 64),
            ("working_directory", "/srv/other"),
            ("plan_id", "plan-v2:def"),
        ):
            assert human_gate.compute_binding(**{**base, field: other}) != reference, field

    def test_the_same_request_keeps_its_binding(self):
        assert _open().binding == _open().binding


class TestRequest:
    def test_opens_a_pending_gate_with_the_content_to_review(self):
        gate = _open()
        assert gate.state == human_gate.PENDING
        assert gate.content == "PLAN v1"
        assert gate.working_directory == "/srv/app"
        assert gate.plan_id == "plan-v2:abc"
        assert gate.title == "Implementation plan"

    def test_shows_the_content_redacted_but_binds_the_content_submitted(self):
        secret = "token: ghp_" + "a" * 36
        gate = _open(f"PLAN\n{secret}")
        assert "ghp_" not in gate.content
        assert gate.content_sha256 == human_gate.content_digest(f"PLAN\n{secret}")

    def test_an_approval_does_not_survive_changed_content(self):
        approved, _ = _decide(_open("PLAN v1"), human_gate.APPROVE)
        assert approved.state == human_gate.APPROVED
        again = _open("PLAN v2")
        assert again.state == human_gate.PENDING
        assert again.binding != approved.binding
        assert again.decided_by is None and again.decided_at is None

    def test_an_approval_does_not_survive_a_changed_working_directory(self):
        _decide(_open(working_directory="/srv/a"), human_gate.APPROVE)
        assert _open(working_directory="/srv/b").state == human_gate.PENDING

    def test_the_same_content_finds_its_approval(self):
        _decide(_open(), human_gate.APPROVE)
        gate = _open(generation="2")
        assert gate.state == human_gate.APPROVED
        assert gate.decided_by == "alice"

    def test_rejection_is_final_even_for_new_content(self):
        rejected, _ = _decide(_open("PLAN v1"), human_gate.REJECT)
        gate = _open("PLAN v2")
        assert gate.state == human_gate.REJECTED
        assert gate.binding == rejected.binding

    def test_a_resumed_run_waits_on_the_gate_it_opened(self):
        _open(generation="1")
        assert _open(generation="2").generation == "2"

    def test_a_deleted_run_with_the_same_id_leaves_nothing_behind(self):
        _decide(_open(started="2026-01-01T00:00:00Z"), human_gate.APPROVE)
        fresh = _open(started=STARTED)
        assert fresh.state == human_gate.PENDING
        assert fresh.run_started_at == STARTED

    def test_a_rejection_of_a_deleted_run_does_not_bind_its_successor(self):
        _decide(_open(started="2026-01-01T00:00:00Z"), human_gate.REJECT)
        assert _open(started=STARTED).state == human_gate.PENDING

    @pytest.mark.parametrize(
        "gate_id, content, title, message",
        [
            ("", "x", None, "gate_id"),
            ("has space", "x", None, "gate_id"),
            ("-lead", "x", None, "gate_id"),
            ("plan", "   ", None, "empty"),
            ("plan", "x" * (human_gate.MAX_CONTENT_BYTES + 1), None, "larger"),
            ("plan", "x", "t" * (human_gate.MAX_TITLE_CHARS + 1), "title"),
        ],
    )
    def test_refuses_a_malformed_request(self, gate_id, content, title, message):
        with pytest.raises(ValueError, match=message):
            human_gate.validate_request(gate_id, content, title)


class TestDecide:
    def test_approves_and_records_who(self):
        gate, changed = _decide(_open(), human_gate.APPROVE)
        assert changed is True
        assert gate.state == human_gate.APPROVED
        assert gate.decided_by == "alice" and gate.decided_at

    def test_rejects_with_a_reason(self):
        gate, _ = _decide(_open(), human_gate.REJECT, reason="touches billing")
        assert gate.state == human_gate.REJECTED
        assert gate.reason == "touches billing"

    def test_refuses_a_decision_on_content_that_changed_since_it_was_shown(self):
        shown = _open("PLAN v1")
        _open("PLAN v2")
        with pytest.raises(human_gate.GateChangedError):
            _decide(shown, human_gate.APPROVE)
        assert human_gate.get("r1", "plan").state == human_gate.PENDING

    def test_repeating_the_decision_changes_nothing(self):
        gate = _open()
        _decide(gate, human_gate.APPROVE)
        again, changed = _decide(gate, human_gate.APPROVE)
        assert changed is False and again.state == human_gate.APPROVED

    def test_cannot_flip_a_decision(self):
        gate = _open()
        _decide(gate, human_gate.REJECT)
        with pytest.raises(human_gate.GateAlreadyDecidedError):
            _decide(gate, human_gate.APPROVE)
        assert human_gate.get("r1", "plan").state == human_gate.REJECTED

    def test_unknown_gate(self):
        with pytest.raises(KeyError):
            human_gate.decide(
                run_id="r1",
                gate_id="nope",
                binding="gate-v1:x",
                decision=human_gate.APPROVE,
                decided_by="alice",
            )

    def test_unknown_decision(self):
        with pytest.raises(ValueError):
            _decide(_open(), "maybe")


class TestBlockingGate:
    def test_a_pending_gate_blocks_its_generation(self):
        _open(generation="1")
        assert human_gate.blocking_gate("r1", "1", STARTED).state == human_gate.PENDING

    def test_a_pending_gate_of_an_earlier_generation_lets_a_resume_replay(self):
        _open(generation="1")
        assert human_gate.blocking_gate("r1", "2", STARTED) is None

    def test_an_approved_gate_does_not_block(self):
        _decide(_open(), human_gate.APPROVE)
        assert human_gate.blocking_gate("r1", "1", STARTED) is None

    def test_a_rejected_gate_blocks_every_generation(self):
        _decide(_open(generation="1"), human_gate.REJECT)
        for generation in ("1", "2", "7"):
            assert human_gate.blocking_gate("r1", generation, STARTED).state == human_gate.REJECTED

    def test_a_rejection_wins_over_another_pending_gate(self):
        _decide(_open(gate_id="a"), human_gate.REJECT)
        _open(gate_id="b")
        assert human_gate.blocking_gate("r1", "1", STARTED).gate_id == "a"

    def test_only_this_run_instance_counts(self):
        _decide(_open(started="2026-01-01T00:00:00Z"), human_gate.REJECT)
        assert human_gate.blocking_gate("r1", "1", STARTED) is None
        assert human_gate.blocking_gate("r2", "1", STARTED) is None
