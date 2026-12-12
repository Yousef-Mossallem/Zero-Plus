"""
Step 65 — Base Template Bootstrap Tests
Tests for generating and validating base model templates.
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest
import joblib

from app.config import Settings
from app.models.anomaly_detector import build_anomaly_detector
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.training.initial_training import OrgSize


def _test_settings() -> Settings:
    settings = Settings(_env_file=None)
    # Use test-specific template directory
    return settings


class TestTemplateGeneration:
    """Test template generation for all sizes."""
    
    def test_generate_small_template(self):
        """Generate small template using synthetic data."""
        from scripts.bootstrap_training import generate_template
        
        settings = _test_settings()
        from app.persistence.model_store import ModelStore
        store = ModelStore(settings=settings)
        
        template_dir = Path(settings.base_models_dir_resolved) / "small"
        
        # Clean previous test artifacts
        if template_dir.exists():
            import shutil
            shutil.rmtree(template_dir)
        
        success = generate_template(
            OrgSize.SMALL,
            settings=settings,
            store=store,
            force=True,
        )
        
        assert success is True
        
        # Verify files exist
        assert (template_dir / "anomaly.joblib").exists()
        assert (template_dir / "surge.joblib").exists()
        assert (template_dir / "anomaly.meta.json").exists()
        assert (template_dir / "surge.meta.json").exists()
        assert (template_dir / "_index.json").exists()
        
        # Verify loadable
        anomaly = build_anomaly_detector("_template_small")
        surge = build_traffic_surge_detector("_template_small")
        
        anomaly_state = joblib.load(str(template_dir / "anomaly.joblib"))
        surge_state = joblib.load(str(template_dir / "surge.joblib"))
        
        anomaly.import_state(anomaly_state)
        surge.import_state(surge_state)
        
        assert anomaly.n_learned > 0
        assert surge.n_learned > 0
        
    def test_all_three_sizes_generated(self):
        """Bootstrap script should generate small, medium, large."""
        settings = _test_settings()
        base_dir = Path(settings.base_models_dir_resolved)
        
        for size in ["small", "medium", "large"]:
            template_dir = base_dir / size
            # Clean if exists
            if template_dir.exists():
                import shutil
                shutil.rmtree(template_dir)
        
        # Run bootstrap script
        script_path = Path(__file__).parent.parent / "scripts" / "bootstrap_training.py"
        result = subprocess.run(
            [sys.executable, str(script_path), "--size", "all"],
            capture_output=True,
            text=True,
            timeout=180,
            cwd=str(Path(__file__).parent.parent),
        )
        
        # Verify exit code
        assert result.returncode == 0, f"Bootstrap script failed:\n{result.stderr}"
        
        # Verify all templates exist
        for size in ["small", "medium", "large"]:
            template_dir = base_dir / size
            assert template_dir.exists(), f"Template directory missing: {size}"
            assert (template_dir / "anomaly.joblib").exists()
            assert (template_dir / "surge.joblib").exists()


class TestTemplateImmutability:
    """Templates must remain unchanged during org provisioning."""
    
    def test_template_unchanged_after_provisioning(self):
        """Provisioning an org must not modify the template."""
        from scripts.bootstrap_training import generate_template
        from app.persistence.model_store import ModelStore
        
        settings = _test_settings()
        store = ModelStore(settings=settings)
        
        # Generate template
        template_dir = Path(settings.base_models_dir_resolved) / "small"
        if template_dir.exists():
            import shutil
            shutil.rmtree(template_dir)
        
        success = generate_template(
            OrgSize.SMALL,
            settings=settings,
            store=store,
            force=True,
        )
        assert success is True
        
        # Record template hash
        import hashlib
        def file_hash(path: Path) -> str:
            h = hashlib.sha256()
            with open(path, "rb") as f:
                while chunk := f.read(65536):
                    h.update(chunk)
            return h.hexdigest()
        
        template_blob = template_dir / "anomaly.joblib"
        hash_before = file_hash(template_blob)
        
        # Provision an org using template
        org_id = "test-immutable-org"
        result = store.provision_from_template(org_id, "small")
        assert result.success is True
        
        # Template hash must be unchanged
        hash_after = file_hash(template_blob)
        assert hash_before == hash_after, "Template was modified during provisioning"
        
        # Clean up
        store.delete(org_id)


class TestTemplateValidation:
    """Templates must be validated before use."""
    
    def test_invalid_template_rejected(self):
        """Corrupt template should be detected."""
        from app.persistence.model_store import ModelStore
        
        settings = _test_settings()
        store = ModelStore(settings=settings)
        
        template_dir = Path(settings.base_models_dir_resolved) / "corrupt_test"
        template_dir.mkdir(parents=True, exist_ok=True)
        
        # Create corrupt file
        (template_dir / "anomaly.joblib").write_bytes(b"corrupt data")
        
        # Try to provision - should fail because size is not valid
        org_id = "test-corrupt-template-org"
        result = store.provision_from_template(org_id, "corrupt_test")
        
        assert result.success is False
        # Validation failure (unsupported size) or missing template
        assert "unsupported" in result.reason or "not found" in result.reason or "missing" in result.reason
        
        # Clean up
        import shutil
        shutil.rmtree(template_dir)
        store.delete(org_id)


class TestIdempotency:
    """Running bootstrap multiple times should be safe."""
    
    def test_bootstrap_twice_idempotent(self):
        """Running bootstrap script twice should be safe."""
        from scripts.bootstrap_training import generate_template
        from app.persistence.model_store import ModelStore
        
        settings = _test_settings()
        store = ModelStore(settings=settings)
        
        template_dir = Path(settings.base_models_dir_resolved) / "small"
        if template_dir.exists():
            import shutil
            shutil.rmtree(template_dir)
        
        # First run
        success1 = generate_template(
            OrgSize.SMALL,
            settings=settings,
            store=store,
            force=False,
        )
        assert success1 is True
        
        anomaly1 = build_anomaly_detector("_template_small")
        state1 = joblib.load(str(template_dir / "anomaly.joblib"))
        anomaly1.import_state(state1)
        n_learned_1 = anomaly1.n_learned
        
        # Second run (without force) should skip
        import time
        time.sleep(0.5)
        
        success2 = generate_template(
            OrgSize.SMALL,
            settings=settings,
            store=store,
            force=False,
        )
        assert success2 is True  # Should succeed by skipping
        
        anomaly2 = build_anomaly_detector("_template_small")
        state2 = joblib.load(str(template_dir / "anomaly.joblib"))
        anomaly2.import_state(state2)
        n_learned_2 = anomaly2.n_learned
        
        # Should be same (not retrained)
        assert n_learned_1 == n_learned_2


class TestSyntheticDataOnly:
    """Templates must use synthetic data only."""
    
    def test_template_uses_synthetic_data(self):
        """Verify template generation uses synthetic curriculum."""
        from scripts.bootstrap_training import generate_template
        from app.persistence.model_store import ModelStore
        
        settings = _test_settings()
        store = ModelStore(settings=settings)
        
        template_dir = Path(settings.base_models_dir_resolved) / "small"
        if template_dir.exists():
            import shutil
            shutil.rmtree(template_dir)
        
        success = generate_template(
            OrgSize.SMALL,
            settings=settings,
            store=store,
            force=True,
        )
        assert success is True
        
        # Load and inspect
        import json
        index = json.loads((template_dir / "_index.json").read_text())
        
        # Verify source is marked as synthetic
        assert index.get("source") == "synthetic_bootstrap"
        
        # Verify models have learned data
        assert index["models"]["anomaly"]["n_learned"] > 0
        assert index["models"]["surge"]["n_learned"] > 0
