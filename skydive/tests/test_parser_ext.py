"""Upstream DSML/hotkey parser compatibility for the mobile parser wrapper."""

from __future__ import annotations

import pytest
from skydive_agent.actions.parser import LineActionParser

from skydive_ext.engine.parser_ext import MobileLineActionParser, parse_mobile_action_line


def _invoke(verb: str, **params: object) -> str:
    fields = "".join(
        f'<｜｜DSML｜｜ parameter name="{key}" string="false">{value}</｜｜DSML｜｜ parameter>\n'
        for key, value in params.items()
    )
    return f'<｜｜DSML｜｜ invoke name="{verb}">\n{fields}</｜｜DSML｜｜ invoke>'


def _streamed(parser_cls, *chunks: str) -> list[str]:
    parser = parser_cls()
    commands = [cmd for chunk in chunks for cmd in parser.feed(chunk)] + parser.flush()
    assert parser.flush() == []
    return [cmd.raw for cmd in commands]


@pytest.mark.parametrize("bars", ["｜｜", "||", "｜", "|"])
@pytest.mark.parametrize("wrapped", [True, False])
def test_dsml_streaming_click_matches_upstream(bars: str, wrapped: bool) -> None:
    raw = _invoke("click", X=1010, Y=430) + "\n</｜｜DSML｜｜ calls>"
    if wrapped:
        raw = "<｜｜DSML｜｜ calls>\n" + raw
    raw = raw.replace("｜｜", bars)
    assert _streamed(MobileLineActionParser, raw) == _streamed(LineActionParser, raw) == ["click 1010 430"]
    assert _streamed(MobileLineActionParser, *raw) == ["click 1010 430"]


def test_compact_calls_keep_parameters_separate() -> None:
    raw = (_invoke("click", y=430, x=1010) + _invoke("type", text="a || b ｜｜ c")).replace("\n", "")
    assert _streamed(MobileLineActionParser, raw) == ["click 1010 430", 'type "a || b ｜｜ c"']
    cmd = parse_mobile_action_line(_invoke("click", x=1010, y=430).replace("\n", ""))
    assert cmd is not None and cmd.args == {"x": 1010, "y": 430}


def test_mixed_commands_and_legacy_inline_form() -> None:
    assert _streamed(MobileLineActionParser, _invoke("click", x=18, y=23), "\npress enter\n") == [
        "click 18 23",
        "press enter",
    ]
    assert _streamed(MobileLineActionParser, '<||DSML|| invoke name="click" 18 23</||DSML|| parameter>') == [
        "click 18 23"
    ]
    text = 'type "a || b <｜｜DSML｜｜ calls> c"'
    assert _streamed(MobileLineActionParser, text) == [text]


def test_no_early_or_duplicate_action_and_incomplete_block() -> None:
    parser = MobileLineActionParser()
    body, closing = _invoke("type", text="hello").rsplit("\n", 1)
    assert parser.feed(body + "\n") == []
    assert [cmd.raw for cmd in parser.feed(closing + "\n")] == ['type "hello"']
    assert parser.flush() == []
    assert _streamed(MobileLineActionParser, _invoke("click", x=1, y=2, X=3)) == []

    truncated = _invoke("click", x=18).rsplit("\n", 1)[0]
    assert _streamed(MobileLineActionParser, truncated, "\n", _invoke("click", y=34)) == []
    assert _streamed(MobileLineActionParser, truncated, "\n", _invoke("move", x=30, y=40)) == ["move 30 40"]


def test_dsml_named_parameters_and_variants_share_stream() -> None:
    raw = "\n".join([
        _invoke("click", x=1, y=2, button="right"),
        _invoke("wait", duration="0.25s"),
        "scroll 1,2 -30",
        _invoke("mouse_up", x=3, y=4),
        '{"action":"move","parameters":{"x":5,"y":6}}',
    ])
    parser = MobileLineActionParser()
    out = [cmd for char in raw for cmd in parser.feed(char)] + parser.flush()
    assert [(cmd.verb, cmd.args) for cmd in out] == [
        ("click", {"x": 1, "y": 2, "button": "right"}),
        ("wait", {"ms": 250}),
        ("scroll", {"x": 1, "y": 2, "dx": 0, "dy": -30}),
        ("mouse_up", {"x": 3, "y": 4}),
        ("move", {"x": 5, "y": 6}),
    ]
    assert _streamed(MobileLineActionParser, _invoke("click", x="1,2", y="3")) == []


