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
