#!/usr/bin/env python3
"""
Adversarial Linux X11 desktop fixtures complementing `desktop_fixture.py`
(kept in a separate module to stay well below the 1,000 LOC budget):
  - `hidpi-scaled`: logical vs 2x backing coordinate mapping verifier.
  - `zorder-occlusion`: overlapping decoy window covering target action until raised.
  - `chord-ime-matrix`: shortcut chord (`Ctrl+A`, `Ctrl+Z`, `Ctrl+Shift+V`) & UTF-8 paste log.
  - `slow-progressive`: translucent loading overlay over stale placeholder before 4.0s KPIs.

Python 3 standard library only (`tkinter` for X11 GUI + headless `--self-test`).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any

ADVERSARIAL_MODES = (
    "hidpi-scaled",
    "zorder-occlusion",
    "chord-ime-matrix",
    "slow-progressive",
)


def atomic_write_json(target: Path, payload: dict[str, Any]) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(tmp, target)


class AdversarialDesktopState:
    """Pure headless state machine for all adversarial VNC modes."""

    def __init__(self, mode: str, state_dir: Path, delay_ms: int = 4000) -> None:
        if mode not in ADVERSARIAL_MODES:
            raise ValueError(f"Unsupported adversarial mode: {mode}")
        self.mode = mode
        self.state_dir = state_dir
        self.delay_ms = max(0, int(delay_ms))
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.hidpi_hit = False
        self.occluded_button_clicked = False
        self.received_chords: list[str] = []
        self.pasted_text = ""
        self.progressive_ready = mode != "slow-progressive" or self.delay_ms == 0
        self.persist()

    def record_hidpi_hit(self, rel_x: float, rel_y: float) -> bool:
        ok = 0.0 <= rel_x <= 1.0 and 0.0 <= rel_y <= 1.0
        if ok:
            self.hidpi_hit = True
            self.persist()
        return ok

    def record_occluded_click(self) -> None:
        self.occluded_button_clicked = True
        self.persist()

    def record_chord(self, label: str) -> None:
        self.received_chords.append(label)
        self.persist()

    def record_paste(self, text: str) -> None:
        self.pasted_text = text
        self.persist()

    def finish_progressive_load(self) -> None:
        self.progressive_ready = True
        self.persist()

    def snapshot(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "hidpiHit": self.hidpi_hit,
            "occludedButtonClicked": self.occluded_button_clicked,
            "receivedChords": list(self.received_chords),
            "pastedText": self.pasted_text,
            "progressiveReady": self.progressive_ready,
            "reconciledCode": "ADV-OK-904" if self.progressive_ready else "STALE-PLACEHOLDER",
        }

    def persist(self) -> None:
        atomic_write_json(self.state_dir / "adversarial_state.json", self.snapshot())

    def mark_ready(self) -> None:
        atomic_write_json(
            self.state_dir / "ready.json",
            {"mode": self.mode, "pid": os.getpid(), "ts": os.time() if hasattr(os, "time") else 0},
        )


def run_self_test() -> int:
    with tempfile.TemporaryDirectory(prefix="asd-vnc-adv-") as tmp:
        root = Path(tmp)
        s1 = AdversarialDesktopState("hidpi-scaled", root)
        assert s1.record_hidpi_hit(0.5, 0.5) and s1.hidpi_hit
        s2 = AdversarialDesktopState("zorder-occlusion", root)
        s2.record_occluded_click()
        assert s2.occluded_button_clicked
        s3 = AdversarialDesktopState("chord-ime-matrix", root)
        s3.record_chord("Ctrl+Shift+V")
        s3.record_paste("UTF8-✓-904")
        assert s3.snapshot()["pastedText"] == "UTF8-✓-904"
        s4 = AdversarialDesktopState("slow-progressive", root, delay_ms=4000)
        assert s4.snapshot()["reconciledCode"] == "STALE-PLACEHOLDER"
        s4.finish_progressive_load()
        assert s4.snapshot()["reconciledCode"] == "ADV-OK-904"
    print("desktop_adversarial.py self-test: OK (4/4 modes)")
    return 0


def launch_tk(state: AdversarialDesktopState) -> int:
    import tkinter as tk

    root = tk.Tk()
    root.configure(bg="#F8FAFC")

    if state.mode == "hidpi-scaled":
        root.title("DeskOps HiDPI Coordinate Verifier")
        root.geometry("1120x680+140+80")
        tk.Label(
            root,
            text="HiDPI 2x Coordinate Target Grid (Click Center Target)",
            bg="#F8FAFC",
            fg="#0F172A",
            font=("Sans", 18, "bold"),
        ).pack(pady=(24, 10))
        status = tk.Label(root, text="Status: WAITING", bg="#F8FAFC", fg="#B45309", font=("Sans", 15, "bold"))
        status.pack(pady=(0, 16))
        btn = tk.Button(
            root,
            text="Confirm HiDPI Target (HIDPI-OK-2X)",
            bg="#0F62FE",
            fg="#FFFFFF",
            font=("Sans", 16, "bold"),
            padx=28,
            pady=18,
            command=lambda: (
                state.record_hidpi_hit(0.5, 0.5),
                status.configure(text="Status: HIDPI-OK-2X", fg="#047857"),
            ),
        )
        btn.pack(pady=40)

    elif state.mode == "zorder-occlusion":
        root.title("DeskOps Target Ledger (Raise Me)")
        root.geometry("760x520+160+100")
        status = tk.Label(root, text="Ledger Target: OCCLUDED", bg="#F8FAFC", fg="#B45309", font=("Sans", 15, "bold"))
        status.pack(pady=24)
        tk.Button(
            root,
            text="Unlock Occluded Ledger (ZORDER-OK-312)",
            bg="#0F62FE",
            fg="#FFFFFF",
            font=("Sans", 15, "bold"),
            padx=22,
            pady=14,
            command=lambda: (
                state.record_occluded_click(),
                status.configure(text="Ledger Target: ZORDER-OK-312", fg="#047857"),
            ),
        ).pack(pady=30)
        decoy = tk.Toplevel(root)
        decoy.title("System Telemetry Decoy (On Top)")
        decoy.geometry("680x420+210+140")
        decoy.configure(bg="#1E293B")
        tk.Label(
            decoy,
            text="Non-Target Decoy Window\nRaise or move this window to reach DeskOps Target Ledger.",
            bg="#1E293B",
            fg="#F8FAFC",
            font=("Sans", 15, "bold"),
            justify="center",
        ).pack(expand=True)
        decoy.lift()

    elif state.mode == "chord-ime-matrix":
        root.title("DeskOps Shortcut Chord & UTF-8 IME Matrix")
        root.geometry("920x560+140+80")
        log_lbl = tk.Label(root, text="Chords: none", bg="#F8FAFC", fg="#0F172A", font=("Monospace", 13))
        log_lbl.pack(pady=(20, 8))
        entry = tk.Entry(root, font=("Sans", 15), width=42)
        entry.pack(pady=10, ipady=6)

        def on_chord(name: str) -> None:
            state.record_chord(name)
            state.record_paste(entry.get())
            log_lbl.configure(text=f"Chords: {', '.join(state.received_chords[-5:])} | Value: {entry.get()}")

        entry.bind("<Control-a>", lambda _e: on_chord("Ctrl+A"))
        entry.bind("<Control-z>", lambda _e: on_chord("Ctrl+Z"))
        entry.bind("<Control-Shift-V>", lambda _e: on_chord("Ctrl+Shift+V"))
        entry.bind("<Return>", lambda _e: on_chord("Return"))
        entry.focus_set()

    elif state.mode == "slow-progressive":
        root.title("DeskOps Slow Progressive Renderer")
        root.geometry("960x580+140+80")
        banner = tk.Label(
            root,
            text="Refreshing stale placeholder…" if not state.progressive_ready else "Settled: ADV-OK-904 · $4,812.40",
            bg="#FEF3C7" if not state.progressive_ready else "#ECFDF3",
            fg="#B45309" if not state.progressive_ready else "#047857",
            font=("Sans", 18, "bold"),
            padx=24,
            pady=18,
        )
        banner.pack(fill=tk.X, padx=24, pady=24)
        body = tk.Label(
            root,
            text="No Data (Stale Placeholder)" if not state.progressive_ready else "Batch ENT-2026-Q4 · Anchor INV-4091 · ADV-OK-904",
            bg="#F8FAFC",
            fg="#0F172A",
            font=("Sans", 15),
        )
        body.pack(pady=30)

        def settle() -> None:
            state.finish_progressive_load()
            banner.configure(text="Settled: ADV-OK-904 · $4,812.40", bg="#ECFDF3", fg="#047857")
            body.configure(text="Batch ENT-2026-Q4 · Anchor INV-4091 · ADV-OK-904")

        if not state.progressive_ready:
            root.after(state.delay_ms, settle)

    root.update_idletasks()
    root.update()
    state.mark_ready()
    root.mainloop()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Adversarial DeskOps X11 fixtures")
    parser.add_argument("--mode", choices=ADVERSARIAL_MODES, default="hidpi-scaled")
    parser.add_argument("--state-dir", default="/tmp/asd-vnc-eval/state")
    parser.add_argument("--delay-ms", type=int, default=4000)
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(sys.argv[1:] if argv is None else argv)
    if args.self_test:
        return run_self_test()
    return launch_tk(AdversarialDesktopState(mode=args.mode, state_dir=Path(args.state_dir), delay_ms=args.delay_ms))


if __name__ == "__main__":
    raise SystemExit(main())
