"""Pure zero-mock tests for splitter cache hash folding plugin hints and setupTools."""

from __future__ import annotations

from skydive_ext.engine.splitter import SplitMeta, bind_setup_tool_args, compute_split_cache_key
from skydive_ext.tools.protocol import ToolSpec


def test_cache_key_folds_splitter_hints_and_setup_tools_order_independently() -> None:
    nav_a = ToolSpec(name="navigate", description="Open URL", is_setup_tool=True, meta_arg_bindings={"url": "target_url"})
    nav_b = ToolSpec(name="set_headers", description="Inject headers", is_setup_tool=True)

    k1 = compute_split_cache_key("Open example", "deepseek-chat", splitter_hints=["h1", "h2"], setup_tools=[nav_a, nav_b])
    k2 = compute_split_cache_key("Open example", "deepseek-chat", splitter_hints=["h2", "h1"], setup_tools=[nav_b, nav_a])
    k_hint_diff = compute_split_cache_key("Open example", "deepseek-chat", splitter_hints=["h1", "h3"], setup_tools=[nav_a, nav_b])
    k_tool_diff = compute_split_cache_key("Open example", "deepseek-chat", splitter_hints=["h1", "h2"], setup_tools=[nav_a])
    nav_rebound = ToolSpec(name="navigate", description="Open URL", is_setup_tool=True, meta_arg_bindings={"url": "other_url"})
    k_bind_diff = compute_split_cache_key("Open example", "deepseek-chat", splitter_hints=["h1", "h2"], setup_tools=[nav_rebound, nav_b])

    assert k1 == k2
    assert k1 != k_hint_diff
    assert k1 != k_tool_diff
    assert k1 != k_bind_diff


def test_bind_setup_tool_args_resolves_target_url() -> None:
    nav = ToolSpec(name="navigate", description="Open URL", is_setup_tool=True, meta_arg_bindings={"url": "target_url"})
    meta = SplitMeta(urls={"URL1": "https://example.org/"})
    assert bind_setup_tool_args(nav, {}, meta) == {"url": "https://example.org/"}
    assert bind_setup_tool_args(nav, {"url": "https://override.example/"}, meta) == {"url": "https://override.example/"}
