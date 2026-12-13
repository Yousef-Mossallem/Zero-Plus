"""
Step 62 — AI Service Model Store Tests
Tests for provisioning, validation, atomic writes, and metadata.
Uses temporary directories — no real model training.
"""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Dict

import joblib
import pytest

from app.config import Settings
from app.models.base_model import ModelKind
from app.persistence.model_store import ModelStore, ProvisionResult, _compute_file_hash


def _make_settings(tmp_path: Path, **overrides: Any) -> Settings:
    return Settings(
        _env_file=None,
        model_store_path=str(tmp_path / "models"),
        base_models_dir=str(tmp_path / "base"),
        provisioning_feature_version="1.0.0-test",
        **overrides,
    )


def _create_template(tmp_path: Path, size: str) -> Path:
    """Create a minimal base model template directory with valid artifacts."""
    base = tmp_path / "base" / size
    base.mkdir(parents=True, exist_ok=True)

    for kind in ("anomaly", "surge"):
        payload = {
            "org_id": f"_template_{size}",
            "kind": kind,
            "n_learned": 100,
            "state": {"test": True},
            "_store": {
                "saved_at": time.time(),
                "org_id": f"_template_{size}",
                "kind": kind,
                "format": "zero-plus-model-v1",
            },
        }
        joblib.dump(payload, base / f"{kind}.joblib", compress=1)

        meta = {
            "org_id": f"_template_{size}",
            "kind": kind,
            "n_learned": 100,
            "_store": payload["_store"],
            "blob_path": str(base / f"{kind}.joblib"),
            "blob_size": (base / f"{kind}.joblib").stat().st_size,
        }
        (base / f"{kind}.meta.json").write_text(
            json.dumps(meta, indent=2), encoding="utf-8"
        )

    index = {
        "org_id": f"_template_{size}",
        "models": {
            "anomaly": {"kind": "anomaly", "n_learned": 100, "saved_at": time.time()},
            "surge": {"kind": "surge", "n_learned": 100, "saved_at": time.time()},
        },
        "updated_at": time.time(),
    }
    (base / "_index.json").write_text(json.dumps(index, indent=2), encoding="utf-8")
    return base


def _create_valid_org_model(store: ModelStore, org_id: str) -> None:
    """Write a minimal valid model set directly into an org directory."""
    odir = store.org_dir(org_id)
    odir.mkdir(parents=True, exist_ok=True)

    for kind in ("anomaly", "surge"):
        payload = {"org_id": org_id, "kind": kind, "n_learned": 50, "state": {}}
        blob_path = odir / f"{kind}.joblib"
        joblib.dump(payload, blob_path, compress=1)

        meta = {
            "org_id": org_id,
            "kind": kind,
            "n_learned": 50,
            "blob_path": str(blob_path),
            "blob_size": blob_path.stat().st_size,
            "blob_hash": _compute_file_hash(blob_path),
        }
        (odir / f"{kind}.meta.json").write_text(
            json.dumps(meta, indent=2), encoding="utf-8"
        )

    index = {
        "org_id": org_id,
        "models": {
            "anomaly": {"kind": "anomaly", "blob_size": 100},
            "surge": {"kind": "surge", "blob_size": 100},
        },
        "updated_at": time.time(),
        "feature_version": "1.0.0-test",
        "source": "training",
    }
    (odir / "_index.json").write_text(json.dumps(index, indent=2), encoding="utf-8")


# ======================================================================
# A. Template provisioning
# ======================================================================


class TestProvisionFromTemplate:
    def test_provision_copies_to_org_dir(self, tmp_path):
        settings = _make_settings(tmp_path)
        _create_template(tmp_path, "medium")
        store = ModelStore(settings=settings)

        result = store.provision_from_template("test-org-1", "medium")

        assert result.success is True
        assert result.skipped is False
        assert store.org_dir("test-org-1").exists()
        assert (store.org_dir("test-org-1") / "anomaly.joblib").exists()
        assert (store.org_dir("test-org-1") / "surge.joblib").exists()

    def test_provision_correct_path_construction(self, tmp_path):
        settings = _make_settings(tmp_path)
        _create_template(tmp_path, "small")
        store = ModelStore(settings=settings)

        store.provision_from_template("my-org", "small")

        expected_dir = store.root / "org_my-org"
        assert expected_dir.exists()
        assert (expected_dir / "anomaly.joblib").exists()

    def test_provision_skips_valid_existing_model(self, tmp_path):
        settings = _make_settings(tmp_path)
        _create_template(tmp_path, "medium")
        store = ModelStore(settings=settings)

        _create_valid_org_model(store, "existing-org")
        result = store.provision_from_template("existing-org", "medium")

        assert result.success is True
        assert result.skipped is True
        assert "already exists" in result.reason

    def test_provision_unsupported_size(self, tmp_path):
        settings = _make_settings(tmp_path)
        store = ModelStore(settings=settings)

        result = store.provision_from_template("org-x", "tiny")
        assert result.success is False
        assert "unsupported" in result.reason

    def test_provision_missing_template(self, tmp_path):
        settings = _make_settings(tmp_path)
        store = ModelStore(settings=settings)

        result = store.provision_from_template("org-y", "large")
        assert result.success is False
        assert "not found" in result.reason

    def test_provision_idempotent(self, tmp_path):
        settings = _make_settings(tmp_path)
        _create_template(tmp_path, "medium")
        store = ModelStore(settings=settings)

        r1 = store.provision_from_template("org-idem", "medium")
        r2 = store.provision_from_template("org-idem", "medium")

        assert r1.success is True
        assert r1.skipped is False
        assert r2.success is True
        assert r2.skipped is True


