"""Self-contained single-file HTML and batch Markdown/HTML report generators."""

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
from skydive_ext.report.unified_html_report import _safe_href, render_unified_html_report

_norm_batch_record = normalize_batch_record

_BATCH_CSS = (
    ":root{--bg:#f3f5f8;--s:#fff;--s2:#f8fafc;--b:rgba(15,23,42,.09);--t:#0f172a;--tm:#64748b;--ac:#2563eb;"
    "--p:#059669;--f:#dc2626;--w:#d97706}*{box-sizing:border-box}body{margin:0;font:13px/1.45 -apple-system,"
    "sans-serif;background:var(--bg);color:var(--t)}.page{max-width:1440px;margin:0 auto;padding:20px}"
    ".header,.table-wrap{background:var(--s);border:1px solid var(--b);border-radius:12px}.header{padding:16px;"
    "margin-bottom:12px}.title-row,.toolbar,.fail-chips{display:flex;gap:8px;flex-wrap:wrap;align-items:center;"
    "margin-bottom:10px}.kpi-strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px}"
    ".kpi{background:var(--s2);border:1px solid var(--b);border-radius:9px;padding:8px 10px}"
    ".kpi-label{font-size:11px;color:var(--tm)}.kpi-value{font-size:16px;font-weight:650}"
    ".badge{padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;text-transform:uppercase}"
    ".badge-pass{background:rgba(5,150,105,.1);color:var(--p)}.badge-fail{background:rgba(220,38,38,.1);color:var(--f)}"
    ".badge-warn{background:rgba(217,119,6,.12);color:var(--w)}.badge-muted{background:rgba(100,116,139,.12);color:var(--tm)}"
    ".filter-btn{padding:5px 12px;border-radius:999px;border:1px solid var(--b);background:var(--s);cursor:pointer}"
    ".filter-btn.active{background:var(--ac);color:#fff;border-color:var(--ac)}.search-input{flex:1;min-width:200px;"
    "padding:6px 10px;border-radius:8px;border:1px solid var(--b)}table{width:100%;border-collapse:collapse}"
    "th,td{text-align:left;padding:9px 11px;border-bottom:1px solid var(--b)}th{font-size:11px;color:var(--tm);"
    "background:var(--s2)}a.link{color:var(--ac);text-decoration:none;font-weight:550}"
)
_BATCH_JS = (
    "(()=>{let f='all';const s=document.getElementById('search-box'),"
    "rows=[...document.querySelectorAll('tbody tr')],apply=()=>{const q=(s?.value||'').trim().toLowerCase();"
    "for(const r of rows)r.style.display=(f==='all'||r.dataset.status===f)&&(!q||(r.dataset.text||'').includes(q))"
    "?'':'none'};document.querySelectorAll('.filter-btn').forEach(b=>b.addEventListener('click',()=>{"
    "document.querySelectorAll('.filter-btn').forEach(x=>x.classList.remove('active'));"
    "b.classList.add('active');f=b.dataset.filter;apply()}));s?.addEventListener('input',apply)})();"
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
    for r in norm:
        if r["report_rel"] == "report.html" and (out_dir / r["run_id"] / "report.html").is_file():
            r["report_rel"] = f"{r['run_id']}/report.html"
    total, passed = len(norm), sum(r["ok"] for r in norm)
    failed, rate = total - passed, (passed / total * 100.0) if total else 0.0
    avg_w = (sum(r["wall_sec"] for r in norm) / total) if total else 0.0
    failures = Counter(r["failure_reason"] for r in norm if not r["ok"])
    md = [
        "# Skydive Batch Report", "",
        f"- **Runs**: {total} | **Passed**: {passed} | **Failed**: {failed} | **Pass Rate**: {rate:.1f}%",
        f"- **Avg Wall Sec**: {avg_w:.2f}s", "",
    ]
    if failures:
        md.extend([
            "## Failure Breakdown", "", "| Reason | Count |", "|---|---:|",
            *(f"| {mask_secrets(rsn)} | {cnt} |" for rsn, cnt in failures.most_common()), "",
        ])
    md.extend([
        "## Runs", "", "| Run ID | Case | Platform | Status | Stages | Wall (s) | Ticks | Failure / Note | Report |",
        "|---|---|---|---|---:|---:|---:|---|---|",
    ])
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
        q = f"{r['run_id']} {r['case_name']} {r['platform']} {r['failure_reason']}".lower()
        rows.append(
            f'<tr data-status="{st}" data-text="{_esc(q)}"><td>{_esc(r["run_id"])}</td><td>{_esc(r["case_name"])}</td>'
            f'<td>{_esc(r["platform"].upper())}</td><td><span class="badge {bcls}">{st.upper()}</span></td>'
            f'<td>{r["passed_stages"]}/{r["total_stages"]}</td><td>{r["wall_sec"]:.2f}s</td><td>{r["total_ticks"]}</td>'
            f'<td>{_esc(r["failure_reason"]) if r["failure_reason"] else "—"}</td>'
            f'<td><a class="link" href="{_esc(_safe_href(r["report_rel"]))}">Open</a></td></tr>'
        )
    md_path, html_path = out_dir / "batch_report.md", out_dir / "batch_report.html"
    md_path.write_text("\n".join([*md, ""]), encoding="utf-8")
    chips = "".join(f'<span class="badge badge-fail">{_esc(rsn)}: {cnt}</span>' for rsn, cnt in failures.most_common())
    hcls = "badge-pass" if (total and not failed) else ("badge-fail" if failed else "badge-muted")
    kpis = "".join(
        f'<div class="kpi"><div class="kpi-label">{lbl}</div><div class="kpi-value">{val}</div></div>'
        for lbl, val in (
            ("Total Runs", total), ("Passed", passed), ("Failed", failed),
            ("Pass Rate", f"{rate:.1f}%"), ("Avg Wall Sec", f"{avg_w:.2f}s"),
        )
    )
    from skydive_ext.extensions import get_active_extension

    ext = get_active_extension()
    rb = ext.report_branding
    brand = _esc((rb.brand_name if (rb and rb.brand_name) else ext.brand_name) or "AnyScreenDive")
    html_doc = (
        f'<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"/><title>{brand} Batch Report</title>'
        f'<style>{_BATCH_CSS}</style></head><body><div class="page"><header class="header"><div class="title-row">'
        f'<h1>{brand} Batch Report</h1><span class="badge {hcls}">{rate:.1f}% PASS</span></div>'
        f'<div class="kpi-strip">{kpis}</div>{f"<div class=fail-chips>{chips}</div>" if chips else ""}</header>'
        f'<div class="toolbar"><button type="button" class="filter-btn active" data-filter="all">All</button>'
        f'<button type="button" class="filter-btn" data-filter="pass">Pass</button>'
        f'<button type="button" class="filter-btn" data-filter="fail">Fail</button>'
        f'<input id="search-box" class="search-input" type="search" placeholder="Filter..."/></div>'
        f'<div class="table-wrap"><table><thead><tr><th>Run ID</th><th>Case</th><th>Platform</th><th>Status</th>'
        f'<th>Stages</th><th>Wall</th><th>Ticks</th><th>Failure / Note</th><th>Report</th></tr></thead>'
        f'<tbody>{"".join(rows)}</tbody></table></div></div><script data-asd-viewer="1">{_BATCH_JS}</script></body></html>\n'
    )
    if rb is not None and rb.transform_batch_html is not None:
        html_doc = rb.transform_batch_html(html_doc, out_dir)
    html_path.write_text(html_doc, encoding="utf-8")
    write_batch_digest(out_dir, norm)
    return md_path, html_path
