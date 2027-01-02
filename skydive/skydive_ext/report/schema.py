"""Frozen Pydantic event schemas and canonical `run-card.json` model."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, model_validator

from skydive_ext.report.verdict import (
    FAILURE_KINDS,
    FailureKind,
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
        hwa = normalize_has_write_action(self.meta, explicit=self.has_write_action if "has_write_action" in self.model_fields_set else None)
        self.has_write_action, self.meta = hwa, {**self.meta, "has_write_action": hwa}
        return self


class TickEvent(BaseModel):
    event_type: Literal["tick"] = "tick"
    run_id: str
    stage_index: int
    tick_index: int
    ts_ms: int = 0
    elapsed_ms: float = 0.0
    llm_ms: float = 0.0
    total_ms: float = 0.0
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


def select_representative_stage_frames(paths: list[str] | tuple[str, ...], *, limit: int = 4) -> list[str]:
    """Keep up to ``limit`` unique non-empty relative paths (first + last ``limit - 1``)."""
    cap = max(0, int(limit))
    if cap == 0:
        return []
    unique: list[str] = []
    seen: set[str] = set()
    for raw in paths:
        item = str(raw or "").strip()
        if item and item not in seen:
            seen.add(item)
            unique.append(item)
    if len(unique) <= cap:
        return unique
    if cap == 1:
        return [unique[-1]]
    return [unique[0], *unique[-(cap - 1) :]]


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
    audit_observed: str | None = None
    final_reflection: str | None = None
    exec_observation: str | None = None
    verification_state: Literal["audited_pass", "audited_fail", "audited_inconclusive", "executed_unverified"] | None = None
    superseded: bool = False
    superseded_by_replan: int | None = None
    superseded_reason: str | None = None
    checkpoints: list[CheckpointEvent] = Field(default_factory=list)
    tick_frames: list[str] = Field(default_factory=list)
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
    total_wall_sec: float | None = None
    failure_kind: FailureKind | None = None
    attempted_write_tools: list[str] = Field(default_factory=list)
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
    def _normalize(self) -> RunSummary:
        s_inc = sum(stage_outcome_class(st.status, st.audit.model_dump() if st.audit else None) == "inconclusive" for st in self.stages)
        fs = self.model_fields_set
        if "inconclusive_count" not in fs:
            self.inconclusive_count = max(int(self.impossible_stages), s_inc)
        elif "impossible_stages" not in fs:
            self.impossible_stages = int(self.inconclusive_count)
        if "impossible_stages" not in fs:
            self.impossible_stages = max(self.impossible_stages, s_inc)
        if "outcome" not in fs:
            has_fatal = bool(str(self.meta.get("fatal_error") or self.meta.get("error") or "").strip())
            self.outcome = compute_run_outcome(
                passed_stages=self.passed_stages, failed_stages=self.failed_stages,
                inconclusive_stages=max(int(self.impossible_stages), int(self.inconclusive_count)),
                total_stages=self.total_stages, has_fatal_error=has_fatal, explicit_ok=self.ok,
            )
        if self.outcome == "inconclusive" and self.inconclusive_count == 0:
            self.inconclusive_count = max(1, int(self.impossible_stages))
        self.ok = (True if "outcome" in fs else self.ok) if self.outcome == "pass" else False
        self.passed = bool(self.ok)
        hwa = normalize_has_write_action(self.meta, explicit=self.has_write_action if "has_write_action" in fs else None)
        self.has_write_action, self.meta = hwa, {**self.meta, "has_write_action": hwa}
        if not self.roi_crops:
            self.roi_crops = [c for st in self.stages if st.audit for c in st.audit.roi_crops]
        if not self.attempted_write_tools and isinstance(self.meta.get("attempted_write_tools"), list):
            self.attempted_write_tools = [str(x) for x in self.meta["attempted_write_tools"] if str(x).strip()]
        if self.failure_kind is None and isinstance(self.meta.get("failure_kind"), str):
            fk = self.meta["failure_kind"]
            if fk in FAILURE_KINDS:
                self.failure_kind = fk  # type: ignore[assignment]
        if self.outcome in ("pass", "inconclusive"):
            prior_fk = self.failure_kind or (
                str(self.meta["failure_kind"]).strip()
                if isinstance(self.meta.get("failure_kind"), str) and str(self.meta["failure_kind"]).strip()
                else None
            )
            if prior_fk:
                self.meta.setdefault("initial_failure_kind", prior_fk)
            self.failure_kind = None
            self.meta.pop("failure_kind", None)
        if self.total_wall_sec is None and isinstance(self.meta.get("total_wall_sec"), int | float):
            self.total_wall_sec = float(self.meta["total_wall_sec"])
        if not self.cross_stage_ledger:
            seen: set[tuple[Any, ...]] = set()
            for it in (x for st in self.stages if st.audit for x in st.audit.cross_stage_ledger if isinstance(x, dict)):
                if (sig := (it.get("stageIndex"), it.get("key"), it.get("value"), it.get("source"))) not in seen:
                    seen.add(sig)
                    self.cross_stage_ledger.append(it)
        return self


class CanonicalRunModel(BaseModel):
    """Canonical `@anyscreendive/protocol` `RunCardSchema`-compatible run snapshot (`run-card.json`)."""

    runId: str
    status: RunCardStatus
    statusLabel: str
    outcome: RunOutcome | None = None
    failureKind: FailureKind | None = None
    inconclusiveCount: int | None = 0
    hasWriteAction: bool | None = False
    attemptedWriteTools: list[str] = Field(default_factory=list)
    isTerminal: bool = False
    stages: list[dict[str, Any]] = Field(default_factory=list)
    ticks: list[dict[str, Any]] = Field(default_factory=list)
    wallSec: float | None = None
    totalWallSec: float | None = None
    hasVideo: bool = False
    has_video: bool = False
    recording_path: str | None = None
    errorText: str | None = None
    stagesPassed: int = 0
    totalStages: int = 0
    reportURLString: str | None = None
    videoURLString: str | None = None
    posterURLString: str | None = None
    runDirectoryPath: str = ""
    sharedURLString: str | None = None
    hasReportFile: bool = False
    totalTimelineSec: float | None = None
    strongReview: dict[str, Any] | None = None
    piReview: dict[str, Any] | None = None
    activeRetry: dict[str, Any] | None = None
    segments: list[dict[str, Any]] = Field(default_factory=list)
    activeSegment: dict[str, Any] | None = None
    setupSteps: list[dict[str, Any]] = Field(default_factory=list)
    roiCrops: list[dict[str, Any]] = Field(default_factory=list)
    crossStageLedger: list[dict[str, Any]] = Field(default_factory=list)
    appTransitions: list[str] = Field(default_factory=list)
    recordingError: str | None = None
    startedAtMs: int | None = None
    tokenUsage: dict[str, Any] | None = None

    @property
    def passed(self) -> bool:
        return self.status == "passed" and self.outcome == "pass"


ReportEvent = Annotated[
    RunPlanEvent | TickEvent | ToolEvent | CheckpointEvent | AuditResult | StageOutcome | RunSummary,
    Field(discriminator="event_type"),
]
