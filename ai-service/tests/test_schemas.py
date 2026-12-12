"""
Step 52 — AI Service Schema Tests
Tests for behavior field validation in request.py and response.py.
"""
from __future__ import annotations

import math

import pytest
from pydantic import ValidationError

from app.schemas.request import (
    AnalyzeRequest,
    BehaviorPayload,
    BEHAVIOR_ALLOWED_ATTRIBUTES,
    BEHAVIOR_ALLOWED_DEVICE_TYPES,
    BEHAVIOR_FEATURE_SCHEMA_VERSION,
    BEHAVIOR_MAX_ATTRIBUTE_COUNT,
    empty_analyze_request,
)
from app.schemas.response import (
    AnalyzeResponse,
    AnomalyResult,
    Recommendation,
    SessionDriftResult,
    make_allow_response,
)


# ======================================================================
# Helpers
# ======================================================================

def _valid_attributes(count: int = 3) -> dict[str, float]:
    keys = sorted(BEHAVIOR_ALLOWED_ATTRIBUTES)[:count]
    return {k: 1.5 for k in keys}


def _valid_behavior_payload(**overrides) -> dict:
    base = {
        "attributes": _valid_attributes(),
        "confidence": 0.8,
        "batch_number": 1,
        "feature_version": BEHAVIOR_FEATURE_SCHEMA_VERSION,
        "device_type": "mouse",
    }
    base.update(overrides)
    return base


def _minimal_response(**overrides) -> dict:
    base = {
        "anomaly": {"score": 0.3},
        "session_drift": {"score": 0.1},
        "recommendation": "allow",
        "confidence": 0.9,
    }
    base.update(overrides)
    return base


# ======================================================================
# A. Legacy request compatibility
# ======================================================================

class TestLegacyRequest:
    def test_request_without_behavior_validates(self):
        req = AnalyzeRequest(phase="pre_decision", org_id="org1")
        assert req.behavior is None

    def test_empty_request_validates(self):
        req = empty_analyze_request()
        assert req.behavior is None


# ======================================================================
# B. Valid behavior payload
# ======================================================================

class TestValidBehavior:
    def test_valid_behavior_dict(self):
        req = AnalyzeRequest(behavior=_valid_behavior_payload())
        assert req.behavior is not None
        assert req.behavior.confidence == 0.8
        assert req.behavior.batch_number == 1
        assert req.behavior.device_type == "mouse"
        assert len(req.behavior.attributes) == 3

    def test_max_attribute_count(self):
        all_attrs = {k: 0.5 for k in BEHAVIOR_ALLOWED_ATTRIBUTES}
        payload = _valid_behavior_payload(attributes=all_attrs)
        req = AnalyzeRequest(behavior=payload)
        assert len(req.behavior.attributes) == BEHAVIOR_MAX_ATTRIBUTE_COUNT

    def test_empty_attributes_dict(self):
        payload = _valid_behavior_payload(attributes={})
        req = AnalyzeRequest(behavior=payload)
        assert req.behavior.attributes == {}

    def test_all_device_types(self):
        for dt in BEHAVIOR_ALLOWED_DEVICE_TYPES:
            payload = _valid_behavior_payload(device_type=dt)
            req = AnalyzeRequest(behavior=payload)
            assert req.behavior.device_type == dt

    def test_integer_attribute_values(self):
        payload = _valid_behavior_payload(attributes={"clickIntervalMs": 500})
        req = AnalyzeRequest(behavior=payload)
        assert req.behavior.attributes["clickIntervalMs"] == 500


# ======================================================================
# C. Invalid behavior payloads
# ======================================================================

