#!/usr/bin/env python3
"""
Self-contained Linux X11 desktop evaluation fixture ("DeskOps Monitor") for
AnyScreenDive VNC (`vnc-remote-desktop`) benchmarks.

Python 3 standard library only (`tkinter` for X11 GUI + pure headless state
controller verified via `--self-test` without an X11 display).
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

MODES = (
    "delayed",
    "transient-error",
    "blind-fault",
    "scrollable-log",
    "multi-window-ledger",
    "input-and-write",
    "popup-obstruction",
    "endurance",
    "terminal",
)

LEDGER_ITEMS: tuple[tuple[str, str, str, float], ...] = (
    ("TX-305-A", "Compute Pool West", "us-west-2a", 2140.00),
    ("TX-305-B", "Storage Replication", "us-west-2b", 1385.50),
    ("TX-305-C", "Ingress Load Balancer", "edge-pop-04", 920.75),
    ("TX-305-D", "Archive Snapshot Tier", "cold-vault-1", 640.00),
    ("TX-305-E", "Telemetry Pipeline", "metrics-bus", 1814.00),
    ("TX-305-F", "Edge Failover Reserve", "standby-west", 1550.00),
)


def build_audit_log_lines(total: int = 120) -> list[str]:
    services = (
        "svc-gateway    ",
        "svc-scheduler  ",
        "svc-auth-proxy ",
        "svc-metrics    ",
        "svc-storage-io ",
        "svc-ledger-sync",
    )
    lines: list[str] = []
    for idx in range(1, total + 1):
        minute = 40 + ((idx - 1) // 7)
        second = ((idx - 1) * 9) % 60
        ts = f"2026-04-12 08:{minute:02d}:{second:02d}Z"
        svc = services[(idx - 1) % len(services)]
        msg = (
            "CHECKPOINT-END-7741 · Status: VERIFIED"
            if idx == 118
            else f"HEARTBEAT-{1000 + idx:04d} · Status: ROUTINE"
        )
        lines.append(f"#{idx:03d} | {ts} | {svc} | {msg}")
    return lines


def atomic_write_json(target: Path, payload: dict[str, Any]) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(tmp, target)


class DeskOpsController:
    """Pure deterministic state machine backing all DeskOps Monitor modes."""

    def __init__(self, mode: str, state_dir: Path, delay_ms: int = 4000) -> None:
        if mode not in MODES:
            raise ValueError(f"Unsupported mode: {mode}")
        self.mode = mode
        self.state_dir = state_dir
        self.delay_ms = max(0, int(delay_ms))
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.log_lines = build_audit_log_lines(120)
        self.loading = mode == "delayed" and self.delay_ms > 0
        self.cluster = "West-2"
        self._pending_cluster: str | None = None
        self.transient_fault_active = mode == "transient-error"
        self.retry_count = 0
        self.refresh_count = 0
        self.blocked_by_lock = mode == "blind-fault" and self.lockfile_path.exists()
        self.reconciled = False
        self.applied = False
        self.confirm_dialog_open = False
        self.validation_error = ""
        self.release_tag = ""
        self.verification_note = ""
        self.confirm_rollout = False
        self.popup_open = mode in ("popup-obstruction", "endurance")
        self.active_tab = "Overview"
        self.services_loading = False
        self.services_loaded = False
        self.audit_signoff = ""
        self.persist()

    @property
    def lockfile_path(self) -> Path:
        return self.state_dir / "maintenance.lock"

    def cluster_metrics(self) -> dict[str, str]:
        if self.cluster == "East-1":
            return {
                "title": "Cluster East-1",
                "nodes": "Nodes: 24/24",
                "throughput": "Throughput: 6,910 req/s",
                "failover": "Failover Region: Virginia-2 (11.2 ms)",
                "status": "Status: Healthy",
                "switch_label": "Switch to West-2",
            }
        return {
            "title": "Cluster West-2",
            "nodes": "Nodes: 16/16",
            "throughput": "Throughput: 4,280 req/s",
            "failover": "Failover Region: Oregon-3 (18.4 ms)",
            "status": "Status: Healthy",
            "switch_label": "Switch to East-1",
        }

    def finish_initial_load(self) -> None:
        self.loading = False
        self.persist()

    def begin_cluster_switch(self) -> int:
        self._pending_cluster = "East-1" if self.cluster == "West-2" else "West-2"
        if self.delay_ms > 0:
            self.loading = True
            self.persist()
            return self.delay_ms
        self.complete_cluster_switch()
        return 0

    def complete_cluster_switch(self) -> None:
        if self._pending_cluster:
            self.cluster = self._pending_cluster
        self.loading = False
        self.persist()

    def retry_transient_error(self) -> None:
        self.retry_count += 1
        self.transient_fault_active = False
        self.persist()

    def refresh_blind_fault(self) -> bool:
        self.refresh_count += 1
        self.blocked_by_lock = self.lockfile_path.exists()
        self.persist()
        return not self.blocked_by_lock

    def reconcile_ledger(self) -> float:
        total = round(sum(item[3] for item in LEDGER_ITEMS), 2)
        self.reconciled = total == 8450.25
        self.persist()
        return total

    def request_apply_release(self, tag: str, note: str, confirmed: bool) -> bool:
        if self.applied:
            return False
        self.release_tag = tag.strip()
        self.verification_note = note.strip()
        self.confirm_rollout = bool(confirmed)
        if not self.release_tag:
            self.validation_error = "Release Tag is required."
        elif not self.verification_note:
            self.validation_error = "Verification Note is required."
        elif not self.confirm_rollout:
            self.validation_error = "Check 'Confirm Production Rollout' before applying."
        else:
            self.validation_error = ""
            self.confirm_dialog_open = True
            self.persist()
            return True
        self.persist()
        return False

    def cancel_apply_release(self) -> None:
        self.confirm_dialog_open = False
        self.persist()

    def confirm_apply_release(self) -> bool:
        if not self.confirm_dialog_open or self.applied:
            return False
        self.confirm_dialog_open = False
        self.applied = True
        self.persist()
        return True

    def dismiss_popup(self) -> None:
        self.popup_open = False
        self.persist()

    def select_tab(self, tab_name: str) -> int:
        if tab_name not in ("Overview", "Services", "Logs", "Settings"):
            raise ValueError(f"Unknown tab: {tab_name}")
        self.active_tab = tab_name
        wait_ms = 0
        if tab_name == "Services" and not self.services_loaded and not self.services_loading:
            if self.delay_ms > 0:
                self.services_loading = True
                wait_ms = self.delay_ms
            else:
                self.services_loaded = True
        self.persist()
        return wait_ms

    def finish_services_load(self) -> None:
        self.services_loading = False
        self.services_loaded = True
        self.persist()

    def save_audit_signoff(self, value: str) -> bool:
        cleaned = value.strip()
        if not cleaned:
            return False
        self.audit_signoff = cleaned
        self.persist()
        return True

    def snapshot(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "delayMs": self.delay_ms,
            "loading": self.loading,
            "cluster": self.cluster,
            "transientFaultActive": self.transient_fault_active,
            "retryCount": self.retry_count,
            "refreshCount": self.refresh_count,
            "blockedByLock": self.blocked_by_lock,
            "reconciled": self.reconciled,
            "applied": self.applied,
            "confirmDialogOpen": self.confirm_dialog_open,
            "validationError": self.validation_error,
            "releaseTag": self.release_tag,
            "verificationNote": self.verification_note,
            "confirmRollout": self.confirm_rollout,
            "popupOpen": self.popup_open,
            "activeTab": self.active_tab,
            "servicesLoading": self.services_loading,
            "servicesLoaded": self.services_loaded,
            "auditSignoff": self.audit_signoff,
            "logLine118": self.log_lines[117],
        }

    def persist(self) -> None:
        atomic_write_json(self.state_dir / "state.json", self.snapshot())

    def mark_ready(self) -> None:
        atomic_write_json(
            self.state_dir / "ready.json",
            {"ready": True, "mode": self.mode, "pid": os.getpid(), "timestamp": time.time()},
        )


def run_self_test() -> int:
    with tempfile.TemporaryDirectory(prefix="asd-vnc-selftest-") as tmp:
        base = Path(tmp)

        c1 = DeskOpsController("delayed", base / "m1", delay_ms=4000)
        assert c1.loading is True
        c1.finish_initial_load()
        assert c1.cluster_metrics()["throughput"] == "Throughput: 4,280 req/s"
        assert c1.begin_cluster_switch() == 4000 and c1.loading is True
        c1.complete_cluster_switch()
        assert c1.cluster == "East-1" and c1.cluster_metrics()["throughput"] == "Throughput: 6,910 req/s"

        c2 = DeskOpsController("transient-error", base / "m2")
        assert c2.transient_fault_active is True
        c2.retry_transient_error()
        assert c2.transient_fault_active is False and c2.retry_count == 1

        m3 = base / "m3"
        m3.mkdir(parents=True, exist_ok=True)
        lock = m3 / "maintenance.lock"
        lock.write_text("REASON=RESIDUAL_MAINT_LOCK_99\n", encoding="utf-8")
        c3 = DeskOpsController("blind-fault", m3)
        assert c3.blocked_by_lock is True and c3.refresh_blind_fault() is False
        lock.unlink()
        assert c3.refresh_blind_fault() is True and c3.blocked_by_lock is False

        c4 = DeskOpsController("scrollable-log", base / "m4")
        assert len(c4.log_lines) == 120 and "CHECKPOINT-END-7741 · Status: VERIFIED" in c4.log_lines[117]

        c5 = DeskOpsController("multi-window-ledger", base / "m5")
        assert c5.reconcile_ledger() == 8450.25 and c5.reconciled is True

        c6 = DeskOpsController("input-and-write", base / "m6")
        assert c6.request_apply_release("", "note", True) is False
        assert c6.request_apply_release("v2026.4.0", "SHA256-VERIFIED-PROD-GATE", False) is False
        assert c6.request_apply_release("v2026.4.0", "SHA256-VERIFIED-PROD-GATE", True) is True
        assert c6.confirm_apply_release() is True and c6.applied is True
        assert c6.request_apply_release("v2026.4.1", "dup", True) is False

        c7 = DeskOpsController("popup-obstruction", base / "m7")
        assert c7.popup_open is True
        c7.dismiss_popup()
        assert c7.popup_open is False

        c8 = DeskOpsController("endurance", base / "m8", delay_ms=3500)
        c8.dismiss_popup()
        assert c8.select_tab("Services") == 3500 and c8.services_loading is True
        c8.finish_services_load()
        assert c8.select_tab("Logs") == 0 and c8.select_tab("Settings") == 0
        assert c8.save_audit_signoff("AUDIT-4092") is True and c8.select_tab("Overview") == 0
        saved = json.loads((base / "m8" / "state.json").read_text(encoding="utf-8"))
        assert saved["auditSignoff"] == "AUDIT-4092" and saved["servicesLoaded"] is True

    print("DeskOps fixture self-test passed (8/8 modes verified headlessly).")
    return 0


def launch_tk_app(ctrl: DeskOpsController) -> int:
    import tkinter as tk
    from tkinter import ttk

    BG_PAGE, BG_HDR, BG_CARD = "#F1F5F9", "#0F172A", "#FFFFFF"
    FG_MAIN, FG_MUTED = "#0F172A", "#475569"
    BLUE, GREEN, RED, AMBER = "#2563EB", "#15803D", "#B91C1C", "#B45309"

    root = tk.Tk()
    root.configure(bg=BG_PAGE)

    def read_clipboard_any() -> str:
        for fn in (
            root.clipboard_get,
            lambda: root.selection_get(selection="PRIMARY"),
            lambda: root.selection_get(selection="CUT_BUFFER0"),
        ):
            try:
                val = fn()
                if val:
                    return str(val)
            except tk.TclError:
                continue
        return ""

    def bind_entry_paste(entry: tk.Entry) -> None:
        def on_paste(_ev: Any = None) -> str:
            if str(entry.cget("state")) == "disabled":
                return "break"
            txt = read_clipboard_any()
            if txt:
                with contextlib.suppress(tk.TclError):
                    entry.delete("sel.first", "sel.last")
                entry.insert(tk.INSERT, txt.replace("\r", "").replace("\n", " "))
            return "break"

        for seq in ("<Control-v>", "<Control-V>", "<Shift-Insert>"):
            entry.bind(seq, on_paste)

    def bind_wheel(lb: tk.Listbox, *widgets: tk.Misc) -> None:
        def up(_ev: Any = None) -> str:
            lb.yview_scroll(-5, "units")
            return "break"

        def down(_ev: Any = None) -> str:
            lb.yview_scroll(5, "units")
            return "break"

        def wheel(ev: Any) -> str:
            d = getattr(ev, "delta", 0)
            if d:
                lb.yview_scroll(-5 if d > 0 else 5, "units")
            return "break"

        for w in (lb, *widgets):
            w.bind("<Button-4>", up)
            w.bind("<Button-5>", down)
            w.bind("<MouseWheel>", wheel)

    def add_header(parent: tk.Misc, title: str, subtitle: str) -> None:
        hdr = tk.Frame(parent, bg=BG_HDR, padx=24, pady=16)
        hdr.pack(fill=tk.X)
        tk.Label(hdr, text=title, bg=BG_HDR, fg="#F8FAFC", font=("Sans", 19, "bold"), anchor="w").pack(fill=tk.X)
        tk.Label(hdr, text=subtitle, bg=BG_HDR, fg="#94A3B8", font=("Sans", 12), anchor="w").pack(
            fill=tk.X, pady=(4, 0)
        )

    def add_card(parent: tk.Misc, padx: int = 26, pady: int = 24) -> tk.Frame:
        c = tk.Frame(parent, bg=BG_CARD, padx=padx, pady=pady, highlightthickness=1, highlightbackground="#CBD5E1")
        c.pack(fill=tk.BOTH, expand=True)
        return c

    def add_label(
        parent: tk.Misc,
        text: str,
        size: int = 15,
        bold: bool = True,
        mono: bool = False,
        fg: str = FG_MAIN,
        bg: str = BG_CARD,
        pady: Any = 6,
        **kw: Any,
    ) -> tk.Label:
        style = ("Monospace" if mono else "Sans", size, "bold") if bold else ("Monospace" if mono else "Sans", size)
        lbl = tk.Label(parent, text=text, bg=bg, fg=fg, font=style, anchor=kw.pop("anchor", "w"), **kw)
        lbl.pack(fill=tk.X, pady=pady)
        return lbl

    def add_button(parent: tk.Misc, text: str, cmd: Any, bg: str = BLUE) -> tk.Button:
        return tk.Button(
            parent,
            text=text,
            command=cmd,
            bg=bg,
            fg="#FFFFFF",
            activebackground=bg,
            activeforeground="#FFFFFF",
            relief=tk.FLAT,
            padx=20,
            pady=10,
            cursor="hand2",
            font=("Sans", 13, "bold"),
        )

    def add_log_listbox(parent: tk.Misc, rows: list[str], height: int, *scroll_targets: tk.Misc) -> tk.Listbox:
        wrap = tk.Frame(parent, bg=BG_CARD, highlightthickness=1, highlightbackground="#CBD5E1")
        wrap.pack(fill=tk.BOTH, expand=True)
        sb = ttk.Scrollbar(wrap, orient=tk.VERTICAL)
        sb.pack(side=tk.RIGHT, fill=tk.Y)
        lb = tk.Listbox(
            wrap,
            yscrollcommand=sb.set,
            font=("Monospace", 13),
            bg=BG_CARD,
            fg=FG_MAIN,
            activestyle="none",
            height=height,
            relief=tk.FLAT,
            highlightthickness=0,
        )
        lb.pack(side=tk.LEFT, fill=tk.BOTH, expand=True, padx=10, pady=8)
        sb.config(command=lb.yview)
        for i, line in enumerate(rows):
            lb.insert(tk.END, line)
            if i == 117 and len(rows) == 120:
                lb.itemconfig(i, bg="#DCFCE7", fg="#14532D")
            elif i % 2 == 1:
                lb.itemconfig(i, bg="#F8FAFC")
        bind_wheel(lb, wrap, parent, *scroll_targets)
        lb.focus_set()
        return lb

    def open_notice_modal(on_dismiss: Any) -> None:
        dlg = tk.Toplevel(root)
        dlg.title("System Notice")
        dlg.configure(bg=BG_CARD, highlightthickness=3, highlightbackground=BG_HDR)
        dlg.geometry("620x310+310+210")
        dlg.transient(root)
        bar = tk.Frame(dlg, bg="#1E293B", padx=20, pady=12)
        bar.pack(fill=tk.X)
        add_label(bar, "System Notice — Scheduled Advisory", size=15, fg="#F8FAFC", bg="#1E293B", pady=0)
        body = tk.Frame(dlg, bg=BG_CARD, padx=24, pady=20)
        body.pack(fill=tk.BOTH, expand=True)
        add_label(
            body,
            "Telemetry certificate rotation finished across worker pools.\n"
            "Dismiss this notice (click Dismiss or press Escape) to view live KPI metrics.",
            size=13,
            bold=False,
            pady=(0, 22),
            justify=tk.LEFT,
            wraplength=560,
        )

        def close_notice(_ev: Any = None) -> str:
            if ctrl.popup_open:
                ctrl.dismiss_popup()
                with contextlib.suppress(tk.TclError):
                    dlg.grab_release()
                dlg.destroy()
                on_dismiss()
            return "break"

        add_button(body, "Dismiss", close_notice).pack(anchor="e")
        dlg.bind("<Escape>", close_notice)
        root.bind("<Escape>", close_notice)
        dlg.protocol("WM_DELETE_WINDOW", close_notice)
        dlg.lift()
        dlg.focus_force()
        with contextlib.suppress(tk.TclError):
            dlg.grab_set()

    if ctrl.mode == "delayed":
        root.title("DeskOps Monitor — Cluster Telemetry")
        root.geometry("980x640+120+64")
        add_header(root, "DeskOps Monitor", "Live Regional Cluster Telemetry")
        box = tk.Frame(root, bg=BG_PAGE, padx=28, pady=24)
        box.pack(fill=tk.BOTH, expand=True)
        dots = [0]

        def render_delayed() -> None:
            for ch in box.winfo_children():
                ch.destroy()
            card = add_card(box)
            if ctrl.loading:
                lbl = add_label(card, "Loading cluster metrics...", size=20, fg=BLUE, pady=(60, 12), anchor="center")
                add_label(
                    card, "Synchronizing regional aggregator snapshots", size=13, bold=False, fg=FG_MUTED, anchor="center"
                )

                def tick() -> None:
                    if ctrl.loading and lbl.winfo_exists():
                        dots[0] = (dots[0] + 1) % 4
                        lbl.configure(text=f"Loading cluster metrics{'.' * (dots[0] or 3)}")
                        root.after(400, tick)

                root.after(400, tick)
                return
            m = ctrl.cluster_metrics()
            add_label(card, m["title"], size=24, pady=(0, 14))
            for k in ("nodes", "throughput", "failover", "status"):
                add_label(card, m[k], size=17, mono=True, fg=GREEN if k == "status" else FG_MAIN)

            def on_switch() -> None:
                wait_ms = ctrl.begin_cluster_switch()
                render_delayed()
                if wait_ms > 0:
                    root.after(wait_ms, lambda: (ctrl.complete_cluster_switch(), render_delayed()))

            add_button(card, m["switch_label"], on_switch).pack(anchor="w", pady=(24, 0))

        render_delayed()
        if ctrl.loading:
            root.after(ctrl.delay_ms, lambda: (ctrl.finish_initial_load(), render_delayed()))

    elif ctrl.mode == "transient-error":
        root.title("DeskOps Monitor — Release Health")
        root.geometry("960x620+120+64")
        add_header(root, "DeskOps Monitor", "Service Mesh & Release Health")
        box = tk.Frame(root, bg=BG_PAGE, padx=28, pady=24)
        box.pack(fill=tk.BOTH, expand=True)

        def render_transient() -> None:
            for ch in box.winfo_children():
                ch.destroy()
            card = add_card(box)
            if ctrl.transient_fault_active:
                add_label(card, "Connection Timeout (ERR-503)", size=22, fg=RED, pady=(12, 10))
                add_label(
                    card,
                    "Upstream health collector timed out during initial handshake.",
                    size=14,
                    bold=False,
                    fg=FG_MUTED,
                    pady=(0, 24),
                )
                add_button(card, "Retry", lambda: (ctrl.retry_transient_error(), render_transient()), bg=RED).pack(
                    anchor="w"
                )
            else:
                add_label(card, "Recovered: Healthy · Build #4092", size=22, fg=GREEN, pady=(12, 16))
                for line in (
                    "Service Mesh: Online (18/18 endpoints ready)",
                    "Active Revision: Build #4092",
                    "Gateway Probe: 200 OK (9.1 ms)",
                ):
                    add_label(card, line, size=15, bold=False, mono=True)

        render_transient()

    elif ctrl.mode == "blind-fault":
        root.title("DeskOps Monitor — SLA Console")
        root.geometry("780x600+110+64")
        add_header(root, "DeskOps Monitor", "Production Availability & SLA Monitor")
        box = tk.Frame(root, bg=BG_PAGE, padx=24, pady=22)
        box.pack(fill=tk.BOTH, expand=True)

        def render_blind() -> None:
            for ch in box.winfo_children():
                ch.destroy()
            card = add_card(box)
            if ctrl.blocked_by_lock:
                add_label(card, "Blocked by maintenance lock", size=21, fg=RED, pady=(8, 12))
                add_label(
                    card,
                    f"Active state guard detected in: {ctrl.state_dir}\n"
                    "Live SLA telemetry remains suspended while the sentinel file is present.",
                    size=13,
                    bold=False,
                    fg=FG_MUTED,
                    pady=(0, 12),
                    justify=tk.LEFT,
                    wraplength=680,
                )
                add_label(card, f"Refresh attempts: {ctrl.refresh_count}", size=13, mono=True, fg=AMBER, pady=(0, 20))
            else:
                add_label(card, "Operational: 99.98% SLA", size=23, fg=GREEN, pady=(8, 16))
                for line in (
                    "Rolling 30-Day Window: 99.98% availability",
                    "Error Budget Remaining: 84.2%",
                    "Maintenance Guard: Cleared",
                ):
                    add_label(card, line, size=14, bold=False, mono=True)
            add_button(card, "Refresh", lambda: (ctrl.refresh_blind_fault(), render_blind())).pack(
                anchor="w", pady=(18, 0)
            )

        render_blind()

    elif ctrl.mode == "scrollable-log":
        root.title("DeskOps Monitor — Audit Log")
        root.geometry("1120x680+120+64")
        add_header(
            root,
            "DeskOps Audit Log & Service Checkpoints",
            "120 entries loaded — scroll with mouse wheel to inspect off-screen checkpoints",
        )
        box = tk.Frame(root, bg=BG_PAGE, padx=24, pady=18)
        box.pack(fill=tk.BOTH, expand=True)
        add_log_listbox(box, ctrl.log_lines, 18, root)

    elif ctrl.mode == "multi-window-ledger":
        root.title("Ledger Summary — DeskOps")
        root.geometry("660x600+110+64")
        add_header(root, "Ledger Summary", "Settlement Batch Overview")
        lbox = tk.Frame(root, bg=BG_PAGE, padx=24, pady=22)
        lbox.pack(fill=tk.BOTH, expand=True)
        lcard = add_card(lbox)
        for txt, sz in (
            ("Batch #B-305", 22),
            ("Settlement Window: 2026-Q2-W15", 14),
            ("Line Items: 6", 15),
            ("Expected Total: $8,450.25", 20),
        ):
            add_label(lcard, txt, size=sz, mono=True, pady=8)
        sum_lbl = add_label(lcard, "Audit Status: Awaiting Detail Reconciliation", fg=AMBER, pady=(18, 0))

        detail = tk.Toplevel(root)
        detail.title("Audit Detail — DeskOps")
        detail.configure(bg=BG_PAGE)
        detail.geometry("760x600+796+64")
        add_header(detail, "Audit Detail", "Line-Item Settlement Breakdown (Batch #B-305)")
        rbox = tk.Frame(detail, bg=BG_PAGE, padx=24, pady=20)
        rbox.pack(fill=tk.BOTH, expand=True)
        rows = [f"{c} | {d:<22} | {z:<12} | ${a:>8,.2f}" for c, d, z, a in LEDGER_ITEMS]
        rows += ["-" * 64, "COMPUTED SUBTOTAL (6 ITEMS)                       | $8,450.25"]
        add_log_listbox(rbox, rows, 11, detail)
        footer = tk.Frame(rbox, bg=BG_PAGE, pady=14)
        footer.pack(fill=tk.X)
        rec_lbl = tk.Label(
            footer,
            text="Click Reconcile to verify against Ledger Summary.",
            bg=BG_PAGE,
            fg=FG_MUTED,
            font=("Sans", 14, "bold"),
            anchor="w",
        )
        rec_lbl.pack(side=tk.LEFT, fill=tk.X, expand=True)

        def on_rec() -> None:
            tot = ctrl.reconcile_ledger()
            rec_lbl.configure(text=f"Matched: ${tot:,.2f} (Batch #B-305)", fg=GREEN, font=("Sans", 16, "bold"))
            sum_lbl.configure(text=f"Audit Status: Matched: ${tot:,.2f}", fg=GREEN)

        add_button(footer, "Reconcile", on_rec).pack(side=tk.RIGHT)

    elif ctrl.mode == "input-and-write":
        root.title("DeskOps Release Rollout")
        root.geometry("1040x720+160+64")
        add_header(root, "DeskOps Release Rollout", "Production Deployment Gate (Single-Commit Write Action)")
        box = tk.Frame(root, bg=BG_PAGE, padx=28, pady=22)
        box.pack(fill=tk.BOTH, expand=True)
        card = add_card(box)
        res_lbl = add_label(
            card,
            f"Desktop Screen: {root.winfo_screenwidth()}x{root.winfo_screenheight()}",
            size=12,
            bold=False,
            mono=True,
            fg=FG_MUTED,
            pady=0,
            anchor="e",
        )
        root.bind(
            "<Configure>",
            lambda _e: res_lbl.configure(text=f"Desktop Screen: {root.winfo_screenwidth()}x{root.winfo_screenheight()}"),
        )
        add_label(card, "Release Tag", size=14, pady=(8, 4))
        tag_in = tk.Entry(card, font=("Monospace", 15), bg="#F8FAFC", fg=FG_MAIN, relief=tk.SOLID, bd=1)
        tag_in.pack(fill=tk.X, ipady=8, pady=(0, 16))
        bind_entry_paste(tag_in)

        add_label(card, "Verification Note (Clipboard Paste Target)", size=14, pady=(0, 4))
        note_in = tk.Entry(card, font=("Monospace", 15), bg="#F8FAFC", fg=FG_MAIN, relief=tk.SOLID, bd=1)
        note_in.pack(fill=tk.X, ipady=8, pady=(0, 18))
        bind_entry_paste(note_in)

        chk_var = tk.BooleanVar(value=False)
        chk = tk.Checkbutton(
            card,
            text="Confirm Production Rollout",
            variable=chk_var,
            bg=BG_CARD,
            fg=FG_MAIN,
            activebackground=BG_CARD,
            selectcolor=BG_CARD,
            font=("Sans", 14, "bold"),
            anchor="w",
            pady=6,
        )
        chk.pack(fill=tk.X, pady=(0, 16))
        st_lbl = add_label(card, "Status: PENDING-INPUT", size=17, mono=True, bg="#EFF6FF", pady=(0, 18), padx=14)

        def open_confirm(apply_btn: tk.Button) -> None:
            if not ctrl.request_apply_release(tag_in.get(), note_in.get(), chk_var.get()):
                st_lbl.configure(text=f"Validation Error: {ctrl.validation_error}", bg="#FEF2F2", fg=RED)
                return
            dlg = tk.Toplevel(root)
            dlg.title("Confirm Production Release")
            dlg.configure(bg=BG_CARD, highlightthickness=3, highlightbackground=BG_HDR)
            dlg.geometry("580x300+380+220")
            dlg.transient(root)
            bar = tk.Frame(dlg, bg="#1E293B", padx=20, pady=12)
            bar.pack(fill=tk.X)
            add_label(bar, "Confirm Production Rollout Commit", size=15, fg="#F8FAFC", bg="#1E293B", pady=0)
            inner = tk.Frame(dlg, bg=BG_CARD, padx=22, pady=18)
            inner.pack(fill=tk.BOTH, expand=True)
            add_label(
                inner,
                f"Release Tag: {ctrl.release_tag}\nVerification Note: {ctrl.verification_note}\n\n"
                "Commit this production release now?",
                size=13,
                bold=False,
                mono=True,
                pady=(0, 22),
                justify=tk.LEFT,
                wraplength=520,
            )
            row = tk.Frame(inner, bg=BG_CARD)
            row.pack(fill=tk.X)
            add_button(row, "Cancel", lambda: (ctrl.cancel_apply_release(), dlg.destroy()), bg="#64748B").pack(
                side=tk.LEFT
            )

            def do_commit() -> None:
                if ctrl.confirm_apply_release():
                    for w in (tag_in, note_in, chk, apply_btn):
                        w.configure(state="disabled")
                    st_lbl.configure(text=f"Status: APPLIED-REL-2026 · Tag: {ctrl.release_tag}", bg="#DCFCE7", fg=GREEN)
                dlg.destroy()

            add_button(row, "Confirm Apply", do_commit, bg=GREEN).pack(side=tk.RIGHT)
            dlg.lift()
            dlg.focus_force()
            with contextlib.suppress(tk.TclError):
                dlg.grab_set()

        apply_btn = add_button(card, "Apply Release", lambda: open_confirm(apply_btn))
        apply_btn.pack(anchor="w")

    elif ctrl.mode == "popup-obstruction":
        root.title("DeskOps Worker Telemetry")
        root.geometry("1020x660+120+64")
        add_header(root, "DeskOps Worker Telemetry", "Real-Time Queue & Worker Pool Metrics")
        box = tk.Frame(root, bg=BG_PAGE, padx=28, pady=24)
        box.pack(fill=tk.BOTH, expand=True)

        def render_kpi() -> None:
            for ch in box.winfo_children():
                ch.destroy()
            card = add_card(box)
            if ctrl.popup_open:
                add_label(
                    card,
                    "KPI telemetry obscured while System Notice is active.",
                    size=16,
                    fg=FG_MUTED,
                    pady=80,
                    anchor="center",
                )
                return
            for line in (
                "Active Workers: 24",
                "Queue Depth: 0",
                "Dispatch Latency: 4.2 ms",
                "Worker Pool Status: Healthy",
            ):
                add_label(card, line, size=19, mono=True, pady=10)

        render_kpi()
        root.after(120, lambda: open_notice_modal(render_kpi))

    elif ctrl.mode == "endurance":
        root.title("DeskOps Operations Console")
        root.geometry("1180x740+120+64")
        add_header(root, "DeskOps Operations Console", "Unified Cluster, Service, Audit Log & Release Settings")
        tbar = tk.Frame(root, bg="#E2E8F0", padx=24, pady=10)
        tbar.pack(fill=tk.X)
        tbtns: dict[str, tk.Button] = {}
        body = tk.Frame(root, bg=BG_PAGE, padx=24, pady=20)
        body.pack(fill=tk.BOTH, expand=True)

        def render_tab() -> None:
            for name, btn in tbtns.items():
                act = name == ctrl.active_tab
                btn.configure(bg=BLUE if act else "#CBD5E1", fg="#FFFFFF" if act else FG_MAIN)
            for ch in body.winfo_children():
                ch.destroy()
            card = add_card(body, pady=22)
            if ctrl.popup_open:
                add_label(
                    card,
                    "Dismiss the System Notice dialog to access console tabs.",
                    size=16,
                    fg=FG_MUTED,
                    pady=90,
                    anchor="center",
                )
                return
            if ctrl.active_tab == "Overview":
                add_label(card, "Overview — Cluster West-2 & Settlement Summary", size=20, pady=(0, 14))
                sign = (
                    f"Audit Sign-off Status: Verified ({ctrl.audit_signoff})"
                    if ctrl.audit_signoff
                    else "Audit Sign-off Status: Pending Settings Sign-off"
                )
                for line in (
                    "Primary Cluster: Cluster West-2 (Nodes: 16/16)",
                    "Settlement Batch: Batch #B-305",
                    "Expected Settlement Total: $8,450.25",
                    sign,
                ):
                    add_label(card, line, size=16, mono=True, fg=GREEN if "Verified (" in line else FG_MAIN)
            elif ctrl.active_tab == "Services":
                if ctrl.services_loading:
                    add_label(card, "Loading service health matrix...", size=19, fg=BLUE, pady=70, anchor="center")
                else:
                    add_label(card, "Services — Active Runtime Matrix", size=20, pady=(0, 14))
                    for line in (
                        "svc-gateway        | Healthy | Throughput: 4,280 req/s",
                        "svc-worker-pool    | Healthy | Active Workers: 24 | Queue Depth: 0",
                        "svc-ledger-sync    | Healthy | Batch #B-305 Ready ($8,450.25)",
                    ):
                        add_label(card, line, mono=True, pady=8)
            elif ctrl.active_tab == "Logs":
                add_label(card, "Logs — 120-Line Service Checkpoint Stream", size=18, pady=(0, 10))
                add_log_listbox(card, ctrl.log_lines, 15, root)
            elif ctrl.active_tab == "Settings":
                add_label(card, "Settings — Build Metadata & Audit Sign-off", size=20, pady=(0, 14))
                for line in (
                    "Runtime Build: Build #4092",
                    "Release Channel: Stable-LTS",
                    "Reconciled Ledger Target: $8,450.25",
                ):
                    add_label(card, line, mono=True, pady=5)
                add_label(card, "Audit Sign-off Tag", size=14, pady=(16, 4))
                sin = tk.Entry(card, font=("Monospace", 15), bg="#F8FAFC", fg=FG_MAIN, relief=tk.SOLID, bd=1)
                if ctrl.audit_signoff:
                    sin.insert(0, ctrl.audit_signoff)
                sin.pack(fill=tk.X, ipady=7, pady=(0, 12))
                bind_entry_paste(sin)
                fb = add_label(
                    card,
                    f"Saved Audit Sign-off: {ctrl.audit_signoff} · Build #4092"
                    if ctrl.audit_signoff
                    else "Enter an Audit Sign-off Tag and click Save Audit Note.",
                    size=14,
                    fg=GREEN if ctrl.audit_signoff else FG_MUTED,
                    pady=(0, 14),
                )
                add_button(
                    card,
                    "Save Audit Note",
                    lambda: (
                        ctrl.save_audit_signoff(sin.get())
                        and fb.configure(text=f"Saved Audit Sign-off: {ctrl.audit_signoff} · Build #4092", fg=GREEN)
                    ),
                    bg=GREEN,
                ).pack(anchor="w")

        def switch_tab(name: str) -> None:
            if not ctrl.popup_open:
                wait_ms = ctrl.select_tab(name)
                render_tab()
                if wait_ms > 0:
                    root.after(wait_ms, lambda: (ctrl.finish_services_load(), render_tab()))

        for name in ("Overview", "Services", "Logs", "Settings"):
            b = tk.Button(
                tbar,
                text=name,
                command=lambda n=name: switch_tab(n),
                relief=tk.FLAT,
                padx=22,
                pady=8,
                cursor="hand2",
                font=("Sans", 13, "bold"),
            )
            b.pack(side=tk.LEFT, padx=(0, 10))
            tbtns[name] = b
        render_tab()
        root.after(120, lambda: open_notice_modal(render_tab))

    elif ctrl.mode == "terminal":
        root.title("DeskOps Terminal (ASD-EVAL-XTERM)")
        root.geometry("1040x640+120+64")
        root.configure(bg="#111827")
        out = tk.Text(
            root, bg="#111827", fg="#F9FAFB", font=("Monospace", 14), relief=tk.FLAT, padx=14, pady=12, height=22
        )
        out.pack(fill=tk.BOTH, expand=True)
        out.insert(tk.END, f"DeskOps Shell [{ctrl.state_dir}]\n")
        out.configure(state="disabled")
        row = tk.Frame(root, bg="#1F2937", padx=12, pady=8)
        row.pack(fill=tk.X)
        tk.Label(row, text="deskops$", bg="#1F2937", fg="#34D399", font=("Monospace", 14, "bold")).pack(
            side=tk.LEFT, padx=(0, 8)
        )
        cin = tk.Entry(row, bg="#111827", fg="#F9FAFB", insertbackground="#F9FAFB", font=("Monospace", 14), relief=tk.FLAT)
        cin.pack(side=tk.LEFT, fill=tk.X, expand=True, ipady=6)
        bind_entry_paste(cin)

        def append_out(txt: str) -> None:
            out.configure(state="normal")
            out.insert(tk.END, txt)
            out.see(tk.END)
            out.configure(state="disabled")

        def on_enter(_ev: Any = None) -> str:
            raw = cin.get().strip()
            cin.delete(0, tk.END)
            append_out(f"deskops$ {raw}\n")
            if raw:
                p = subprocess.run(raw, shell=True, cwd=str(ctrl.state_dir), capture_output=True, text=True, timeout=15)
                for stream in (p.stdout, p.stderr):
                    if stream:
                        append_out(stream if stream.endswith("\n") else stream + "\n")
            return "break"

        cin.bind("<Return>", on_enter)
        cin.focus_set()

    root.update_idletasks()
    root.update()
    root.lift()
    root.focus_force()
    ctrl.mark_ready()
    root.mainloop()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="DeskOps Monitor X11 evaluation fixture")
    parser.add_argument("--mode", choices=MODES, default="delayed")
    parser.add_argument("--state-dir", default="/tmp/asd-vnc-eval/state")
    parser.add_argument("--delay-ms", type=int, default=4000)
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(sys.argv[1:] if argv is None else argv)
    if args.self_test:
        return run_self_test()
    return launch_tk_app(DeskOpsController(mode=args.mode, state_dir=Path(args.state_dir), delay_ms=args.delay_ms))


if __name__ == "__main__":
    raise SystemExit(main())