@pytest.mark.parametrize(
    ("line", "expected_keys"),
    [
        ("hotkey ctrl+shift+`", ["ctrl", "shift", "`"]),
        ("hotkey ctrl+`", ["ctrl", "`"]),
        ("`hotkey ctrl+shift+``", ["ctrl", "shift", "`"]),
    ],
)
def test_hotkey_literal_trailing_backtick_survives(line: str, expected_keys: list[str]) -> None:
    cmd = parse_mobile_action_line(line)
    assert cmd is not None and cmd.verb == "hotkey" and cmd.args["keys"] == expected_keys


def test_markdown_wrapper_list_prefix_and_wait_units() -> None:
    wrapped = parse_mobile_action_line("`click 100 200`")
    assert wrapped is not None and wrapped.verb == "click" and wrapped.args == {"x": 100, "y": 200}
    bullet = parse_mobile_action_line("- click 100 200")
    assert bullet is not None and bullet.args == {"x": 100, "y": 200}
    assert parse_mobile_action_line("wait 500ms").args == {"ms": 500}
    assert parse_mobile_action_line("wait 1.5s").args == {"ms": 1500}
    assert parse_mobile_action_line("wait soon") is None
    clamped = parse_mobile_action_line("wait 1.5s", max_wait_ms=300)
    assert clamped is not None and clamped.args == {"ms": 300}


def test_install_upstream_guards_preserves_mobile_and_dsml_parsing() -> None:
    from skydive_agent.actions import parser as upstream_parser

    from skydive_ext.engine.llm_hooks import install_upstream_guards

    install_upstream_guards()
    cmd = upstream_parser.parse_action_line("app_tool enter_pin custom_pin=004200 count=3")
    assert cmd is not None and cmd.verb == "app_tool" and cmd.args["params"]["custom_pin"] == "004200"
    dsml = upstream_parser.parse_action_line(_invoke("click", x=7, y=9))
    assert dsml is not None and dsml.verb == "click" and dsml.args == {"x": 7, "y": 9}


def test_dsml_streaming_keeps_mobile_parser_context() -> None:
    parser = MobileLineActionParser(global_urls={"URL1": "https://example.org/landing"})
    out = [cmd for cmd in parser.feed(_invoke("open_url", text="URL1"))] + parser.flush()
    assert len(out) == 1 and out[0].verb == "open_url"
    assert out[0].args["text"] == "https://example.org/landing" and out[0].args["placeholder"] == "URL1"


def test_click_button_forms_and_inline_comments() -> None:
    assert parse_mobile_action_line("click 100,200 right").args == {"x": 100, "y": 200, "button": "right"}
    assert parse_mobile_action_line("click 100 200 button=right").args == {"x": 100, "y": 200, "button": "right"}
    assert parse_mobile_action_line("click (1, 2) # right").args == {"x": 1, "y": 2}
    assert parse_mobile_action_line("scroll 1,2 -30 # test").args == {"x": 1, "y": 2, "dx": 0, "dy": -30}


def test_multiline_quoted_type_streaming_escapes_and_unclosed_eof() -> None:
    dbl = 'type "line1\nline2\nline3"\nclick 10 20\n'
    p = MobileLineActionParser()
    assert p.feed('type "line1\n') == []
    res = p.feed('line2"\n')
    assert [(c.verb, c.args, c.raw) for c in res] == [("type", {"text": "line1\nline2"}, 'type "line1\nline2"')]
    assert p.flush() == []

    streamed = _streamed(MobileLineActionParser, *dbl)
    assert len(streamed) == 2 and streamed[1] == "click 10 20"
    p2 = MobileLineActionParser()
    cmds = [cmd for ch in dbl for cmd in p2.feed(ch)] + p2.flush()
    assert [(c.verb, c.args) for c in cmds] == [
        ("type", {"text": "line1\nline2\nline3"}),
        ("click", {"x": 10, "y": 20}),
    ]

    p3 = MobileLineActionParser()
    cmds3 = [cmd for ch in 'type \'a\n"b"\\\\\'\n' for cmd in p3.feed(ch)] + p3.flush()
    assert cmds3[0].args == {"text": 'a\n"b"\\'}

    p4 = MobileLineActionParser()
    cmds4 = [cmd for ch in 'type "say \\"hi\\"\nnext"\n' for cmd in p4.feed(ch)] + p4.flush()
    assert cmds4[0].args == {"text": 'say "hi"\nnext'}

    p5 = MobileLineActionParser()
    assert p5.feed('type "unclosed\nline2') == []
    eof_cmds = p5.flush()
    assert len(eof_cmds) == 1 and eof_cmds[0].verb == "type"
    assert eof_cmds[0].args == {"text": "unclosed\nline2"}
