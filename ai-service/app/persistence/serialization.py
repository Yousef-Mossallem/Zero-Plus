# app/persistence/serialization.py
# ============================================================
# Zero Plus — AI Service
# Fast, safe model payload serialization
#
# Formats:
#   ZPM0  raw pickle (protocol 5) — fastest, largest
#   ZPM1  zlib-compressed pickle  — small payloads (surge, generic)
#   ZPM2  chunked HST payload     — per-tree zlib-compressed pickle chunks
#   ZPM3  chunked HST payload     — per-tree raw pickle chunks
#   legacy joblib blobs           — detected and loaded transparently
#
# Why chunked HST:
#   A river HalfSpaceTrees model is ~8 MB of nested PaddedBranch nodes.
#   Serializing it in one shot takes ~500 ms and holds the GIL for the whole
#   duration, stalling every request in the process. Serializing one tree per
#   chunk keeps each GIL slice to ~10 ms and lets the background persister
#   yield between chunks, so request latency stays flat while saving.
# ============================================================

from __future__ import annotations

import io
import pickle
import zlib
from typing import Any, Callable, Dict, Optional

MAGIC_RAW = b"ZPM0"
MAGIC_ZLIB = b"ZPM1"
MAGIC_CHUNKED = b"ZPM2"
MAGIC_CHUNKED_RAW = b"ZPM3"

MAGICS = (MAGIC_RAW, MAGIC_ZLIB, MAGIC_CHUNKED, MAGIC_CHUNKED_RAW)

PICKLE_PROTOCOL = 5
DEFAULT_COMPRESS_LEVEL = 3


def _clamp_level(compress: Any) -> int:
    try:
        level = int(compress)
    except (TypeError, ValueError):
        level = DEFAULT_COMPRESS_LEVEL
    return max(0, min(9, level))


def _is_half_space_trees(obj: Any) -> bool:
    """Duck-typed check for river.anomaly.HalfSpaceTrees (no import cost)."""
    return (
        type(obj).__name__ == "HalfSpaceTrees"
        and hasattr(obj, "trees")
        and hasattr(obj, "n_trees")
        and hasattr(obj, "height")
        and hasattr(obj, "window_size")
    )


def is_chunked_blob(blob: bytes) -> bool:
    return blob[:4] in (MAGIC_CHUNKED, MAGIC_CHUNKED_RAW)


def is_new_format(blob: bytes) -> bool:
    return blob[:4] in MAGICS


# =============================================================================
# Serialize
# =============================================================================

def serialize_payload(
    payload: Any,
    *,
    compress: int = DEFAULT_COMPRESS_LEVEL,
    yield_cb: Optional[Callable[[], None]] = None,
    snapshot: Optional[Dict[str, Any]] = None,
) -> bytes:
    """
    Serialize a model export payload to bytes.

    `snapshot` may carry a detached snapshot produced by `snapshot_payload()`
    while the owning model was locked. When supplied, no live model object is
    touched here, so encoding can safely run outside the inference lock.

    `yield_cb` is invoked between HST tree chunks so a background thread can
    release the GIL between chunks (keeps request latency smooth while saving).
    """
    snap = snapshot if snapshot is not None else snapshot_payload(payload)
    return encode_snapshot(snap, compress=compress, yield_cb=yield_cb)


# =============================================================================
# Two-phase snapshot / encode
#
# River mutates HalfSpaceTrees node counters IN PLACE during learn_one, so a
# shallow reference to the live model is not a safe snapshot: encoding it
# outside the inference lock would read a torn tree state. These two helpers
# split the work so the lock only covers materializing bytes, and the
# expensive, GIL-releasing compression plus disk I/O happens afterwards.
# =============================================================================

def capture_hst_snapshot(river_model: Any) -> Dict[str, Any]:
    """
    Capture a detached snapshot of a HalfSpaceTrees model.

    MUST be called while the owning model is locked. Returns per-tree raw
    pickle chunks plus the scalar metadata needed to rebuild the model.
    """
    chunks = [
        pickle.dumps(tree, protocol=PICKLE_PROTOCOL)
        for tree in list(getattr(river_model, "trees", None) or [])
    ]
    return {
        "n_trees": int(river_model.n_trees),
        "height": int(river_model.height),
        "window_size": int(river_model.window_size),
        "seed": getattr(river_model, "seed", None),
        "limits": dict(getattr(river_model, "limits", {}) or {}),
        "rng": pickle.dumps(river_model.rng, protocol=PICKLE_PROTOCOL),
        "counter": int(getattr(river_model, "counter", 0)),
        "_first_window": bool(getattr(river_model, "_first_window", True)),
        "chunks": chunks,
    }


