"""HTML single-run and batch report writers."""

from __future__ import annotations

import contextlib
import html
from collections import Counter
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from skydive_ext.engine.credentials import mask_secrets
from skydive_ext.report.digest import (
    normalize_batch_record,
    write_agent_manifest,
    write_batch_digest,
)
from skydive_ext.report.run_loader import atomic_write_text
from skydive_ext.report.unified_html_report import render_unified_html_report

_BATCH_CSS = (
    "body{margin:0;background:#0f1115;color:#e5e7eb;font-family:system-ui,-apple-system,sans-serif}"
    ".page{max-width:1200px;margin:0 auto;padding:24px}"
    ".kpi-strip{display:flex;gap:12px;flex-wrap:wrap;margin:16px 0}"
    ".kpi{background:#161a22;border:1px solid #262b36;border-radius:8px;padding:12px 16px}"
    ".badge{padding:3px 8px;border-radius:999px;font-size:12px;font-weight:600}"
    ".badge-pass{background:#123824;color:#6ee7b7}.badge-fail{background:#3f181c;color:#fda4af}"
    ".badge-warn{background:#3b2f10;color:#fcd34d}.badge-muted{background:#262b36;color:#9ca3af}"
    "table{width:100%;border-collapse:collapse;font-size:13px}th,td{padding:8px;border-bottom:1px solid #262b36;text-align:left}"
)


def _esc(val: Any) -> str:
    return html.escape(mask_secrets(str(val)) if val is not None else "", quote=True)


def write_html_report(run_dir: Path | str, *, title: str | None = None) -> Path:
    out_dir = Path(run_dir)
    report_path = out_dir / "report.html"
    atomic_write_text(report_path, render_unified_html_report(out_dir, title=title))
    if not (out_dir / "agent-manifest.json").is_file():
        with contextlib.suppress(Exception):
            write_agent_manifest(out_dir)
    return report_path


def write_batch_report(batch_dir: Path | str, records: Sequence[dict[str, Any]]) -> tuple[Path, Path]:
    out_dir = Path(batch_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    norm = [normalize_batch_record(r) for r in records]
    total, passed = len(norm), sum(r["ok"] for r in norm)
    failed, rate = total - passed, (passed / total * 100.0) if total else 0.0
    avg_w = (sum(r["wall_sec"] for r in norm) / total) if total else 0.0
    failures = Counter(r["failure_reason"] for r in norm if not r["ok"])
    md = [
        "# Skydive Batch Report",
        "",
        f"- **Runs**: {total} | **Passed**: {passed} | **Failed**: {failed} | **Pass Rate**: {rate:.1f}%",
        f"- **Avg Wall Sec**: {avg_w:.2f}s",
        "",
        "## Runs",
        "",
        "| Run ID | Case | Platform | Status | Stages | Wall (s) | Steps | Note | Report |",
        "|---|---|---|---|---:|---:|---:|---|---|",
    ]
    rows: list[str] = []
    for r in norm:
        st = "pass" if r["ok"] else ("inconclusive" if r.get("outcome") == "inconclusive" else "fail")
        bcls = "badge-pass" if r["ok"] else ("badge-warn" if st == "inconclusive" else "badge-fail")
        note = mask_secrets(r["failure_reason"]) if r["failure_reason"] else "—"
        md.append(
            f"| `{mask_secrets(r['run_id'])}` | {mask_secrets(r['case_name'])} | {r['platform']} | **{st.upper()}** "
            f"| {r['passed_stages']}/{r['total_stages']} | {r['wall_sec']:.2f} | {r['total_ticks']} | {note} "
            f"| [report.html]({r['report_rel']}) |"
        )
        rows.append(
            f"<tr><td>{_esc(r['run_id'])}</td><td>{_esc(r['case_name'])}</td><td>{_esc(r['platform'].upper())}</td>"
            f"<td><span class='badge {bcls}'>{st.upper()}</span></td><td>{r['passed_stages']}/{r['total_stages']}</td>"
            f"<td>{r['wall_sec']:.2f}s</td><td>{r['total_ticks']}</td><td>{_esc(note)}</td>"
            f"<td><a href='{_esc(r['report_rel'])}'>Open</a></td></tr>"
        )
    md_path, html_path = out_dir / "batch_report.md", out_dir / "batch_report.html"
    md_path.write_text("\n".join([*md, ""]), encoding="utf-8")
    chips = "".join(f"<span class='badge badge-fail'>{_esc(rsn)}: {cnt}</span> " for rsn, cnt in failures.most_common())
    hcls = "badge-pass" if (total and not failed) else ("badge-fail" if failed else "badge-muted")
    html_path.write_text(
        '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><title>Skydive Batch Report</title>'
        f"<style>{_BATCH_CSS}</style></head><body><div class='page'>"
        f"<h1>Skydive Batch Report <span class='badge {hcls}'>{rate:.1f}% PASS</span></h1>"
        f"<div class='kpi-strip'><div class='kpi'>Runs: {total}</div><div class='kpi'>Passed: {passed}</div>"
        f"<div class='kpi'>Failed: {failed}</div><div class='kpi'>Avg Wall: {avg_w:.2f}s</div></div>"
        f"<div>{chips}</div>"
        "<table><thead><tr><th>Run ID</th><th>Case</th><th>Platform</th><th>Status</th><th>Stages</th><th>Wall</th><th>Steps</th><th>Note</th><th>Report</th></tr></thead>"
        f"<tbody>{''.join(rows)}</tbody></table></div></body></html>\n",
        encoding="utf-8",
    )
    write_batch_digest(out_dir, norm)
    return md_path, html_path
