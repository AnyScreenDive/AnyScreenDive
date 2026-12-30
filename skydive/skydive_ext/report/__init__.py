"""Structured JSONL events, secret masking, recorder, canonical run-card, digests, and HTML/Markdown reports."""

from skydive_ext.engine.credentials import mask_secrets
from skydive_ext.report.digest import (
    build_agent_manifest,
    collect_batch_records,
    discover_run_dirs,
    format_event_line,
    render_run_digest,
    write_agent_manifest,
    write_batch_digest,
    write_run_digest,
)
from skydive_ext.report.html_report import write_batch_report, write_html_report
from skydive_ext.report.recorder import EventReporter
from skydive_ext.report.run_loader import (
    RUN_CARD_FILENAME,
    CanonicalRunModel,
    build_canonical_run_card,
    build_run_card,
    read_jsonl_events,
    write_run_card,
)
from skydive_ext.report.schema import (
    AuditResult,
    AuditVerdict,
    CheckpointEvent,
    ReportEvent,
    RunPlanEvent,
    RunSummary,
    StageOutcome,
    StageStatus,
    TickEvent,
    ToolEvent,
)

__all__ = [
    "RUN_CARD_FILENAME", "AuditResult", "AuditVerdict", "CanonicalRunModel", "CheckpointEvent",
    "EventReporter", "ReportEvent", "RunPlanEvent", "RunSummary", "StageOutcome", "StageStatus",
    "TickEvent", "ToolEvent", "build_agent_manifest", "build_canonical_run_card", "build_run_card",
    "collect_batch_records", "discover_run_dirs", "format_event_line", "mask_secrets", "read_jsonl_events",
    "render_run_digest", "write_agent_manifest", "write_batch_digest", "write_batch_report",
    "write_html_report", "write_run_card", "write_run_digest",
]
