"""Open-source Python extension layer for MiG-NJU/MiniSkydive targeting OSP v1 devices."""

from __future__ import annotations

import sys
import types
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from skydive_ext.extensions import (
    SkydiveExtensionPack,
    get_active_extension,
    run_cli,
    set_active_extension,
    use_extension,
)

__all__ = [
    "SkydiveExtensionPack",
    "__version__",
    "get_active_extension",
    "install_lightweight_audio_shim",
    "run_cli",
    "set_active_extension",
    "use_extension",
]
__version__ = "0.1.1"

_UPSTREAM_SRC = Path(__file__).resolve().parents[1] / "upstream" / "src"
if _UPSTREAM_SRC.is_dir() and str(_UPSTREAM_SRC) not in sys.path:
    try:
        import skydive_agent  # noqa: F401
    except ImportError:
        sys.path.insert(0, str(_UPSTREAM_SRC))


def install_lightweight_audio_shim() -> None:
    """Prevent upstream `skydive_agent.audio.__init__` from eagerly importing numpy/starlette."""
    if "skydive_agent.audio" in sys.modules:
        return
    try:
        import skydive_agent
    except ImportError:
        return
    pkg_file = getattr(skydive_agent, "__file__", None)
    if not pkg_file or not (audio_dir := Path(pkg_file).resolve().parent / "audio").is_dir():
        return

    @dataclass(frozen=True)
    class ASREvent:
        text: str
        is_final: bool = True
        elapsed_ms: float = 0.0

    @runtime_checkable
    class FastASR(Protocol):
        name: str

        async def transcribe(self, pcm: bytes, rate: int) -> ASREvent: ...

    class MockASR:
        def __init__(self, text: str = "Ready") -> None:
            self.text, self.name, self.calls = text, "mock", 0

        async def transcribe(self, pcm: bytes, rate: int) -> ASREvent:
            self.calls += 1
            return ASREvent(text=self.text, is_final=True, elapsed_ms=1.0)

    def make_asr(cfg: Any) -> FastASR:
        mode = str(getattr(cfg, "mode", "mock") or "mock").strip().lower()
        if mode == "mock":
            return MockASR()
        raise RuntimeError(f"ASR mode {mode!r} requires optional desktop audio dependencies")

    audio_pkg = types.ModuleType("skydive_agent.audio")
    audio_pkg.__path__, audio_pkg.__package__ = [str(audio_dir)], "skydive_agent.audio"
    asr_mod = types.ModuleType("skydive_agent.audio.asr")
    asr_mod.__package__ = "skydive_agent.audio"
    for name, obj in (
        ("ASREvent", ASREvent),
        ("FastASR", FastASR),
        ("MockASR", MockASR),
        ("make_asr", make_asr),
    ):
        setattr(asr_mod, name, obj)
        setattr(audio_pkg, name, obj)
    audio_pkg.asr = asr_mod  # type: ignore[attr-defined]
    sys.modules["skydive_agent.audio"] = audio_pkg
    sys.modules["skydive_agent.audio.asr"] = asr_mod


install_lightweight_audio_shim()