# ======================================================================
# B. Metadata
# ======================================================================


class TestProvisionMetadata:
    def test_index_has_feature_version(self, tmp_path):
        settings = _make_settings(tmp_path)
        _create_template(tmp_path, "medium")
        store = ModelStore(settings=settings)

        store.provision_from_template("org-meta", "medium")

        idx = json.loads((store.org_dir("org-meta") / "_index.json").read_text(encoding="utf-8"))
        assert idx.get("feature_version") == "1.0.0-test"

    def test_index_has_source_template(self, tmp_path):
        settings = _make_settings(tmp_path)
        _create_template(tmp_path, "small")
        store = ModelStore(settings=settings)

        store.provision_from_template("org-src", "small")

        idx = json.loads((store.org_dir("org-src") / "_index.json").read_text(encoding="utf-8"))
        assert idx.get("source") == "template"

    def test_index_has_provisioned_at(self, tmp_path):
        settings = _make_settings(tmp_path)
        _create_template(tmp_path, "medium")
        store = ModelStore(settings=settings)

        before = time.time()
        store.provision_from_template("org-ts", "medium")
        after = time.time()

        idx = json.loads((store.org_dir("org-ts") / "_index.json").read_text(encoding="utf-8"))
        assert "provisioned_at" in idx
        assert before <= idx["provisioned_at"] <= after

    def test_old_index_remains_readable(self, tmp_path):
        settings = _make_settings(tmp_path)
        store = ModelStore(settings=settings)
        odir = store.org_dir("old-org")
        odir.mkdir(parents=True, exist_ok=True)

        old_index = {"org_id": "old-org", "models": {"anomaly": {"kind": "anomaly"}}, "updated_at": 1234567890}
        (odir / "_index.json").write_text(json.dumps(old_index), encoding="utf-8")

        loaded = json.loads((odir / "_index.json").read_text(encoding="utf-8"))
        assert loaded["org_id"] == "old-org"
        assert "feature_version" not in loaded


# ======================================================================
# C. Validation
# ======================================================================


