"""Codex 0.177.3 draws its composer before its session starts, and then a trust dialog.

Replays the four frames captured from a live Codex 0.177.3 start in a folder it had
not trusted yet (``fixtures/codex_0177_startup_*.txt``, rendered from the pane's raw
output at the pane's 220 columns; paths anonymised):

1. the banner reads "loading", with an idle-looking composer under it;
2. the banner shows the directory, same composer, a bare "? for shortcuts" footer;
3. the "Trust this folder?" dialog;
4. the started session: the composer with its "<model> · <dir>" status line.

Before the fix the handler called frame 1 ready, the task was typed into frame 3,
the dialog dropped its text, and its Enter granted trust. Now nothing is sent until
the dialog is up, exactly one Enter answers it, and only for the terminal's own
working directory.
"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

from cli_agent_orchestrator.providers.codex import (
    CodexProvider,
    _has_startup_idle_composer,
    _live_startup_block,
    _startup_banner_loading,
    _startup_session_pending,
    _trust_dialog_folder,
)

FIXTURES = Path(__file__).parent / "fixtures"
WORKDIR = "/Users/dev/Projects/SampleApp"


def frame(name: str) -> str:
    return (FIXTURES / f"codex_0177_startup_{name}.txt").read_text(encoding="utf-8")


LOADING, DIRECTORY, TRUST, READY = (
    frame("1_loading"),
    frame("2_directory"),
    frame("3_trust"),
    frame("4_ready"),
)


class _Clock:
    """``time`` stand-in whose monotonic clock advances one second per read."""

    def __init__(self) -> None:
        self.now = 0.0

    def monotonic(self) -> float:
        self.now += 1.0
        return self.now


def _bottom(text: str) -> str:
    return "\n".join(text.splitlines()[-15:])


class TestCapturedFramesAreClassified:
    def test_the_early_composers_look_idle_but_the_session_has_not_started(self):
        for early in (LOADING, DIRECTORY):
            # What fooled the handler: both frames read as an idle composer.
            assert _live_startup_block(_bottom(early)) == "composer"
            assert _has_startup_idle_composer(early)
            assert _startup_session_pending(early)

    def test_only_the_first_frame_is_still_loading(self):
        assert _startup_banner_loading(LOADING)
        assert not _startup_banner_loading(DIRECTORY)
        assert not _startup_banner_loading(READY)

    def test_the_started_session_is_ready(self):
        assert _live_startup_block(_bottom(READY)) == "composer"
        assert not _startup_session_pending(READY)

    def test_the_trust_dialog_is_live_and_names_its_folder(self):
        assert _live_startup_block(_bottom(TRUST)) == "trust"
        assert _trust_dialog_folder(TRUST) == WORKDIR

    def test_older_releases_keep_their_reading(self):
        older = DIRECTORY.replace("(v0.177.3)", "(v0.171.0)")
        assert not _startup_session_pending(older)


@pytest.mark.asyncio
class TestTheHandlerWaitsForTheSession:
    async def _run(self, frames, launch_dir=WORKDIR, idle_gap=5.0, outer=30.0):
        backend = patch("cli_agent_orchestrator.providers.codex.get_backend").start()
        try:
            queue = list(frames)

            def _history(*_args, **_kwargs):
                return queue.pop(0) if len(queue) > 1 else queue[0]

            backend.return_value.get_history.side_effect = _history
            backend.return_value.get_pane_working_directory.return_value = launch_dir
            provider = CodexProvider("t0177", "sess", "win")
            with (
                patch("cli_agent_orchestrator.providers.codex.time", _Clock()),
                patch(
                    "cli_agent_orchestrator.providers.codex.asyncio.sleep", new_callable=AsyncMock
                ),
            ):
                result = await provider._handle_trust_prompt(idle_gap=idle_gap, outer_timeout=outer)
            return result, backend.return_value, provider
        finally:
            patch.stopall()

    async def test_the_captured_start_sends_one_enter_to_the_dialog_and_nothing_else(self):
        result, backend, _ = await self._run([LOADING, DIRECTORY, TRUST, READY])

        assert result == "settled"
        # Exactly one key, and it answered the dialog: no task text can have been
        # typed into the early composers, and none is typed twice.
        backend.send_special_key.assert_called_once_with("sess", "win", "Enter")
        backend.send_keys.assert_not_called()

    async def test_a_banner_that_stays_loading_never_settles(self):
        result, backend, _ = await self._run([LOADING], idle_gap=1.0, outer=10.0)

        assert result == "blocked"
        backend.send_special_key.assert_not_called()

    async def test_a_composer_without_a_status_line_settles_only_after_the_idle_gap(self):
        result, backend, provider = await self._run([DIRECTORY], idle_gap=5.0, outer=60.0)

        assert result == "settled"
        backend.send_special_key.assert_not_called()

    async def test_a_dialog_for_another_folder_is_not_answered(self):
        result, backend, provider = await self._run(
            [LOADING, DIRECTORY, TRUST], launch_dir="/Users/dev/Projects/Other"
        )

        assert result == "untrusted_folder"
        backend.send_special_key.assert_not_called()
        backend.send_keys.assert_not_called()
        assert WORKDIR in provider._startup_refusal
        assert "/Users/dev/Projects/Other" in provider._startup_refusal

    async def test_an_unknown_working_directory_is_not_trusted(self):
        result, backend, _ = await self._run([TRUST], launch_dir=None)

        assert result == "untrusted_folder"
        backend.send_special_key.assert_not_called()
