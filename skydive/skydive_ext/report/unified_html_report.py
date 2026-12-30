"""Self-contained HTML report renderer for single Skydive runs."""

from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Any

from skydive_ext.engine.credentials import mask_secrets
from skydive_ext.report.run_loader import load_run_artifacts, stage_ckpt_frame
from skydive_ext.report.verdict import (
    effective_stage_outcome,
    format_report_verdict_pill,
    resolve_summary_outcome,
)

_CSS = (
    "body{margin:0;background:#0f1115;color:#e5e7eb;font-family:system-ui,-apple-system,sans-serif;line-height:1.5}"
    ".page{max-width:1100px;margin:0 auto;padding:24px}"
    ".header{display:flex;justify-content:space-between;align-items:center;gap:12px;border-bottom:1px solid #262b36;padding-bottom:16px}"
    ".pill{padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600}"
    ".is-pass{background:#123824;color:#6ee7b7}.is-fail{background:#3f181c;color:#fda4af}.is-inconclusive{background:#3b2f10;color:#fcd34d}"
    ".card{background:#161a22;border:1px solid #262b36;border-radius:10px;padding:16px;margin-top:16px}"
    ".grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-top:16px}"
    ".kpi{background:#161a22;border:1px solid #262b36;border-radius:8px;padding:12px}"
    ".lbl{font-size:11px;color:#9ca3af;text-transform:uppercase}.val{font-size:18px;font-weight:600;font-variant-numeric:tabular-nums}"
    "img.thumb{max-width:220px;border-radius:6px;border:1px solid #262b36;margin-top:8px}"
    "table{width:100%;border-collapse:collapse;font-size:13px}th,td{padding:8px;border-bottom:1px solid #262b36;text-align:left;vertical-align:top}"
)


def _esc(val: Any) -> str:
    return html.escape(mask_secrets(str(val)) if val is not None else "", quote=True)


def render_unified_html_report(run_dir: Path | str, *, title: str | None = None) -> str:
    art = load_run_artifacts(run_dir)
    plan = art["plan"] or {}
    summary = art["summary"] or {}
    review = art["review"]
    outcomes: dict[int, dict[str, Any]] = art["outcomes"]
    audits: dict[int, dict[str, Any]] = art["audits"]
    ticks: dict[int, list[dict[str, Any]]] = art["ticks"]
    checkpoints: dict[int, list[dict[str, Any]]] = art["checkpoints"]

    outcome, inc = resolve_summary_outcome(summary, review) if summary else ("fail", 0)
    ok = outcome == "pass"
    meta = {
        **(summary.get("meta") or {}),
        "outcome": outcome,
        "ok": ok,
        "inconclusive_count": inc,
    }
    pill_cls, pill_txt = format_report_verdict_pill(meta)
    run_title = title or str(summary.get("case_name") or plan.get("case_name") or Path(run_dir).name)
    stage_ids = sorted(set(outcomes) | set(audits) | set(ticks))
    rows: list[str] = []
    for si in stage_ids:
        out = outcomes.get(si) or {}
        aud = audits.get(si) or {}
        cls = effective_stage_outcome(out, aud or None)
        ckpt = stage_ckpt_frame(si, checkpoints, outcomes, ticks)
        img_html = f'<br/><img class="thumb" src="{_esc(ckpt)}" alt="Stage {si}"/>' if ckpt else ""
        why = _esc(aud.get("why") or out.get("error") or "")
        rows.append(
            f"<tr><td>S{si}</td><td><span class='pill is-{_esc(cls if cls in ('pass', 'inconclusive') else 'fail')}'>{_esc(cls.upper())}</span></td>"
            f"<td>{_esc(out.get('goal') or '')}{img_html}</td><td>{int(out.get('steps') or len(ticks.get(si, ())))}</td>"
            f"<td>{float(out.get('elapsed_ms') or 0.0) / 1000.0:.1f}s</td><td>{why}</td></tr>"
        )
    data_json = json.dumps(
        {
            "meta": {"title": run_title, "outcome": outcome, "ok": ok, "inconclusiveCount": inc},
            "summary": summary,
        },
        ensure_ascii=False,
    ).replace("</", "<\\/")
    rec_path = str(summary.get("recording_path") or "").strip()
    video_html = (
        f"<div class='card'><div class='lbl'>Recording</div>"
        f"<video controls preload='metadata' style='max-width:100%;max-height:420px;margin-top:8px;border-radius:8px' src='{_esc(rec_path)}'></video></div>"
        if rec_path
        else ""
    )
    return (
        '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/>'
        f"<title>{_esc(run_title)} · Skydive Report</title>"
        '<meta name="anyscreendive-agent-entry" content="./agent-manifest.json"/>'
        '<meta name="anyscreendive-agent-digest" content="./digest.txt"/>'
        f"<style>{_CSS}</style></head><body><div class='page'>"
        f"<header class='header'><div><h1>{_esc(run_title)}</h1>"
        f"<div class='lbl'>{_esc(summary.get('platform') or plan.get('platform') or 'desktop')} · {_esc(summary.get('run_id') or Path(run_dir).name)}</div></div>"
        f"<span class='pill {pill_cls}'>{_esc(pill_txt)}</span></header>"
        "<div class='grid'>"
        f"<div class='kpi'><div class='lbl'>Stages</div><div class='val'>{int(summary.get('passed_stages') or 0)}/{int(summary.get('total_stages') or 0)}</div></div>"
        f"<div class='kpi'><div class='lbl'>Steps</div><div class='val'>{int(summary.get('total_steps') or 0)}</div></div>"
        f"<div class='kpi'><div class='lbl'>Duration</div><div class='val'>{float(summary.get('wall_ms') or 0.0) / 1000.0:.1f}s</div></div>"
        f"<div class='kpi'><div class='lbl'>Outcome</div><div class='val'>{_esc(outcome.upper())}</div></div>"
        "</div>"
        f"{video_html}"
        "<div class='card'><table><thead><tr><th>Stage</th><th>Verdict</th><th>Goal</th><th>Steps</th><th>Time</th><th>Details</th></tr></thead>"
        f"<tbody>{''.join(rows) or '<tr><td colspan=6>No stages recorded.</td></tr>'}</tbody></table></div>"
        f'<script id="anyscreendive-report-data" type="application/json">{data_json}</script>'
        "<script>window.__SKYDIVE_REPORT_DATA__ = JSON.parse(document.getElementById('anyscreendive-report-data').textContent || '{}');</script>"
        "</div></body></html>\n"
    )