class TestValidation:
    def test_validate_valid_model(self, tmp_path):
        settings = _make_settings(tmp_path)
        store = ModelStore(settings=settings)
        _create_valid_org_model(store, "valid-org")

        ok, reason = store.validate_model("valid-org")
        assert ok is True

    def test_validate_missing_org_dir(self, tmp_path):
        settings = _make_settings(tmp_path)
        store = ModelStore(settings=settings)

        ok, reason = store.validate_model("nonexistent")
        assert ok is False
        assert "does not exist" in reason

    def test_validate_missing_blob(self, tmp_path):
        settings = _make_settings(tmp_path)
        store = ModelStore(settings=settings)
        odir = store.org_dir("partial-org")
        odir.mkdir(parents=True, exist_ok=True)

        payload = {"kind": "anomaly"}
        joblib.dump(payload, odir / "anomaly.joblib", compress=1)
        (odir / "anomaly.meta.json").write_text("{}", encoding="utf-8")

        ok, reason = store.validate_model("partial-org")
        assert ok is False
        assert "surge" in reason

    def test_validate_empty_blob(self, tmp_path):
        settings = _make_settings(tmp_path)
        store = ModelStore(settings=settings)
        odir = store.org_dir("empty-blob-org")
        odir.mkdir(parents=True, exist_ok=True)

        (odir / "anomaly.joblib").write_bytes(b"")
        (odir / "anomaly.meta.json").write_text("{}", encoding="utf-8")
        payload = {"kind": "surge"}
        joblib.dump(payload, odir / "surge.joblib", compress=1)
        (odir / "surge.meta.json").write_text("{}", encoding="utf-8")

        ok, reason = store.validate_model("empty-blob-org")
        assert ok is False
        assert "empty" in reason

    def test_validate_corrupt_meta(self, tmp_path):
        settings = _make_settings(tmp_path)
        store = ModelStore(settings=settings)
        odir = store.org_dir("corrupt-meta-org")
        odir.mkdir(parents=True, exist_ok=True)

        payload = {"kind": "anomaly"}
        joblib.dump(payload, odir / "anomaly.joblib", compress=1)
        (odir / "anomaly.meta.json").write_text("NOT JSON{{{", encoding="utf-8")
        payload2 = {"kind": "surge"}
        joblib.dump(payload2, odir / "surge.joblib", compress=1)
        (odir / "surge.meta.json").write_text("{}", encoding="utf-8")

        ok, reason = store.validate_model("corrupt-meta-org")
        assert ok is False
        assert "corrupt" in reason or "meta" in reason

    def test_validate_hash_mismatch(self, tmp_path):
        settings = _make_settings(tmp_path)
        store = ModelStore(settings=settings)
        odir = store.org_dir("hash-mismatch-org")
        odir.mkdir(parents=True, exist_ok=True)

        payload = {"kind": "anomaly", "data": [1, 2, 3]}
        blob = odir / "anomaly.joblib"
        joblib.dump(payload, blob, compress=1)
        meta = {"blob_hash": "deadbeef" * 8}
        (odir / "anomaly.meta.json").write_text(json.dumps(meta), encoding="utf-8")

        payload2 = {"kind": "surge"}
        joblib.dump(payload2, odir / "surge.joblib", compress=1)
        (odir / "surge.meta.json").write_text("{}", encoding="utf-8")

        ok, reason = store.validate_model_kind("hash-mismatch-org", "anomaly")
        assert ok is False
        assert "hash" in reason

    def test_validate_kind_individually(self, tmp_path):
        settings = _make_settings(tmp_path)
        store = ModelStore(settings=settings)
        _create_valid_org_model(store, "kind-check-org")

        ok_a, _ = store.validate_model_kind("kind-check-org", ModelKind.ANOMALY)
        ok_s, _ = store.validate_model_kind("kind-check-org", ModelKind.SURGE)
        assert ok_a is True
        assert ok_s is True


# ======================================================================
# D. Atomic writes
# ======================================================================


class TestTrainingRunBookkeeping:
    def test_versions_are_monotonic_and_metadata_is_recorded(self, tmp_path):
        store = ModelStore(settings=_make_settings(tmp_path))
        org_id = "bookkeeping-org"

        assert store.model_version(org_id) is None
        assert store.read_index(org_id) == {}

        first = store.record_training_run(
            org_id, source="bootstrap", samples_used=100, size_profile="small"
        )
        assert first == 1

        index = store.read_index(org_id)
        assert index["version"] == 1
        assert index["training_source"] == "bootstrap"
        assert index["samples_used"] == 100
        assert index["size_profile"] == "small"
        assert index["org_id"] == org_id
        assert isinstance(index["trained_at"], float)

        second = store.record_training_run(
            org_id, source="traffic", samples_used=25, size_profile="small"
        )
        assert second == 2
        assert store.model_version(org_id) == 2
        assert store.read_index(org_id)["training_source"] == "traffic"

    def test_a_failed_index_write_returns_none(self, tmp_path, monkeypatch):
        store = ModelStore(settings=_make_settings(tmp_path))
        monkeypatch.setattr(store, "_atomic_json_dump", lambda *args, **kwargs: False)

        assert store.record_training_run("org-write-fail", source="traffic") is None
        assert store.model_version("org-write-fail") is None


class TestAtomicWrites:
    def test_no_temp_files_after_provision(self, tmp_path):
        settings = _make_settings(tmp_path)
        _create_template(tmp_path, "medium")
        store = ModelStore(settings=settings)

        store.provision_from_template("org-atomic", "medium")

        odir = store.org_dir("org-atomic")
        temp_files = [f for f in odir.iterdir() if ".staging" in f.name or ".tmp" in f.name]
        assert len(temp_files) == 0

    def test_failed_provision_no_valid_model(self, tmp_path):
        settings = _make_settings(tmp_path)
        base = tmp_path / "base" / "medium"
        base.mkdir(parents=True, exist_ok=True)
        joblib.dump({"kind": "anomaly"}, base / "anomaly.joblib", compress=1)
        (base / "anomaly.meta.json").write_text("{}", encoding="utf-8")

        store = ModelStore(settings=settings)
        result = store.provision_from_template("org-fail", "medium")

        assert result.success is False
        ok, _ = store.validate_model("org-fail")
        assert ok is False

    def test_file_hash_computed_correctly(self, tmp_path):
        f = tmp_path / "test.bin"
        f.write_bytes(b"hello world")
        h = _compute_file_hash(f)
        assert len(h) == 64
        assert h == _compute_file_hash(f)
