"""Strict Pydantic audit payload schema validation and retryable-error classification."""

from __future__ import annotations

import re
from typing import Any

import pydantic as _pyd

from skydive_ext.report.schema import AuditVerdict

from . import cross_stage_ledger as _csl
from . import roi_review as _roi
from . import structured_llm as _sllm

_RETRYABLE_HTTP_STATUS_RE = re.compile(r"\bHTTP\s+(429|500|502|503|504)\b")


def _norm_verdict_token(raw: Any) -> str:
    tok = raw.strip().lower() if isinstance(raw, str) else ""
    return "inconclusive" if tok in ("impossible", "inconclusive") else tok


def _alias(snake: str, camel: str) -> Any:
    return _pyd.Field(default=None, validation_alias=_pyd.AliasChoices(snake, camel))


class _AuditKeyPointModel(_pyd.BaseModel):
    model_config = _pyd.ConfigDict(extra="ignore")
    point: _pyd.StrictStr
    ok: _pyd.StrictBool
    evidence: _pyd.StrictStr
    verdict: Any = None
    observed: _pyd.StrictStr | None = None
    needs_review: _pyd.StrictBool | None = _alias("needs_review", "needsReview")
    review_reason: _pyd.StrictStr | None = _alias("review_reason", "reviewReason")
    frame_index: _pyd.StrictInt | None = _alias("frame_index", "frameIndex")
    frame_indices: list[_pyd.StrictInt] | None = _alias("frame_indices", "frameIndices")

    def to_normalized_dict(self, top_verdict: str) -> dict[str, Any]:
        point, evidence = self.point.strip(), self.evidence.strip()
        if not point or not evidence:
            raise ValueError("key_points_checked items require non-empty `point` and `evidence`.")
        out: dict[str, Any] = {"point": point, "ok": self.ok, "evidence": evidence}
        kp_v = _norm_verdict_token(self.verdict)
        if kp_v in ("pass", "fail", "inconclusive"):
            out["verdict"] = kp_v
        elif top_verdict == "inconclusive" and not self.ok:
            out["verdict"] = "inconclusive"
        if self.observed and self.observed.strip():
            out["observed"] = self.observed.strip()
        if self.needs_review and self.ok:
            out["needs_review"] = True
        if self.review_reason and self.review_reason.strip():
            out["review_reason"] = self.review_reason.strip()
        dedup = list(dict.fromkeys(self.frame_indices or ()))
        if self.frame_index is not None:
            out["frame_index"] = self.frame_index
        elif dedup:
            out["frame_index"] = dedup[-1]
        if dedup:
            out["frame_indices"] = dedup
        return out


class _AuditPayloadModel(_pyd.BaseModel):
    model_config = _pyd.ConfigDict(extra="ignore")
    ok: _pyd.StrictBool
    verdict: _pyd.StrictStr
    why: _pyd.StrictStr
    observed: _pyd.StrictStr | None = None
    needs_review: _pyd.StrictBool | None = _alias("needs_review", "needsReview")
    review_reason: _pyd.StrictStr | None = _alias("review_reason", "reviewReason")
    key_points_checked: list[_AuditKeyPointModel] | None = _alias("key_points_checked", "keyPointsChecked")
    roi_requests: list[Any] | None = _alias("roi_requests", "roiRequests")
    ledger_extracts: list[Any] | None = _alias("ledger_extracts", "ledgerExtracts")


