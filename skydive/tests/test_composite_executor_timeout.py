"""Regression tests for CompositeMobileExecutor tool timeout handling when timeout_ms is None."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any

from skydive_agent.types import ActionCommand

from skydive_ext.engine.composite_executor import CompositeMobileExecutor
from skydive_ext.tools.protocol import ToolResult


@dataclass
class _NullableTimeoutSpec:
    name: str
    read_only: bool = True
    idempotent: bool = True
    timeout_ms: int | None = None


class _DummyToolkit:
    app_id = "dummy"
    supported_packages = ("dummy",)

    def list_tools(self) -> list[Any]:
        return [_NullableTimeoutSpec(name="ping", timeout_ms=None)]

    async def call(self, tool_name: str, args: dict[str, Any], device: Any = None) -> ToolResult:
        return ToolResult(ok=True, summary=f"pong:{tool_name}", data={"pong": True, "args": args})

    def prompt_instructions(self) -> str:
        return ""

    async def close(self) -> None:
        return None


class _DummyDevice:
    platform = "web"

    def get_latest_frame(self) -> None:
        return None


def test_composite_mobile_executor_handles_none_timeout_ms() -> None:
    ex = CompositeMobileExecutor(
        device=_DummyDevice(),  # type: ignore[arg-type]
        toolkit=_DummyToolkit(),  # type: ignore[arg-type]
        settle_after_action=False,
    )
    cmd = ActionCommand(verb="app_tool", args={"name": "ping", "params": {}}, raw="app_tool ping")
    res = asyncio.run(ex.execute(cmd, frame=None))
    assert res.ok is True, f"Expected ok=True when spec.timeout_ms is None, got {res}"


def test_app_tool_feedback_surfaces_bounded_structured_data() -> None:
    from skydive_ext.engine._runtime_alerts import format_app_tool_observation

    obs = format_app_tool_observation(
        "Found 1 visible element(s)",
        {"count": 1, "elements": [{"tag": "select", "text": "Empty Rows", "fx": 465, "fy": 483, "value": "0", "selectedText": "No", "cx": 1, "cy": 2}]},
    )
    assert "Found 1 visible element(s)" in obs and '"selectedText":"No"' in obs and '"value":"0"' in obs
    assert "cx" not in obs  # noisy coordinates are dropped from the structured preview
    big = format_app_tool_observation("x" * 900, {"text": "y" * 5000})
    assert len(big) <= 1200 and big.endswith("…")

    class _ObservationToolkit(_DummyToolkit):
        def list_tools(self) -> list[Any]:
            return [
                _NullableTimeoutSpec(name="locate_elements", timeout_ms=5000),
                _NullableTimeoutSpec(name="get_page_text", timeout_ms=5000),
            ]

        async def call(self, tool_name: str, args: dict[str, Any], device: Any = None) -> ToolResult:
            del args, device
            if tool_name == "locate_elements":
                return ToolResult(
                    ok=True, summary="Found 1 visible element(s)",
                    data={"count": 1, "elements": [{"tag": "select", "text": "Empty Rows", "fx": 465, "fy": 483, "value": "0", "selectedText": "No"}]},
                )
            return ToolResult(
                ok=True, summary="20 char(s), 1 control(s)",
                data={"text": "Orders Report page body", "controls": [{"tag": "select", "id": "status", "value": "specified", "selectedText": "Specified"}]},
            )

    ex = CompositeMobileExecutor(
        device=_DummyDevice(),  # type: ignore[arg-type]
        toolkit=_ObservationToolkit(),  # type: ignore[arg-type]
        settle_after_action=False,
    )
    res = asyncio.run(ex.execute(ActionCommand(verb="app_tool", args={"name": "locate_elements", "params": {}}, raw="app_tool locate_elements"), frame=None))
    assert res.ok is True
    assert "Empty Rows" in ex.last_action_feedback and "selectedText" in ex.last_action_feedback and "No" in ex.last_action_feedback
    res2 = asyncio.run(ex.execute(ActionCommand(verb="app_tool", args={"name": "get_page_text", "params": {}}, raw="app_tool get_page_text"), frame=None))
    assert res2.ok is True
    assert "Orders Report page body" in ex.last_action_feedback and "Specified" in ex.last_action_feedback
    assert len(ex.last_action_feedback) <= 1200
