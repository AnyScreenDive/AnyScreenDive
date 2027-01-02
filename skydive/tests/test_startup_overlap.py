"""Concurrency and cancellation-hygiene tests for startup/splitter overlap."""

from __future__ import annotations

import asyncio
import time

import pytest

from skydive_ext.engine.cli import _await_startup_and_split, _try_skip_same_url_prenav
from skydive_ext.engine.splitter import SplitMeta, SplitPlan, SplitStep


def _dummy_plan() -> SplitPlan:
    return SplitPlan(meta=SplitMeta(), steps=[SplitStep(index=1, action="tap ok")], raw_goal="tap ok")


def _pending_others() -> list[asyncio.Task[object]]:
    cur = asyncio.current_task()
    return [t for t in asyncio.all_tasks() if t is not cur and not t.done()]


def test_startup_and_split_overlap_wall_time() -> None:
    async def _run() -> float:
        async def _device_start() -> None:
            await asyncio.sleep(0.35)

        start_task = asyncio.create_task(_device_start(), name="test-device-start")

        async def _prepare() -> tuple[str, int | None]:
            await start_task
            return "http://127.0.0.1:8080", None

        async def _split() -> SplitPlan:
            await asyncio.sleep(0.35)
            return _dummy_plan()

        t0 = time.perf_counter()
        (nav_url, rc), plan = await _await_startup_and_split(
            _prepare(), _split(), device_start_task=start_task
        )
        elapsed = time.perf_counter() - t0
        assert nav_url == "http://127.0.0.1:8080" and rc is None and plan is not None
        assert _pending_others() == []
        return elapsed

    elapsed = asyncio.run(_run())
    assert elapsed < 0.55, f"expected concurrent overlap < 0.55s, got {elapsed:.3f}s"


@pytest.mark.parametrize("failing", ["device", "split", "fixture_rc"])
def test_startup_and_split_failure_cancels_sibling(failing: str) -> None:
    async def _run() -> None:
        sibling_cancelled = False

        async def _device_start() -> None:
            nonlocal sibling_cancelled
            try:
                if failing == "device":
                    await asyncio.sleep(0.05)
                    raise RuntimeError("device boom")
                await asyncio.sleep(5.0)
            except asyncio.CancelledError:
                sibling_cancelled = True
                raise

        start_task = asyncio.create_task(_device_start(), name="test-device-start")

        async def _prepare() -> tuple[str, int | None]:
            if failing == "fixture_rc":
                await asyncio.sleep(0.05)
                return "", 1
            await start_task
            return "", None

        async def _split() -> SplitPlan:
            nonlocal sibling_cancelled
            try:
                if failing == "split":
                    await asyncio.sleep(0.05)
                    raise ValueError("split boom")
                await asyncio.sleep(5.0)
                return _dummy_plan()
            except asyncio.CancelledError:
                sibling_cancelled = True
                raise

        if failing == "device":
            with pytest.raises(RuntimeError, match="device boom"):
                await _await_startup_and_split(_prepare(), _split(), device_start_task=start_task)
        elif failing == "split":
            with pytest.raises(ValueError, match="split boom"):
                await _await_startup_and_split(_prepare(), _split(), device_start_task=start_task)
        else:
            (nav_url, rc), plan = await _await_startup_and_split(
                _prepare(), _split(), device_start_task=start_task
            )
            assert nav_url == "" and rc == 1 and plan is None

        assert sibling_cancelled is True
        assert _pending_others() == []

    asyncio.run(_run())


def test_try_skip_same_url_prenav_covers_url_sources_and_initial_frame() -> None:
    class _FakeWeb:
        def __init__(self, cur_url: str = "", frame_meta: dict[str, str] | None = None, diag_url: str = "") -> None:
            self.current_url = cur_url
            self._frame = type("F", (), {"meta": frame_meta})() if frame_meta is not None else None
            self._diag_url = diag_url
            self.diag_calls = 0
            self.cap_calls = 0

        def get_latest_frame(self) -> object | None:
            return self._frame

        async def diagnose_page_health(self, timeout: float = 1.0) -> dict[str, str]:
            del timeout
            self.diag_calls += 1
            self.current_url = self._diag_url
            return {"currentUrl": self._diag_url}

        async def capture_screen_frame(self, seq: int = 0) -> object:
            del seq
            self.cap_calls += 1
            self._frame = type("F", (), {"meta": {"currentUrl": self.current_url}})()
            return self._frame

    # 1. Matching current_url skips reload and captures seq=0 frame when none exists yet.
    d1 = _FakeWeb(cur_url="http://127.0.0.1:80/orders/?tab=1")
    assert asyncio.run(_try_skip_same_url_prenav(d1, "http://127.0.0.1/orders?tab=1")) is True
    assert d1.cap_calls == 1 and d1.diag_calls == 0

    # 2. Empty current_url reads frame meta without calling diagnose_page_health.
    d2 = _FakeWeb(cur_url="", frame_meta={"currentUrl": "https://app.example.com/home"})
    assert asyncio.run(_try_skip_same_url_prenav(d2, "https://app.example.com/home/")) is True
    assert d2.diag_calls == 0 and d2.cap_calls == 0

    # 3. Empty current_url & frame falls back to diagnose_page_health, then captures initial frame.
    d3 = _FakeWeb(cur_url="", diag_url="http://127.0.0.1:3000/settlement")
    assert asyncio.run(_try_skip_same_url_prenav(d3, "http://127.0.0.1:3000/settlement")) is True
    assert d3.diag_calls == 1 and d3.cap_calls == 1

    # 4. Different URL returns False so normal fixture/navigation runs.
    d4 = _FakeWeb(cur_url="http://127.0.0.1:3000/other")
    assert asyncio.run(_try_skip_same_url_prenav(d4, "http://127.0.0.1:3000/settlement")) is False
    assert d4.cap_calls == 0