def validate_audit_payload(
    obj: dict[str, Any], *, expected_key_points: int = 0, require_key_points: bool = False, english: bool = False
) -> dict[str, Any]:
    """Strictly validate audit JSON schema, completeness, and self-consistency via Pydantic v2."""
    from skydive_ext.extensions import get_active_extension

    if not isinstance(obj, dict):
        raise ValueError(f"Top-level JSON must be an object (got {type(obj).__name__}).")
    ap = get_active_extension().auditor_policy
    if ap is not None and ap.pre_validate_payload is not None:
        obj = ap.pre_validate_payload(obj)
    try:
        model = _AuditPayloadModel.model_validate(obj)
    except _pyd.ValidationError as exc:
        raise ValueError(_sllm.format_pydantic_error(exc)) from None
    norm_v = _norm_verdict_token(model.verdict)
    if norm_v not in ("pass", "fail", "inconclusive"):
        raise ValueError(f"Field `verdict` must be 'pass', 'fail', or 'inconclusive' (legacy alias: 'impossible') (got {model.verdict!r}).")
    verdict: AuditVerdict = norm_v  # type: ignore[assignment]
    # Three-state safety invariant: inconclusive/impossible verdicts are never ok=True.
    if verdict != "inconclusive" and (verdict == "pass") != model.ok:
        raise ValueError(f"Self-consistency error: ok={model.ok} contradicts verdict='{verdict}'.")
    eff_ok = verdict == "pass"
    if not (why := model.why.strip()):
        raise ValueError("Field `why` must be a non-empty string.")
    if expected_key_points > 0 or require_key_points:
        if model.key_points_checked is None:
            raise ValueError(f"Field `key_points_checked` must be an array with {expected_key_points} item(s).")
        if expected_key_points > 0 and len(model.key_points_checked) != expected_key_points:
            raise ValueError(
                f"key_points_checked must contain exactly {expected_key_points} items matching A1..A{expected_key_points}, "
                f"got {len(model.key_points_checked)}."
            )
    kps = [kp.to_normalized_dict(verdict) for kp in (model.key_points_checked or ())]
    if kps:
        failed = [i + 1 for i, kp in enumerate(kps) if not kp["ok"]]
        if failed and eff_ok:
            raise ValueError(f"Self-consistency error: top-level ok=true contradicts failed key_points_checked item(s) {failed}.")
        if not failed and not eff_ok and verdict != "inconclusive":
            raise ValueError("Self-consistency error: all key_points_checked items have ok=true, but top-level ok=false.")
    needs_review = bool(model.needs_review) or any(kp.get("needs_review") for kp in kps)
    review_reason = (model.review_reason or "").strip() or next(
        (str(kp.get("review_reason") or "") for kp in kps if kp.get("needs_review") and kp.get("review_reason")), ""
    )
    out: dict[str, Any] = {"ok": eff_ok, "verdict": verdict, "why": why, "key_points_checked": kps, "needs_review": False}
    if model.observed and model.observed.strip():
        out["observed"] = model.observed.strip()
    if eff_ok and needs_review:
        out["needs_review"] = True
        if review_reason:
            out["review_reason"] = review_reason
        elif flagged := [kp["point"] for kp in kps if kp.get("needs_review")]:
            out["review_reason"] = (
                f"Weak-evidence pass needs review: {flagged[0][:32]}" if english else f"弱证据通过需复核：{flagged[0][:24]}"
            )
    if model.roi_requests is not None and (roi_reqs := _roi.parse_roi_requests(model.roi_requests)):
        out["roi_requests"] = roi_reqs
    if model.ledger_extracts is not None and (ledger_ext := _csl.parse_ledger_extracts(model.ledger_extracts)):
        out["ledger_extracts"] = ledger_ext
    if ap is not None and ap.normalize_payload is not None:
        out = ap.normalize_payload(obj, out)
    # Post-hook defense-in-depth: ok strictly follows verdict=="pass" and zero failed key points.
    final_v = _norm_verdict_token(out.get("verdict"))
    final_kps = out.get("key_points_checked") if isinstance(out.get("key_points_checked"), list) else ()
    any_kp_fail = any(isinstance(kp, dict) and not kp.get("ok") for kp in final_kps)
    if final_v != "pass" or any_kp_fail:
        out["ok"] = False
        if any_kp_fail and final_v == "pass":
            out["verdict"] = "fail"
    return out


def _parse_audit_json(raw: str, *, expected_key_points: int = 0, require_key_points: bool = False) -> dict[str, Any]:
    return validate_audit_payload(_sllm.extract_json_object(raw), expected_key_points=expected_key_points, require_key_points=require_key_points)


def _is_retryable_audit_exc(exc: BaseException) -> bool:
    if isinstance(exc, _sllm.StructuredLLMError):
        return bool(exc.retryable)
    if _sllm.is_transient_httpx_exc(exc):
        return True
    msg, low = str(exc), str(exc).lower()
    if any(tok in low for tok in ("invalidparameter", "invalid base64", "invalid_request_error")):
        return False
    return bool(_RETRYABLE_HTTP_STATUS_RE.search(msg)) or ("HTTP 400" in msg and "upstream error" in low)


__all__ = [
    "_is_retryable_audit_exc", "_parse_audit_json", "validate_audit_payload",
]
