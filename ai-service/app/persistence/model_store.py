# app/persistence/model_store.py
# ============================================================
# Zero Plus — AI Service
# Model persistence — fast save/load per org, safe, atomic
# ============================================================

from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple, Type, Union

import joblib

from app.config import Settings, get_settings
from app.models.base_model import BaseOnlineModel, ModelKind, ModelMeta
from app.persistence.serialization import (
    deserialize_payload,
    encode_snapshot,
    serialize_payload,
    snapshot_payload,
)

logger = logging.getLogger("zero-plus-ai.model_store")

PathLike = Union[str, Path]


# =============================================================================
# Path layout
#
#   {MODEL_STORE_PATH}/
#     org_{org_id}/
#       anomaly.joblib          # full export_state payload
#       anomaly.meta.json       # light meta for quick listing (no algorithm)
#       surge.joblib
#       surge.meta.json
#       _index.json             # optional org-level index
# =============================================================================


def _safe_org_dir_name(org_id: str) -> str:
    """Filesystem-safe org folder name."""
    raw = (org_id or "unknown").strip() or "unknown"
    # keep readable chars; hash if weird/long
    cleaned = "".join(c if c.isalnum() or c in "-_" else "_" for c in raw)
    if len(cleaned) > 80 or cleaned != raw:
        h = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]
        cleaned = f"{cleaned[:40]}_{h}" if cleaned else h
    return f"org_{cleaned}"


def _kind_stem(kind: Union[ModelKind, str]) -> str:
    if isinstance(kind, ModelKind):
        return kind.value
    return str(kind).strip().lower() or "generic"


@dataclass
class StoreEntry:
    """Light record returned by list/load operations."""

    org_id: str
    kind: str
    path: str
    meta_path: Optional[str]
    exists: bool
    size_bytes: int = 0
    mtime: float = 0.0
    meta: Optional[Dict[str, Any]] = None


@dataclass
class ProvisionResult:
    """Outcome of a template provisioning operation."""

    success: bool
    org_id: str
    size_profile: str
    skipped: bool = False
    reason: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "success": self.success,
            "org_id": self.org_id,
            "size_profile": self.size_profile,
            "skipped": self.skipped,
            "reason": self.reason,
        }


# Model kinds required for a complete org model
_REQUIRED_MODEL_KINDS = [ModelKind.ANOMALY, ModelKind.SURGE]