class TestInvalidBehavior:
    def test_exceeds_max_attributes(self):
        attrs = {f"fake_attr_{i}": 1.0 for i in range(BEHAVIOR_MAX_ATTRIBUTE_COUNT + 1)}
        real_keys = sorted(BEHAVIOR_ALLOWED_ATTRIBUTES)
        limited = {}
        for i, k in enumerate(real_keys):
            limited[k] = 1.0
        limited[f"extra_unknown_{len(real_keys)}"] = 0.0
        payload = _valid_behavior_payload(attributes=limited)
        with pytest.raises(ValidationError):
            AnalyzeRequest(behavior=payload)

    def test_unknown_attribute(self):
        payload = _valid_behavior_payload(attributes={"unknownAttribute": 1.0})
        with pytest.raises(ValidationError, match="unknown behavior attribute"):
            AnalyzeRequest(behavior=payload)

    def test_string_value_rejected(self):
        payload = _valid_behavior_payload(attributes={"clickIntervalMs": "fast"})
        with pytest.raises(ValidationError):
            AnalyzeRequest(behavior=payload)

    def test_boolean_value_rejected(self):
        payload = _valid_behavior_payload(attributes={"clickIntervalMs": True})
        with pytest.raises(ValidationError, match="boolean"):
            AnalyzeRequest(behavior=payload)

    def test_nan_rejected(self):
        payload = _valid_behavior_payload(attributes={"clickIntervalMs": float("nan")})
        with pytest.raises(ValidationError, match="finite"):
            AnalyzeRequest(behavior=payload)

    def test_positive_infinity_rejected(self):
        payload = _valid_behavior_payload(attributes={"clickIntervalMs": float("inf")})
        with pytest.raises(ValidationError, match="finite"):
            AnalyzeRequest(behavior=payload)

    def test_negative_infinity_rejected(self):
        payload = _valid_behavior_payload(attributes={"clickIntervalMs": float("-inf")})
        with pytest.raises(ValidationError, match="finite"):
            AnalyzeRequest(behavior=payload)

    def test_invalid_confidence_above_one(self):
        payload = _valid_behavior_payload(confidence=1.5)
        with pytest.raises(ValidationError):
            AnalyzeRequest(behavior=payload)

    def test_invalid_confidence_negative(self):
        payload = _valid_behavior_payload(confidence=-0.1)
        with pytest.raises(ValidationError):
            AnalyzeRequest(behavior=payload)

    def test_invalid_confidence_nan(self):
        payload = _valid_behavior_payload(confidence=float("nan"))
        with pytest.raises(ValidationError):
            AnalyzeRequest(behavior=payload)

    def test_invalid_confidence_boolean(self):
        payload = _valid_behavior_payload(confidence=True)
        with pytest.raises(ValidationError, match="boolean"):
            AnalyzeRequest(behavior=payload)

    def test_invalid_batch_number_negative(self):
        payload = _valid_behavior_payload(batch_number=-1)
        with pytest.raises(ValidationError):
            AnalyzeRequest(behavior=payload)

    def test_invalid_batch_number_float(self):
        payload = _valid_behavior_payload(batch_number=1.5)
        with pytest.raises(ValidationError):
            AnalyzeRequest(behavior=payload)

    def test_invalid_batch_number_boolean(self):
        payload = _valid_behavior_payload(batch_number=True)
        with pytest.raises(ValidationError, match="boolean"):
            AnalyzeRequest(behavior=payload)

    def test_invalid_feature_version_zero(self):
        payload = _valid_behavior_payload(feature_version=0)
        with pytest.raises(ValidationError):
            AnalyzeRequest(behavior=payload)

    def test_invalid_feature_version_string(self):
        payload = _valid_behavior_payload(feature_version="1")
        with pytest.raises(ValidationError):
            AnalyzeRequest(behavior=payload)

    def test_invalid_device_type(self):
        payload = _valid_behavior_payload(device_type="robot")
        with pytest.raises(ValidationError, match="device_type"):
            AnalyzeRequest(behavior=payload)

    def test_invalid_device_type_number(self):
        payload = _valid_behavior_payload(device_type=42)
        with pytest.raises(ValidationError):
            AnalyzeRequest(behavior=payload)

    def test_missing_required_fields(self):
        with pytest.raises(ValidationError):
            BehaviorPayload(attributes={})

    def test_list_as_attributes_rejected(self):
        payload = {"attributes": [1, 2, 3], "confidence": 0.5, "batch_number": 1,
                    "feature_version": 1, "device_type": "mouse"}
        with pytest.raises(ValidationError):
            AnalyzeRequest(behavior=payload)


# ======================================================================
# D. Response — legacy compatibility
# ======================================================================

class TestLegacyResponse:
    def test_response_without_behavior_score(self):
        resp = make_allow_response()
        assert resp.behavior_score is None

    def test_minimal_response_validates(self):
        resp = AnalyzeResponse(**_minimal_response())
        assert resp.behavior_score is None


# ======================================================================
# E. Response — behavior score
# ======================================================================

class TestBehaviorScore:
    def test_valid_behavior_score(self):
        resp = AnalyzeResponse(**_minimal_response(behavior_score=0.75))
        assert resp.behavior_score == 0.75

    def test_behavior_score_zero(self):
        resp = AnalyzeResponse(**_minimal_response(behavior_score=0.0))
        assert resp.behavior_score == 0.0

    def test_behavior_score_one(self):
        resp = AnalyzeResponse(**_minimal_response(behavior_score=1.0))
        assert resp.behavior_score == 1.0

    def test_invalid_behavior_score_above_one(self):
        with pytest.raises(ValidationError):
            AnalyzeResponse(**_minimal_response(behavior_score=1.5))

    def test_invalid_behavior_score_negative(self):
        with pytest.raises(ValidationError):
            AnalyzeResponse(**_minimal_response(behavior_score=-0.1))

    def test_invalid_behavior_score_nan(self):
        with pytest.raises(ValidationError, match="finite"):
            AnalyzeResponse(**_minimal_response(behavior_score=float("nan")))

    def test_invalid_behavior_score_infinity(self):
        with pytest.raises(ValidationError, match="finite"):
            AnalyzeResponse(**_minimal_response(behavior_score=float("inf")))

    def test_invalid_behavior_score_boolean(self):
        with pytest.raises(ValidationError, match="boolean"):
            AnalyzeResponse(**_minimal_response(behavior_score=True))

    def test_invalid_behavior_score_string(self):
        with pytest.raises(ValidationError):
            AnalyzeResponse(**_minimal_response(behavior_score="high"))
