"""Frozen Pydantic event schemas and canonical `run-card.json` model."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, model_validator

from skydive_ext.report.verdict import (
    RunOutcome,
    compute_run_outcome,
    normalize_has_write_action,
    stage_outcome_class,
)

AuditVerdict = Literal["pass", "fail", "impossible", "inconclusive", "skipped"]
StageStatus = Literal["pass", "fail", "impossible", "inconclusive", "timeout", "max_steps", "error", "skipped", "interrupted"]
PlatformLiteral = Literal["android", "ios", "harmony", "macos", "desktop", "web"]
RunCardStatus = Literal["compiling", "running", "passed", "failed", "inconclusive", "stopped", "interrupted"]


class RunPlanEvent(BaseModel):
    event_type: Literal["run_plan"] = "run_plan"
    run_id: str
    case_name: str
    platform: PlatformLiteral
    serial: str = ""
    package_name: str = ""
    model: str = ""
    stages: list[dict[str, Any]] = Field(default_factory=list)
    urls: dict[str, str] = Field(default_factory=dict)
    started_at_ms: int = 0
    has_write_action: bool = False
    meta: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _sync_write(self) -> RunPlanEvent:
        hwa = normalize_has_write_action(
            self.meta,
            explicit=self.has_write_action if "has_write_action" in self.model_fields_set else None,
        )
        self.has_write_action = hwa
        self.meta = {**self.meta, "has_write_action": hwa}
        return self


class TickEvent(BaseModel):
    event_type: Literal["tick"] = "tick"
    run_id: str
    stage_index: int
    tick_index: int
    ts_ms: int = 0
    elapsed_ms: float = 0.0
    video_time_ms: float | None = None
    frame_seq: int = 0
    frame_path: str | None = None
    action_raw: str = ""
    action_verb: str = ""
    action_args: dict[str, Any] = Field(default_factory=dict)
    action_ok: bool = True
    action_error: str | None = None
    thought: str = ""
    reflection: dict[str, Any] | None = None
    model: str = ""
    meta: dict[str, Any] = Field(default_factory=dict)


class ToolEvent(BaseModel):
    event_type: Literal["tool"] = "tool"
    run_id: str
    stage_index: int
    ts_ms: int = 0
    elapsed_ms: float = 0.0
    toolkit: str = ""
    tool_name: str
    args: dict[str, Any] = Field(default_factory=dict)
    ok: bool = True
    fatal: bool = False
    summary: str = ""
    error: str | None = None
    data: dict[str, Any] = Field(default_factory=dict)


class CheckpointEvent(BaseModel):
    event_type: Literal["checkpoint"] = "checkpoint"
    run_id: str
    stage_index: int
    label: str
    ts_ms: int = 0
    video_time_ms: float | None = None
    frame_seq: int = 0
    frame_path: str | None = None
    data: dict[str, Any] = Field(default_factory=dict)


class AuditResult(BaseModel):
    event_type: Literal["audit_result"] = "audit_result"
    run_id: str
    stage_index: int
    ok: bool
    verdict: AuditVerdict
    why: str = ""
    tier: int = 1
    key_points_checked: list[dict[str, Any]] = Field(default_factory=list)
    elapsed_ms: float = 0.0
    frame_paths: list[str] = Field(default_factory=list)
    roi_crops: list[dict[str, Any]] = Field(default_factory=list)
    cross_stage_ledger: list[dict[str, Any]] = Field(default_factory=list)
    meta: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _enforce_inconclusive_not_ok(self) -> AuditResult:
        if self.verdict in ("impossible", "inconclusive", "fail"):
            self.ok = False
        return self


class StageOutcome(BaseModel):
    event_type: Literal["stage_outcome"] = "stage_outcome"
    run_id: str
    stage_index: int
    stage_name: str = ""
    goal: str = ""
    status: StageStatus
    steps: int = 0
    elapsed_ms: float = 0.0
    video_start_ms: float | None = None
    video_end_ms: float | None = None
    error: str | None = None
    audit: AuditResult | None = None
    checkpoints: list[CheckpointEvent] = Field(default_factory=list)
    forensics_path: str | None = None
    forensics_summary: dict[str, Any] | None = None
    meta: dict[str, Any] = Field(default_factory=dict)


class RunSummary(BaseModel):
    event_type: Literal["run_summary"] = "run_summary"
    run_id: str
    case_name: str
    platform: PlatformLiteral
    serial: str = ""
    ok: bool
    passed: bool = False
    outcome: RunOutcome = "fail"
    passed_stages: int = 0
    failed_stages: int = 0
    impossible_stages: int = 0
    inconclusive_count: int = 0
    total_stages: int = 0
    total_steps: int = 0
    wall_ms: float = 0.0
    recording_path: str | None = None
    report_path: str | None = None
    stages: list[StageOutcome] = Field(default_factory=list)
    started_at_ms: int = 0
    finished_at_ms: int = 0
    has_write_action: bool = False
    roi_crops: list[dict[str, Any]] = Field(default_factory=list)
    cross_stage_ledger: list[dict[str, Any]] = Field(default_factory=list)
    meta: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _sync_outcome(self) -> RunSummary:
        hwa = normalize_has_write_action(
            self.meta,
            explicit=self.has_write_action if "has_write_action" in self.model_fields_set else None,
        )
        self.has_write_action = hwa
        self.meta = {**self.meta, "has_write_action": hwa}
        s_inc = sum(
            1
            for st in self.stages
            if stage_outcome_class(st.status, st.audit.model_dump() if st.audit is not None else None) == "inconclusive"
        )
        inc = max(int(self.inconclusive_count or 0), int(self.impossible_stages or 0), s_inc)
        if "outcome" in self.model_fields_set and self.outcome == "inconclusive":
            inc = max(inc, 1)
        derived = compute_run_outcome(
            passed_stages=self.passed_stages,
            failed_stages=self.failed_stages,
            inconclusive_stages=inc,
            total_stages=self.total_stages,
            has_fatal_error=bool(self.meta.get("fatal_error")),
            explicit_ok=self.ok if self.ok else False,
        )
        self.outcome = "fail" if (self.outcome == "fail" and not self.ok and inc == 0) else derived
        self.inconclusive_count = inc
        self.impossible_stages = max(self.impossible_stages, inc)
        # Inconclusive is NEVER considered passed.
        is_pass = self.outcome == "pass"
        self.ok = is_pass
        self.passed = is_pass
        return self


ReportEvent = Annotated[
    RunPlanEvent | TickEvent | ToolEvent | CheckpointEvent | AuditResult | StageOutcome | RunSummary,
    Field(discriminator="event_type"),
]


class RunCardModel(BaseModel):
    """Canonical RunCard-compatible JSON snapshot (`run-card.json`)."""

    run_id: str
    case_name: str
    platform: PlatformLiteral
    status: RunCardStatus
    outcome: RunOutcome | None = None
    passed: bool = False
    passed_stages: int = 0
    failed_stages: int = 0
    inconclusive_count: int = 0
    total_stages: int = 0
    total_steps: int = 0
    wall_ms: float = 0.0
    has_write_action: bool = False
    has_video: bool = False
    recording_path: str | None = None
    report_path: str | None = None
    digest_path: str | None = None
    failure_reason: str = ""
    meta: dict[str, Any] = Field(default_factory=dict)