def _compute_file_hash(path: Path) -> str:
    """SHA-256 hex digest of a file's contents."""
    h = hashlib.sha256()
    try:
        with open(path, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                h.update(chunk)
    except OSError:
        return ""
    return h.hexdigest()


class ModelStore:
    """
    Disk persistence for Zero Plus online models.

    Features:
      - One directory per org
      - One joblib blob per model kind (anomaly / surge / …)
      - Side-car JSON meta for fast inventory without loading full model
      - Atomic writes (temp file + os.replace) to avoid corrupt files on crash
      - Thread-safe per-store lock
      - Optional save throttling via should_save(n_learned, every_n)
      - Safe load: returns None on missing/corrupt instead of crashing the service
    """

    def __init__(
        self,
        root: Optional[PathLike] = None,
        *,
        settings: Optional[Settings] = None,
        compress: int = 3,
    ) -> None:
        self.settings = settings or get_settings()
        self.root = Path(root or self.settings.model_store_path).resolve()
        self.compress = int(compress)
        self.save_every_n = int(getattr(self.settings, "model_save_every_n", 50) or 50)
        self._lock = threading.RLock()
        self._ensure_root()

    # ------------------------------------------------------------------
    # Paths
    # ------------------------------------------------------------------

    def _ensure_root(self) -> None:
        try:
            self.root.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            logger.error("Cannot create model store root %s: %s", self.root, exc)
            raise

    def org_dir(self, org_id: str) -> Path:
        d = self.root / _safe_org_dir_name(org_id)
        return d

    def model_path(self, org_id: str, kind: Union[ModelKind, str]) -> Path:
        return self.org_dir(org_id) / f"{_kind_stem(kind)}.joblib"

    def meta_path(self, org_id: str, kind: Union[ModelKind, str]) -> Path:
        return self.org_dir(org_id) / f"{_kind_stem(kind)}.meta.json"

    def index_path(self, org_id: str) -> Path:
        return self.org_dir(org_id) / "_index.json"

    # ------------------------------------------------------------------
    # Save
    # ------------------------------------------------------------------

    def build_payload(self, model: BaseOnlineModel) -> Optional[Dict[str, Any]]:
        """Build the export payload (with store envelope) for a model."""
        if model is None:
            return None
        org_id = model.org_id
        kind = model.kind
        payload = model.export_state()
        payload["_store"] = {
            "saved_at": time.time(),
            "org_id": org_id,
            "kind": kind.value if isinstance(kind, ModelKind) else str(kind),
            "format": "zero-plus-model-v1",
        }
        return payload

    def encode_payload(
        self,
        payload: Dict[str, Any],
        *,
        compress: Optional[int] = None,
        yield_cb: Any = None,
        snapshot: Optional[Dict[str, Any]] = None,
    ) -> bytes:
        """Serialize an export payload using the fast ZPM format.

        Pass `snapshot` (from `capture_snapshot`) to encode an already-detached
        snapshot, which lets the caller serialize outside the inference lock.
        """
        level = self.compress if compress is None else int(compress)
        return serialize_payload(
            payload, compress=level, yield_cb=yield_cb, snapshot=snapshot
        )

    def capture_snapshot(self, payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """
        Materialize a detached snapshot of an export payload.

        MUST be called while the owning model is locked. The result contains
        only bytes and scalars, so it stays stable once the lock is released
        and can be encoded concurrently with further learning.
        """
        if payload is None:
            return None
        try:
            return snapshot_payload(payload)
        except Exception as exc:
            logger.exception("capture_snapshot failed: %s", exc)
            return None

    def encode_snapshot_bytes(
        self,
        snapshot: Dict[str, Any],
        *,
        compress: Optional[int] = None,
        yield_cb: Any = None,
    ) -> bytes:
        """Encode a detached snapshot. Safe to call outside the inference lock."""
        level = self.compress if compress is None else int(compress)
        return encode_snapshot(snapshot, compress=level, yield_cb=yield_cb)

    def write_blob(
        self,
        org_id: str,
        kind: Union[ModelKind, str],
        payload: Dict[str, Any],
        blob_bytes: bytes,
        *,
        model_meta: Optional[Dict[str, Any]] = None,
    ) -> bool:
        """
        Atomically persist already-serialized model bytes + metadata + index.

        Split from `save()` so the background persister can snapshot/serialize
        outside the store lock and only hold it for the atomic write.
        """
        if payload is None or blob_bytes is None:
            return False
        with self._lock:
            try:
                odir = self.org_dir(org_id)
                odir.mkdir(parents=True, exist_ok=True)
                blob_path = self.model_path(org_id, kind)
                if not self._atomic_bytes_dump(blob_bytes, blob_path):
                    return False

                blob_hash = hashlib.sha256(blob_bytes).hexdigest()

                meta = dict(model_meta) if isinstance(model_meta, dict) else {}
                meta["_store"] = payload.get("_store") or {}
                meta["blob_path"] = str(blob_path)
                meta["blob_size"] = len(blob_bytes)
                meta["blob_hash"] = blob_hash
                if not self._atomic_json_dump(meta, self.meta_path(org_id, kind)):
                    return False
                self._touch_index(
                    org_id, kind, meta,
                    blob_hash=blob_hash,
                    feature_version=getattr(self.settings, "provisioning_feature_version", "1.0.0"),
                )
                return True
            except Exception as exc:
                logger.exception(
                    "write_blob failed org=%s kind=%s: %s", org_id, kind, exc
                )
                return False

    def save(self, model: BaseOnlineModel, *, force: bool = False) -> bool:
        """
        Persist a model instance (export_state → fast ZPM blob + meta json).
        Returns True on success.
        """
        if model is None:
            return False

        org_id = model.org_id
        kind = model.kind

        try:
            payload = self.build_payload(model)
            if payload is None:
                return False
            blob_bytes = self.encode_payload(payload)
            meta = dict(payload.get("meta") or {})
            ok = self.write_blob(
                org_id, kind, payload, blob_bytes, model_meta=meta,
            )
            if not ok:
                return False

            if hasattr(model, "meta") and hasattr(model.meta, "touch_save"):
                model.meta.touch_save()

            logger.info(
                "Saved model org=%s kind=%s path=%s size=%s",
                org_id,
                _kind_stem(kind),
                self.model_path(org_id, kind),
                len(blob_bytes),
            )
            return True
        except Exception as exc:
            logger.exception("save failed org=%s: %s", org_id, exc)
            return False

    def should_save(self, model: BaseOnlineModel, *, force: bool = False) -> bool:
        """
        Throttle disk writes: save every N successful learns (or force).
        """
        if force:
            return True
        n = int(getattr(model, "n_learned", 0) or 0)
        every = max(1, self.save_every_n)
        return n > 0 and n % every == 0

    def save_if_needed(self, model: BaseOnlineModel, *, force: bool = False) -> bool:
        if self.should_save(model, force=force):
            return self.save(model, force=force)
        return False

    # ------------------------------------------------------------------
    # Load
    # ------------------------------------------------------------------

    def load_payload(
        self,
        org_id: str,
        kind: Union[ModelKind, str],
    ) -> Optional[Dict[str, Any]]:
        """Load raw export_state dict, or None if missing/corrupt."""
        path = self.model_path(org_id, kind)
        if not path.exists():
            return None
        try:
            blob = path.read_bytes()
        except OSError as exc:
            logger.warning("Failed to read %s: %s", path, exc)
            return None
        try:
            payload = deserialize_payload(blob)
            if not isinstance(payload, dict):
                logger.warning("Corrupt model payload (not dict): %s", path)
                return None
            return payload
        except Exception as exc:
            logger.warning("Failed to load %s: %s", path, exc)
            return None

    def load_into(
        self,
        model: BaseOnlineModel,
        *,
        kind: Optional[Union[ModelKind, str]] = None,
    ) -> bool:
        """
        Load disk state into an existing model instance via import_state.
        """
        org_id = model.org_id
        use_kind = kind or model.kind
        payload = self.load_payload(org_id, use_kind)
        if payload is None:
            return False
        try:
            # strip store envelope if present — import_state expects model format
            model.import_state(payload)
            logger.info(
                "Loaded model into instance org=%s kind=%s n_learned=%s",
                org_id,
                _kind_stem(use_kind),
                getattr(model, "n_learned", "?"),
            )
            return True
        except Exception as exc:
            logger.exception("import_state failed org=%s: %s", org_id, exc)
            return False

    def exists(self, org_id: str, kind: Union[ModelKind, str]) -> bool:
        return self.model_path(org_id, kind).exists()

    # ------------------------------------------------------------------
    # Meta / inventory (fast, no full model load)
    # ------------------------------------------------------------------

    def load_meta(self, org_id: str, kind: Union[ModelKind, str]) -> Optional[Dict[str, Any]]:
        path = self.meta_path(org_id, kind)
        if not path.exists():
            return None
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            logger.warning("meta read failed %s: %s", path, exc)
            return None

    def list_orgs(self) -> List[str]:
        if not self.root.exists():
            return []
        orgs: List[str] = []
        for p in sorted(self.root.iterdir()):
            if p.is_dir() and p.name.startswith("org_"):
                # best-effort reverse: read index or any meta for org_id field
                org_id = self._resolve_org_id_from_dir(p)
                orgs.append(org_id)
        return orgs

    def list_entries(self, org_id: Optional[str] = None) -> List[StoreEntry]:
        entries: List[StoreEntry] = []
        org_ids = [org_id] if org_id else self.list_orgs()
        for oid in org_ids:
            odir = self.org_dir(oid)
            if not odir.exists():
                continue
            for blob in odir.glob("*.joblib"):
                kind = blob.stem
                mpath = odir / f"{kind}.meta.json"
                meta = None
                if mpath.exists():
                    try:
                        meta = json.loads(mpath.read_text(encoding="utf-8"))
                    except Exception:
                        meta = None
                st = blob.stat()
                entries.append(
                    StoreEntry(
                        org_id=oid,
                        kind=kind,
                        path=str(blob),
                        meta_path=str(mpath) if mpath.exists() else None,
                        exists=True,
                        size_bytes=st.st_size,
                        mtime=st.st_mtime,
                        meta=meta,
                    )
                )
        return entries

    def _resolve_org_id_from_dir(self, odir: Path) -> str:
        idx = odir / "_index.json"
        if idx.exists():
            try:
                data = json.loads(idx.read_text(encoding="utf-8"))
                if data.get("org_id"):
                    return str(data["org_id"])
            except Exception:
                pass
        for meta_file in odir.glob("*.meta.json"):
            try:
                data = json.loads(meta_file.read_text(encoding="utf-8"))
                if data.get("org_id"):
                    return str(data["org_id"])
            except Exception:
                continue
        # fallback: folder name without org_ prefix
        name = odir.name
        return name[4:] if name.startswith("org_") else name

    # ------------------------------------------------------------------
    # Model validation
    # ------------------------------------------------------------------

    def validate_model_kind(
        self,
        org_id: str,
        kind: Union[ModelKind, str],
    ) -> Tuple[bool, str]:
        """
        Check whether a single model kind's artifacts are valid.
        Returns (is_valid, reason).
        """
        stem = _kind_stem(kind)
        blob = self.model_path(org_id, kind)
        meta = self.meta_path(org_id, kind)

        if not blob.exists():
            return False, f"missing blob: {stem}.joblib"
        if blob.stat().st_size == 0:
            return False, f"empty blob: {stem}.joblib"

        if not meta.exists():
            return False, f"missing meta: {stem}.meta.json"
        if meta.stat().st_size == 0:
            return False, f"empty meta: {stem}.meta.json"

        try:
            meta_data = json.loads(meta.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            return False, f"corrupt meta: {stem}.meta.json"

        if not isinstance(meta_data, dict):
            return False, f"meta not a dict: {stem}.meta.json"

        stored_hash = meta_data.get("blob_hash", "")
        if stored_hash:
            actual = _compute_file_hash(blob)
            if actual and actual != stored_hash:
                return False, f"hash mismatch for {stem}.joblib"

        return True, "ok"

    def validate_model(self, org_id: str) -> Tuple[bool, str]:
        """
        Check whether a complete org model (all required kinds) is valid.
        Returns (is_valid, reason).
        """
        odir = self.org_dir(org_id)
        if not odir.exists():
            return False, "org directory does not exist"

        for kind in _REQUIRED_MODEL_KINDS:
            ok, reason = self.validate_model_kind(org_id, kind)
            if not ok:
                return False, reason

        return True, "ok"

    # ------------------------------------------------------------------
    # Training-run bookkeeping (model versioning)
    # ------------------------------------------------------------------

    def read_index(self, org_id: str) -> Dict[str, Any]:
        """Return the org index document, or an empty dict when missing/corrupt."""
        path = self.index_path(org_id)
        if not path.exists():
            return {}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            logger.warning("index read failed %s: %s", path, exc)
            return {}
        return data if isinstance(data, dict) else {}

    def model_version(self, org_id: str) -> Optional[int]:
        """Current model version for the org, or None when never trained."""
        raw = self.read_index(org_id).get("version")
        try:
            version = int(raw)
        except (TypeError, ValueError):
            return None
        return version if version > 0 else None

    def record_training_run(
        self,
        org_id: str,
        *,
        source: str,
        samples_used: int = 0,
        size_profile: Optional[str] = None,
    ) -> Optional[int]:
        """
        Register a completed training run and bump the organization model version.

        Returns the new version, or None when the index could not be written.
        The version is monotonic per organization and is what the admin status
        API reports to the backend.
        """
        with self._lock:
            try:
                index = self.read_index(org_id)
                try:
                    current = int(index.get("version", 0))
                except (TypeError, ValueError):
                    current = 0

                version = current + 1
                index["org_id"] = org_id
                index["version"] = version
                index["trained_at"] = time.time()
                index["training_source"] = source
                index["samples_used"] = int(samples_used)
                index["updated_at"] = time.time()
                if size_profile:
                    index["size_profile"] = size_profile

                if not self._atomic_json_dump(index, self.index_path(org_id)):
                    return None
                return version
            except Exception as exc:
                logger.exception("record_training_run failed org=%s: %s", org_id, exc)
                return None

    # ------------------------------------------------------------------
    # Template provisioning
    # ------------------------------------------------------------------

    def provision_from_template(
        self,
        org_id: str,
        size_profile: str,
    ) -> ProvisionResult:
        """
        Copy a pre-trained base model template into an org's directory.

        Idempotent: skips if a valid model already exists for the org.
        """
        size_profile = (size_profile or "").strip().lower()
        if size_profile not in {"small", "medium", "large"}:
            return ProvisionResult(
                success=False, org_id=org_id, size_profile=size_profile,
                reason=f"unsupported size profile: {size_profile}",
            )

        template_dir = Path(self.settings.base_models_dir_resolved) / size_profile
        if not template_dir.exists():
            return ProvisionResult(
                success=False, org_id=org_id, size_profile=size_profile,
                reason=f"template directory not found: {template_dir}",
            )

        if self._is_valid_org_model(org_id):
            return ProvisionResult(
                success=True, org_id=org_id, size_profile=size_profile,
                skipped=True, reason="valid model already exists",
            )

        odir = self.org_dir(org_id)
        if not self._is_path_within_root(odir, self.root):
            return ProvisionResult(
                success=False, org_id=org_id, size_profile=size_profile,
                reason="unsafe org directory path",
            )

        with self._lock:
            try:
                odir.mkdir(parents=True, exist_ok=True)

                kinds_to_copy = list(_REQUIRED_MODEL_KINDS)
                files_to_copy: List[Tuple[Path, Path]] = []

                for kind in kinds_to_copy:
                    src_blob = template_dir / f"{_kind_stem(kind)}.joblib"
                    src_meta = template_dir / f"{_kind_stem(kind)}.meta.json"
                    if not src_blob.exists():
                        return ProvisionResult(
                            success=False, org_id=org_id, size_profile=size_profile,
                            reason=f"template missing blob: {_kind_stem(kind)}.joblib",
                        )
                    files_to_copy.append((src_blob, self.model_path(org_id, kind)))
                    if src_meta.exists():
                        files_to_copy.append((src_meta, self.meta_path(org_id, kind)))

                staging: List[Path] = []
                try:
                    for src, dest in files_to_copy:
                        fd, tmp_name = tempfile.mkstemp(
                            dir=str(dest.parent),
                            prefix=f".{dest.stem}.",
                            suffix=".staging",
                        )
                        os.close(fd)
                        tmp_path = Path(tmp_name)
                        shutil.copy2(str(src), str(tmp_path))
                        os.replace(str(tmp_path), str(dest))
                        staging.append(dest)

                    index = self._build_provisioned_index(
                        org_id, size_profile, template_dir, staging,
                    )
                    idx_path = self.index_path(org_id)
                    if not self._atomic_json_dump(index, idx_path):
                        raise RuntimeError("failed to write org index")

                    valid, reason = self.validate_model(org_id)
                    if not valid:
                        self._cleanup_org_files(odir)
                        return ProvisionResult(
                            success=False, org_id=org_id, size_profile=size_profile,
                            reason=f"post-provision validation failed: {reason}",
                        )

                except Exception:
                    self._cleanup_org_files(odir)
                    raise

                logger.info(
                    "Provisioned org=%s from template size=%s", org_id, size_profile,
                )
                return ProvisionResult(
                    success=True, org_id=org_id, size_profile=size_profile,
                )

            except Exception as exc:
                logger.exception(
                    "provision_from_template failed org=%s: %s", org_id, exc,
                )
                return ProvisionResult(
                    success=False, org_id=org_id, size_profile=size_profile,
                    reason=str(exc),
                )

    def _is_valid_org_model(self, org_id: str) -> bool:
        ok, _ = self.validate_model(org_id)
        return ok

    @staticmethod
    def _is_path_within_root(path: Path, root: Path) -> bool:
        try:
            path.resolve().relative_to(root.resolve())
            return True
        except ValueError:
            return False

    def _build_provisioned_index(
        self,
        org_id: str,
        size_profile: str,
        template_dir: Path,
        copied_files: List[Path],
    ) -> Dict[str, Any]:
        template_index_path = template_dir / "_index.json"
        index: Dict[str, Any] = {"org_id": org_id, "models": {}, "updated_at": time.time()}
        if template_index_path.exists():
            try:
                loaded = json.loads(template_index_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    index = loaded
            except Exception:
                pass

        index["org_id"] = org_id
        index["updated_at"] = time.time()

        models = index.setdefault("models", {})
        for kind in _REQUIRED_MODEL_KINDS:
            stem = _kind_stem(kind)
            blob_path = self.root / self.org_dir(org_id).name / f"{stem}.joblib"
            if not blob_path.exists():
                for f in copied_files:
                    if f.name == f"{stem}.joblib":
                        blob_path = f
                        break

            if blob_path.exists():
                models[stem] = {
                    "kind": stem,
                    "blob_size": blob_path.stat().st_size,
                    "hash": _compute_file_hash(blob_path),
                    "saved_at": time.time(),
                }

        fv = getattr(self.settings, "provisioning_feature_version", "1.0.0")
        index["feature_version"] = fv
        index["source"] = "template"
        index["size_profile"] = size_profile
        index["provisioned_at"] = time.time()

        return index

    @staticmethod
    def _cleanup_org_files(odir: Path) -> None:
        if not odir.exists():
            return
        for f in odir.iterdir():
            try:
                if f.is_file():
                    f.unlink()
            except OSError:
                pass
        try:
            if odir.exists() and not any(odir.iterdir()):
                odir.rmdir()
        except OSError:
            pass

    # ------------------------------------------------------------------
    # Delete / maintenance
    # ------------------------------------------------------------------

    def delete(self, org_id: str, kind: Optional[Union[ModelKind, str]] = None) -> int:
        """
        Delete one kind or all kinds for an org.
        Returns number of files removed.
        """
        removed = 0
        with self._lock:
            odir = self.org_dir(org_id)
            if not odir.exists():
                return 0
            if kind is not None:
                targets = [
                    self.model_path(org_id, kind),
                    self.meta_path(org_id, kind),
                ]
            else:
                targets = list(odir.glob("*"))
            for t in targets:
                try:
                    if t.is_file():
                        t.unlink()
                        removed += 1
                except OSError as exc:
                    logger.warning("delete failed %s: %s", t, exc)
            # remove dir if empty
            try:
                if odir.exists() and not any(odir.iterdir()):
                    odir.rmdir()
            except OSError:
                pass
        return removed

    def disk_usage(self) -> Dict[str, Any]:
        total = 0
        files = 0
        if self.root.exists():
            for p in self.root.rglob("*"):
                if p.is_file():
                    files += 1
                    try:
                        total += p.stat().st_size
                    except OSError:
                        pass
        return {
            "root": str(self.root),
            "files": files,
            "bytes": total,
            "mb": round(total / (1024 * 1024), 3),
        }

    # ------------------------------------------------------------------
    # Atomic I/O
    # ------------------------------------------------------------------

    def _atomic_bytes_dump(self, data: bytes, dest: Path) -> bool:
        dest.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(
            dir=str(dest.parent),
            prefix=f".{dest.stem}.",
            suffix=".tmp",
        )
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(str(tmp_path), str(dest))
            return True
        except Exception as exc:
            logger.exception("atomic bytes dump failed → %s: %s", dest, exc)
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass
            return False

    def _atomic_joblib_dump(self, obj: Any, dest: Path) -> bool:
        dest.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(
            dir=str(dest.parent),
            prefix=f".{dest.stem}.",
            suffix=".tmp",
        )
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            joblib.dump(obj, tmp_path, compress=self.compress)
            os.replace(str(tmp_path), str(dest))
            return True
        except Exception as exc:
            logger.exception("atomic joblib dump failed → %s: %s", dest, exc)
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass
            return False

    def _atomic_json_dump(self, obj: Any, dest: Path) -> bool:
        dest.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(
            dir=str(dest.parent),
            prefix=f".{dest.stem}.",
            suffix=".tmp",
        )
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            tmp_path.write_text(
                json.dumps(obj, ensure_ascii=False, indent=2, default=str),
                encoding="utf-8",
            )
            os.replace(str(tmp_path), str(dest))
            return True
        except Exception as exc:
            logger.warning("atomic json dump failed → %s: %s", dest, exc)
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass
            return False

    def _touch_index(
        self,
        org_id: str,
        kind: Union[ModelKind, str],
        meta: Dict[str, Any],
        *,
        blob_hash: str = "",
        feature_version: str = "",
        source: str = "",
    ) -> None:
        path = self.index_path(org_id)
        index: Dict[str, Any] = {"org_id": org_id, "models": {}, "updated_at": time.time()}
        if path.exists():
            try:
                index = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(index, dict):
                    index = {"org_id": org_id, "models": {}, "updated_at": time.time()}
            except Exception:
                pass
        models = index.setdefault("models", {})
        kind_entry: Dict[str, Any] = {
            "kind": _kind_stem(kind),
            "n_learned": meta.get("n_learned"),
            "state": meta.get("state"),
            "version": meta.get("version"),
            "saved_at": (meta.get("_store") or {}).get("saved_at"),
            "blob_size": meta.get("blob_size"),
        }
        if blob_hash:
            kind_entry["hash"] = blob_hash
        models[_kind_stem(kind)] = kind_entry
        index["org_id"] = org_id
        index["updated_at"] = time.time()
        if feature_version:
            index["feature_version"] = feature_version
        if source:
            index["source"] = source
            if source == "template":
                index.setdefault("provisioned_at", time.time())
        self._atomic_json_dump(index, path)


# =============================================================================
# Module singleton
# =============================================================================

_store: Optional[ModelStore] = None
_store_lock = threading.Lock()


def get_model_store(settings: Optional[Settings] = None) -> ModelStore:
    global _store
    with _store_lock:
        if _store is None:
            _store = ModelStore(settings=settings)
        return _store


def init_model_store(settings: Optional[Settings] = None) -> ModelStore:
    global _store
    with _store_lock:
        _store = ModelStore(settings=settings)
        return _store


__all__ = [
    "ModelStore",
    "StoreEntry",
    "ProvisionResult",
    "get_model_store",
    "init_model_store",
]