def snapshot_payload(payload: Any) -> Dict[str, Any]:
    """
    Materialize a detached, encodable snapshot of an export payload.

    MUST be called while the owning model is locked. The returned dict holds
    only bytes and plain scalars — no reference to any live model object — so
    it stays stable after the lock is released.
    """
    algo = payload.get("algorithm") if isinstance(payload, dict) else None
    river_model = algo.get("river_model") if isinstance(algo, dict) else None

    if _is_half_space_trees(river_model):
        shallow = dict(payload)
        algo_copy = dict(algo)
        algo_copy.pop("river_model", None)
        shallow["algorithm"] = algo_copy
        return {
            "kind": "hst",
            "payload": shallow,
            "hst": capture_hst_snapshot(river_model),
        }

    return {"kind": "raw", "raw": pickle.dumps(payload, protocol=PICKLE_PROTOCOL)}


def encode_snapshot(
    snapshot: Dict[str, Any],
    *,
    compress: int = DEFAULT_COMPRESS_LEVEL,
    yield_cb: Optional[Callable[[], None]] = None,
) -> bytes:
    """
    Encode a detached snapshot produced by `snapshot_payload()`.

    Safe to call outside the inference lock. Compression and container
    assembly happen here and `yield_cb` fires between chunks.
    """
    level = _clamp_level(compress)
    if snapshot.get("kind") == "hst":
        return _assemble_chunked_hst(snapshot["payload"], snapshot["hst"], level, yield_cb)

    raw = snapshot["raw"]
    if level <= 0:
        return MAGIC_RAW + raw
    return MAGIC_ZLIB + zlib.compress(raw, level)


def _assemble_chunked_hst(
    shallow: Dict[str, Any],
    hst_meta: Dict[str, Any],
    level: int,
    yield_cb: Optional[Callable[[], None]],
) -> bytes:
    chunks = []
    for raw_tree in hst_meta.get("chunks") or []:
        chunks.append(zlib.compress(raw_tree, level) if level > 0 else raw_tree)
        if yield_cb is not None:
            yield_cb()

    container = {
        "payload": shallow,
        "hst": dict(hst_meta, chunks=chunks, compressed=level > 0),
    }
    if yield_cb is not None:
        yield_cb()
    magic = MAGIC_CHUNKED if level > 0 else MAGIC_CHUNKED_RAW
    return magic + pickle.dumps(container, protocol=PICKLE_PROTOCOL)


# =============================================================================
# Deserialize
# =============================================================================

def deserialize_payload(blob: bytes) -> Any:
    """Deserialize any supported blob (ZPM0-3 or legacy joblib)."""
    if not isinstance(blob, (bytes, bytearray, memoryview)):
        raise TypeError("model blob must be bytes-like")
    data = bytes(blob)
    magic = data[:4]

    if magic == MAGIC_RAW:
        return pickle.loads(data[4:])
    if magic == MAGIC_ZLIB:
        return pickle.loads(zlib.decompress(data[4:]))
    if magic in (MAGIC_CHUNKED, MAGIC_CHUNKED_RAW):
        return _deserialize_chunked_hst(
            data[4:], compressed=(magic == MAGIC_CHUNKED)
        )

    # Legacy joblib artifact (written by older service versions or tests)
    import joblib

    return joblib.load(io.BytesIO(data))


def _deserialize_chunked_hst(body: bytes, *, compressed: bool) -> Dict[str, Any]:
    container = pickle.loads(body)
    if not isinstance(container, dict) or "payload" not in container or "hst" not in container:
        raise ValueError("corrupt chunked model container")

    payload = container["payload"]
    if not isinstance(payload, dict):
        raise ValueError("corrupt chunked model payload")

    hm = container["hst"]
    from river.anomaly import HalfSpaceTrees

    river_model = HalfSpaceTrees(
        n_trees=int(hm["n_trees"]),
        height=int(hm["height"]),
        window_size=int(hm["window_size"]),
        limits=dict(hm.get("limits") or {}),
        seed=hm.get("seed"),
    )

    trees = []
    for chunk in hm.get("chunks") or []:
        raw = zlib.decompress(chunk) if compressed else chunk
        trees.append(pickle.loads(raw))

    river_model.trees = trees
    # River keeps a flat DFS node list per tree that shares node objects with
    # `trees`; rebuild it instead of serializing the same nodes twice.
    river_model._tree_nodes = [list(tree.iter_dfs()) for tree in trees]
    river_model.rng = pickle.loads(hm["rng"])
    river_model.counter = int(hm.get("counter", 0))
    river_model._first_window = bool(hm.get("_first_window", True))

    algo = dict(payload.get("algorithm") or {})
    algo["river_model"] = river_model
    payload["algorithm"] = algo
    return payload


__all__ = [
    "MAGIC_RAW",
    "MAGIC_ZLIB",
    "MAGIC_CHUNKED",
    "MAGIC_CHUNKED_RAW",
    "serialize_payload",
    "capture_hst_snapshot",
    "snapshot_payload",
    "encode_snapshot",
    "deserialize_payload",
    "is_new_format",
    "is_chunked_blob",
]
