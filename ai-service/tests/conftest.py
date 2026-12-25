# tests/conftest.py
# ============================================================
# FALVEX — AI Service
# Test isolation for the model store
#
# Several suites (test_step64_provisioning, test_step66_registry,
# test_steps_67_69, test_provisioning_dispatch) build `Settings(_env_file=None)`,
# which falls back to the DEFAULT `model_store_path` — the real
# `ai-service/models_store`. They then provision org models into it and delete
# them in teardown. That both pollutes the production store and makes a run
# depend on whatever org artifacts happen to be present.
#
# This fixture redirects the default per-organization model path into a
# session-scoped temporary directory. Base templates stay read-only and point
# at the real `_base_models` directory, because tests legitimately provision
# from them.
#
# `tests/test_config.py` is deliberately EXCLUDED: it asserts the documented
# default values (`model_store_path == "./models_store"`,
# `base_models_dir == ""`) and must therefore see a pristine environment.
# ============================================================

from __future__ import annotations

import os
import tempfile
from pathlib import Path

import pytest

AI_SERVICE_ROOT = Path(__file__).resolve().parents[1]
REAL_BASE_MODELS = AI_SERVICE_ROOT / "models_store" / "_base_models"

# Modules that assert raw Settings defaults and must not see overrides.
_PRISTINE_ENV_MODULES = {"tests.test_config", "test_config"}

_SESSION_TMP: dict = {}


@pytest.fixture(scope="session", autouse=True)
def _isolated_store_dir():
    """Create one throwaway model-store directory for the whole session."""
    with tempfile.TemporaryDirectory(prefix="falvex-test-store-") as tmp:
        _SESSION_TMP["path"] = tmp
        try:
            yield Path(tmp)
        finally:
            _SESSION_TMP.pop("path", None)


@pytest.fixture(autouse=True)
def _apply_store_isolation(request, _isolated_store_dir):
    """Point MODEL_STORE_PATH at the throwaway directory for this test.

    Skipped for the config suite so default-value assertions stay valid.
    Tests that pass an explicit `model_store_path=` are unaffected either way,
    because the env var only supplies the default.
    """
    module = getattr(request.node, "module", None)
    module_name = getattr(module, "__name__", "") or ""
    if module_name in _PRISTINE_ENV_MODULES or module_name.endswith("test_config"):
        yield
        return

    previous_store = os.environ.get("MODEL_STORE_PATH")
    previous_base = os.environ.get("BASE_MODELS_DIR")
    os.environ["MODEL_STORE_PATH"] = str(_isolated_store_dir)
    if REAL_BASE_MODELS.is_dir():
        os.environ["BASE_MODELS_DIR"] = str(REAL_BASE_MODELS)
    try:
        yield
    finally:
        for key, prev in (
            ("MODEL_STORE_PATH", previous_store),
            ("BASE_MODELS_DIR", previous_base),
        ):
            if prev is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = prev
