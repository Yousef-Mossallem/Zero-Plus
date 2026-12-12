"""
Step 61 — AI Service Configuration Tests
Tests for provisioning-related settings in config.py.
"""
from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import patch

import pytest
from pydantic import ValidationError

from app.config import Settings


class TestProvisioningDefaults:
    def test_base_models_dir_default_empty(self):
        s = Settings(_env_file=None)
        assert s.base_models_dir == ""

    def test_base_models_dir_resolved_auto(self, tmp_path):
        s = Settings(_env_file=None, model_store_path=str(tmp_path / "models"))
        resolved = s.base_models_dir_resolved
        assert resolved.endswith("_base_models")
        assert str(tmp_path / "models") in resolved

    def test_base_models_dir_resolved_explicit(self, tmp_path):
        explicit = str(tmp_path / "custom_base")
        s = Settings(_env_file=None, base_models_dir=explicit)
        assert s.base_models_dir_resolved == explicit

    def test_max_concurrent_training_default(self):
        s = Settings(_env_file=None)
        assert s.max_concurrent_training == 1

    def test_max_training_duration_default(self):
        s = Settings(_env_file=None)
        assert s.max_training_duration_sec == 1800

    def test_provisioning_feature_version_default(self):
        s = Settings(_env_file=None)
        assert s.provisioning_feature_version == "1.0.0"

    def test_admin_api_key_default_empty(self):
        s = Settings(_env_file=None)
        assert s.admin_api_key == ""


class TestProvisioningValidation:
    def test_max_concurrent_training_rejects_zero(self):
        with pytest.raises(ValidationError):
            Settings(_env_file=None, max_concurrent_training=0)

    def test_max_concurrent_training_rejects_negative(self):
        with pytest.raises(ValidationError):
            Settings(_env_file=None, max_concurrent_training=-1)

    def test_max_training_duration_rejects_too_small(self):
        with pytest.raises(ValidationError):
            Settings(_env_file=None, max_training_duration_sec=10)

    def test_max_training_duration_rejects_too_large(self):
        with pytest.raises(ValidationError):
            Settings(_env_file=None, max_training_duration_sec=99999)

    def test_max_concurrent_training_accepts_valid(self):
        s = Settings(_env_file=None, max_concurrent_training=4)
        assert s.max_concurrent_training == 4

    def test_max_training_duration_accepts_valid(self):
        s = Settings(_env_file=None, max_training_duration_sec=300)
        assert s.max_training_duration_sec == 300


class TestBackwardCompatibility:
    def test_existing_settings_preserved(self):
        s = Settings(_env_file=None)
        assert s.app_name == "zero-plus-ai"
        assert s.model_store_path == "./models_store"
        assert s.default_org_size == "medium"
        assert s.redis_host == "127.0.0.1"
        assert s.redis_port == 6379

    def test_ai_internal_token_not_duplicated(self):
        s = Settings(_env_file=None)
        assert hasattr(s, "ai_internal_token")
        assert hasattr(s, "admin_api_key")
        assert s.ai_internal_token != s.admin_api_key or (s.ai_internal_token == "" and s.admin_api_key == "")

    def test_org_size_validation_still_works(self):
        with pytest.raises(ValidationError):
            Settings(_env_file=None, default_org_size="tiny")

    def test_org_size_valid_values(self):
        for size in ("small", "medium", "large"):
            s = Settings(_env_file=None, default_org_size=size)
            assert s.default_org_size == size
