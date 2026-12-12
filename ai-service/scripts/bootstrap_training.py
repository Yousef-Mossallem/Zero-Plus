#!/usr/bin/env python3
# scripts/bootstrap_training.py
# ============================================================
# Zero Plus — AI Service
# Base Template Bootstrap Script (Step 65)
#
# Generates the three base model templates: small, medium, large
# Uses synthetic data only. Never uses real customer traffic.
# Idempotent: skips valid existing templates.
#
# Usage:
#   python scripts/bootstrap_training.py [--force] [--size small|medium|large|all]
#                                        [--skip-behavior] [--behavior-seed SEED]
# ============================================================

from __future__ import annotations

import argparse
import logging
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import List, Optional

# Add parent to path so we can import app modules
sys.path.insert(0, str(Path(__file__).parent.parent))

from app.config import Settings, get_settings
from app.models.anomaly_detector import build_anomaly_detector
from app.models.behavior_detector import BehaviorDetector
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.persistence.model_store import ModelStore
from app.training.behavior_training import (
    BASE_TEMPLATE_SIZES,
    train_base_behavior_template,
)
from app.training.initial_training import (
    OrgSize,
    PROFILES,
    bootstrap_org_models,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("zero-plus-ai.bootstrap")


def generate_template(
    size: OrgSize,
    *,
    settings: Settings,
    store: ModelStore,
    force: bool = False,
) -> bool:
    """
    Generate a single base template.
    
    Returns True on success, False on failure.
    """
    template_id = f"_template_{size.value}"
    template_dir = Path(settings.base_models_dir_resolved) / size.value
    
    logger.info("╔{'═'*58}╗")
    logger.info(f"║ Generating template: {size.value.upper():^48} ║")
    logger.info("╚{'═'*58}╝")
    
    # Check if valid template already exists
    if not force:
        template_dir.mkdir(parents=True, exist_ok=True)
        
        # Check for existing files
        anomaly_blob = template_dir / "anomaly.joblib"
        surge_blob = template_dir / "surge.joblib"
        
        if anomaly_blob.exists() and surge_blob.exists():
            # Verify they're valid
            temp_anomaly = build_anomaly_detector(template_id)
            temp_surge = build_traffic_surge_detector(template_id)
            
            # Try loading
            loaded_a = False
            loaded_s = False
            
            try:
                import joblib
                state_a = joblib.load(str(anomaly_blob))
                if isinstance(state_a, dict):
                    temp_anomaly.import_state(state_a)
                    loaded_a = True
            except Exception as exc:
                logger.warning("Could not load existing anomaly template: %s", exc)
            
            try:
                import joblib
                state_s = joblib.load(str(surge_blob))
                if isinstance(state_s, dict):
                    temp_surge.import_state(state_s)
                    loaded_s = True
            except Exception as exc:
                logger.warning("Could not load existing surge template: %s", exc)
            
            if loaded_a and loaded_s:
                logger.info("Valid template already exists (use --force to regenerate)")
                logger.info("  anomaly: n_learned=%s", temp_anomaly.n_learned)
                logger.info("  surge:   n_learned=%s", temp_surge.n_learned)
                return True
    
    # Create fresh models
    logger.info("Creating fresh models for template...")
    anomaly = build_anomaly_detector(template_id)
    surge = build_traffic_surge_detector(template_id)
    
    # Train with synthetic data
    t0 = time.perf_counter()
    logger.info("Training with synthetic data (profile: %s)...", size.value)
    
    result = bootstrap_org_models(
        anomaly,
        surge,
        org_id=template_id,
        size=size.value,
        settings=settings,
        skip_if_ready=False,
        extra_samples=0,
    )
    
    elapsed = time.perf_counter() - t0
    
    logger.info("Training complete:")
    logger.info("  samples:  %s", result.samples_fed)
    logger.info("  anomaly:  %s learned", result.anomaly_learned)
    logger.info("  surge:    %s learned", result.surge_learned)
    logger.info("  duration: %.1fs", elapsed)
    
    # Persist to template directory
    logger.info("Persisting template to: %s", template_dir)
    template_dir.mkdir(parents=True, exist_ok=True)
    
    # Save using joblib directly
    import joblib
    
    try:
        anomaly_blob = template_dir / "anomaly.joblib"
        surge_blob = template_dir / "surge.joblib"
        anomaly_meta = template_dir / "anomaly.meta.json"
        surge_meta = template_dir / "surge.meta.json"
        index_file = template_dir / "_index.json"
        
        # Export states
        anomaly_state = anomaly.export_state()
        surge_state = surge.export_state()
        
        # Add store metadata
        anomaly_state["_store"] = {
            "saved_at": time.time(),
            "org_id": template_id,
            "kind": "anomaly",
            "format": "zero-plus-model-v1",
            "is_template": True,
        }
        surge_state["_store"] = {
            "saved_at": time.time(),
            "org_id": template_id,
            "kind": "surge",
            "format": "zero-plus-model-v1",
            "is_template": True,
        }
        
        # Save blobs
        joblib.dump(anomaly_state, str(anomaly_blob), compress=3)
        joblib.dump(surge_state, str(surge_blob), compress=3)
        
        # Save meta files
        import json
        
        anomaly_meta_data = anomaly.meta.to_dict()
        anomaly_meta_data["_store"] = anomaly_state["_store"]
        anomaly_meta.write_text(json.dumps(anomaly_meta_data, indent=2), encoding="utf-8")
        
        surge_meta_data = surge.meta.to_dict()
        surge_meta_data["_store"] = surge_state["_store"]
        surge_meta.write_text(json.dumps(surge_meta_data, indent=2), encoding="utf-8")
        
        # Create index
        import hashlib
        
        def compute_hash(path: Path) -> str:
            h = hashlib.sha256()
            with open(path, "rb") as f:
                while chunk := f.read(65536):
                    h.update(chunk)
            return h.hexdigest()
        
        index = {
            "size": size.value,
            "feature_version": settings.provisioning_feature_version,
            "created_at": time.time(),
            "source": "synthetic_bootstrap",
            "models": {
                "anomaly": {
                    "kind": "anomaly",
                    "n_learned": anomaly.n_learned,
                    "blob_size": anomaly_blob.stat().st_size,
                    "hash": compute_hash(anomaly_blob),
                },
                "surge": {
                    "kind": "surge",
                    "n_learned": surge.n_learned,
                    "blob_size": surge_blob.stat().st_size,
                    "hash": compute_hash(surge_blob),
                },
            },
        }
        index_file.write_text(json.dumps(index, indent=2), encoding="utf-8")
        
        logger.info("Template saved successfully")
        
        # Validate
        logger.info("Validating template...")
        test_anomaly = build_anomaly_detector(template_id)
        test_surge = build_traffic_surge_detector(template_id)
        
        test_state_a = joblib.load(str(anomaly_blob))
        test_state_s = joblib.load(str(surge_blob))
        
        test_anomaly.import_state(test_state_a)
        test_surge.import_state(test_state_s)
        
        if test_anomaly.n_learned != anomaly.n_learned:
            raise ValueError("Anomaly validation failed: n_learned mismatch")
        if test_surge.n_learned != surge.n_learned:
            raise ValueError("Surge validation failed: n_learned mismatch")
        
        logger.info("✓ Template validation passed")
        return True
        
    except Exception as exc:
        logger.exception("Failed to persist/validate template: %s", exc)
        return False


def generate_behavior_template(
    size: OrgSize,
    *,
    settings: Settings,
    force: bool = False,
    seed: Optional[str] = None,
) -> bool:
    """
    Generate the synthetic base behavior template for one size.

    The template org id is `_template_<size>` — it is never a real
    organization and never marks any organization READY.

    Idempotent: an existing artifact that reloads, belongs to the expected
    template org, and is ready is kept unless --force is used.
    """
    template_id = f"_template_{size.value}"
    template_dir = Path(settings.base_models_dir_resolved) / size.value
    behavior_blob = template_dir / "behavior.joblib"

    logger.info("── Behavior template: %s ──", size.value)

    import joblib

    if not force and behavior_blob.exists():
        try:
            existing = BehaviorDetector.from_dict(
                joblib.load(str(behavior_blob)),
                expected_org_id=template_id,
            )
            if existing.is_ready():
                logger.info(
                    "Valid behavior template already exists (use --force to regenerate)"
                )
                logger.info("  behavior: n_learned=%s", existing.n_learned)
                return True
            logger.warning(
                "Existing behavior template is not ready (n=%s) — regenerating",
                existing.n_learned,
            )
        except Exception as exc:
            logger.warning("Could not load existing behavior template: %s", exc)

    if size.value not in BASE_TEMPLATE_SIZES:
        logger.error("No behavior template size defined for %s", size.value)
        return False

    result = train_base_behavior_template(
        size=size.value,
        seed=seed or f"base_behavior_template_{size.value}",
        force=force,
    )
    if not result.success or result.detector is None:
        logger.error("Behavior template training failed: %s", result.error)
        return False

    try:
        template_dir.mkdir(parents=True, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(
            dir=str(template_dir),
            prefix=".behavior.joblib.",
            suffix=".tmp",
        )
        os.close(fd)
        try:
            joblib.dump(result.detector.to_dict(), tmp_path, compress=3)
            os.replace(tmp_path, behavior_blob)
        finally:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)

        # Validate the persisted artifact
        validated = BehaviorDetector.from_dict(
            joblib.load(str(behavior_blob)),
            expected_org_id=template_id,
        )
        if not validated.is_ready() or validated.n_learned != result.detector.n_learned:
            raise ValueError("behavior template validation failed after save")

        logger.info(
            "✓ Behavior template saved and validated (n_learned=%s)",
            validated.n_learned,
        )
        return True
    except Exception as exc:
        logger.exception("Failed to persist/validate behavior template: %s", exc)
        return False


def main() -> int:
    """
    Main entry point.
    Returns 0 on success, non-zero on failure.
    """
    parser = argparse.ArgumentParser(
        description="Generate Zero Plus base model templates"
    )
    parser.add_argument(
        "--size",
        choices=["small", "medium", "large", "all"],
        default="all",
        help="Which template(s) to generate (default: all)",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Regenerate even if valid templates exist",
    )
    parser.add_argument(
        "--skip-behavior",
        action="store_true",
        help="Skip behavior base template generation",
    )
    parser.add_argument(
        "--behavior-seed",
        default=None,
        help="Seed for deterministic synthetic behavior template data",
    )

    args = parser.parse_args()

    settings = get_settings()
    store = ModelStore(settings=settings)

    logger.info("╔{'═'*60}╗")
    logger.info("║ Zero Plus — Base Template Bootstrap".ljust(61) + "║")
    logger.info("╚{'═'*60}╝")
    logger.info("")
    logger.info("Base models directory: %s", settings.base_models_dir_resolved)
    logger.info("Feature version:       %s", settings.provisioning_feature_version)
    logger.info("Force regeneration:    %s", args.force)
    logger.info("Behavior templates:    %s", not args.skip_behavior)
    logger.info("")

    # Determine which sizes to generate
    if args.size == "all":
        sizes = [OrgSize.SMALL, OrgSize.MEDIUM, OrgSize.LARGE]
    else:
        sizes = [OrgSize(args.size)]

    # Generate each template
    success_count = 0
    failed: List[str] = []

    for size in sizes:
        try:
            success = generate_template(size, settings=settings, store=store, force=args.force)
            if not args.skip_behavior:
                success = generate_behavior_template(
                    size,
                    settings=settings,
                    force=args.force,
                    seed=args.behavior_seed,
                ) and success
            if success:
                success_count += 1
            else:
                failed.append(size.value)
        except Exception as exc:
            logger.exception("Template generation failed for %s: %s", size.value, exc)
            failed.append(size.value)
    
    logger.info("")
    logger.info("╔{'═'*60}╗")
    logger.info("║ Summary".ljust(61) + "║")
    logger.info("╠{'═'*60}╣")
    logger.info(f"║ Success: {success_count}/{len(sizes)}".ljust(61) + "║")
    if failed:
        logger.info(f"║ Failed:  {', '.join(failed)}".ljust(61) + "║")
    logger.info("╚{'═'*60}╝")
    
    if failed:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
