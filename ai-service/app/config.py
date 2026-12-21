# app/config.py
# ============================================================
# Zero Plus — AI Service
# Central configuration (Pydantic Settings)
# Reads from environment / .env and exposes typed settings
# ============================================================

from functools import lru_cache
from pathlib import Path
from typing import List

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """
    All runtime configuration for the AI Service.
    Values are loaded from environment variables or a .env file.
    """

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    # ---------- Application ----------
    app_name: str = Field(default="zero-plus-ai", description="Service name")
    app_env: str = Field(default="development", description="development | staging | production")
    app_host: str = Field(default="0.0.0.0")
    app_port: int = Field(default=8001, ge=1, le=65535)
    app_debug: bool = Field(default=True)
    log_level: str = Field(default="INFO")

    # ---------- Security ----------
    ai_internal_token: str = Field(
        default="",
        description="Shared secret between Gateway and AI Service. Empty = no check yet.",
    )

    # ---------- Redis ----------
    redis_host: str = Field(default="127.0.0.1")
    redis_port: int = Field(default=6379, ge=1, le=65535)
    redis_db: int = Field(default=0, ge=0, le=15)
    redis_password: str = Field(default="")
    redis_ssl: bool = Field(default=False)

    ai_cache_ttl_sec: int = Field(default=10, ge=1, le=300, description="Cache TTL for /analyze results")
    session_ttl_sec: int = Field(default=1800, ge=60, description="How long we remember a session")
    session_history_size: int = Field(default=20, ge=5, le=100, description="Feature vectors kept per session")

    # ---------- Model persistence ----------
    model_store_path: str = Field(default="./models_store")
    model_save_every_n: int = Field(default=50, ge=1, description="Persist model every N learn_one calls")

    # ---------- Model registry lifecycle (RAM-first) ----------
    max_orgs_in_memory: int = Field(
        default=128, ge=8, le=10000,
        description="Maximum organization model bundles kept in memory (LRU eviction beyond this).",
    )
    model_max_memory_mb: float = Field(
        default=512.0, ge=0.0, le=1_048_576.0,
        description="Approximate in-memory model budget in MB (0 disables memory-based eviction).",
    )
    model_preload_on_startup: bool = Field(
        default=True,
        description="Preload valid organization models from disk into RAM at startup.",
    )
    model_preload_max_orgs: int = Field(
        default=0, ge=0, le=10000,
        description="Maximum orgs to preload at startup (0 = use max_orgs_in_memory).",
    )
    missing_model_cache_ttl_sec: float = Field(
        default=2.0, ge=0.0, le=60.0,
        description="Negative-cache TTL for organizations with no model on disk.",
    )
    behavior_missing_cache_ttl_sec: float = Field(
        default=2.0, ge=0.0, le=60.0,
        description="Negative-cache TTL for organizations without a behavior artifact.",
    )

    # ---------- Background model persistence ----------
    model_persist_enabled: bool = Field(
        default=True,
        description="Persist dirty models in a background worker instead of on the request path.",
    )
    model_persist_interval_sec: float = Field(
        default=30.0, ge=0.05, le=3600.0,
        description="Periodic checkpoint interval for dirty org models.",
    )
    model_persist_queue_size: int = Field(
        default=256, ge=1, le=100_000,
        description="Bounded number of pending organization saves in the persister queue.",
    )
    model_persist_workers: int = Field(
        default=1, ge=1, le=8,
        description="Number of background persistence worker threads.",
    )
    model_persist_max_retries: int = Field(
        default=3, ge=0, le=10,
        description="Maximum retries for a failed background model save.",
    )
    model_persist_retry_backoff_sec: float = Field(
        default=0.5, ge=0.0, le=60.0,
        description="Base exponential backoff between save retries (seconds).",
    )
    model_persist_yield_sleep_sec: float = Field(
        default=0.001, ge=0.0, le=0.05,
        description=(
            "Sleep between chunked-serialization chunks so the persistence "
            "thread releases the GIL and in-flight requests can run. 0 disables "
            "yielding (previous behaviour)."
        ),
    )

    # ---------- Safe background learning ----------
    background_learning_enabled: bool = Field(
        default=True,
        description="Learn eligible /analyze samples in bounded background workers instead of on the request path.",
    )
    learning_queue_size: int = Field(
        default=10_000, ge=1, le=1_000_000,
        description="Bounded number of pending samples in the background learning queue.",
    )
    learning_workers: int = Field(
        default=1, ge=1, le=16,
        description="Number of background learning worker threads.",
    )
    learning_max_attempts: int = Field(
        default=3, ge=1, le=10,
        description="Maximum attempts for a failed background learning sample.",
    )
    learning_shutdown_timeout_sec: float = Field(
        default=10.0, ge=0.1, le=120.0,
        description="Maximum seconds to wait for queued learning samples during shutdown.",
    )
    learning_max_anomaly_score: float = Field(
        default=0.70, ge=0.0, le=1.0,
        description="Samples with anomaly score above this are never used for online learning.",
    )

    # ---------- Behavior detection lifecycle ----------
    behavior_learning_enabled: bool = Field(
        default=True,
        description="Collect eligible behavior observations and train/update org behavior models in the background.",
    )
    behavior_buffer_size: int = Field(
        default=2000, ge=50, le=50_000,
        description="Maximum number of pending clean behavior observations kept per organization.",
    )
    behavior_buffer_ttl_sec: int = Field(
        default=2_592_000, ge=600, le=7_776_000,
        description="How long pending behavior observations survive without new traffic.",
    )
    behavior_min_samples_for_training: int = Field(
        default=100, ge=10, le=100_000,
        description="Minimum eligible real behavior observations required before training/publishing an org model.",
    )
    behavior_training_interval_sec: float = Field(
        default=30.0, ge=0.05, le=3600.0,
        description="How often the background behavior training worker evaluates organizations.",
    )
    behavior_training_cooldown_sec: int = Field(
        default=3600, ge=0, le=604_800,
        description="Minimum seconds between two behavior training runs for the same organization.",
    )
    behavior_training_max_orgs_per_cycle: int = Field(
        default=25, ge=1, le=500,
        description="Maximum organizations evaluated by the behavior worker in one cycle.",
    )
    behavior_training_queue_size: int = Field(
        default=512, ge=1, le=100_000,
        description="Bounded in-process notification queue for the behavior training worker.",
    )
    behavior_training_max_samples: int = Field(
        default=5000, ge=100, le=100_000,
        description="Maximum pending behavior observations read per training run.",
    )
    behavior_training_shutdown_timeout_sec: float = Field(
        default=10.0, ge=0.1, le=120.0,
        description="Maximum seconds to wait for an in-flight behavior training run during shutdown.",
    )
    behavior_high_threshold: float = Field(
        default=0.75, ge=0.0, le=1.0,
        description="Behavior anomaly score at/above which ACTIVE mode escalates the recommendation.",
    )
    behavior_medium_threshold: float = Field(
        default=0.50, ge=0.0, le=1.0,
        description="Behavior anomaly score at/above which ACTIVE mode may raise a sensitive-path monitor.",
    )

    # ---------- Provisioning ----------
    base_models_dir: str = Field(
        default="",
        description="Directory containing pre-trained base model templates (small/medium/large). Empty = auto under model_store_path.",
    )
    max_concurrent_training: int = Field(
        default=1, ge=1, le=8,
        description="Maximum concurrent training operations allowed on this instance.",
    )
    max_training_duration_sec: int = Field(
        default=1800, ge=60, le=7200,
        description="Maximum seconds a single training operation may run before being timed out.",
    )
    provisioning_feature_version: str = Field(
        default="1.0.0",
        description="Feature version stamp stored in model metadata on provision/save.",
    )

    # ---------- Administrative API ----------
    admin_api_key: str = Field(
        default="",
        description="Shared secret for admin API endpoints. Empty = admin API disabled.",
    )

    # ---------- Decision thresholds ----------
    anomaly_high_threshold: float = Field(default=0.75, ge=0.0, le=1.0)
    anomaly_medium_threshold: float = Field(default=0.45, ge=0.0, le=1.0)
    session_drift_high_threshold: float = Field(default=0.60, ge=0.0, le=1.0)
    session_drift_medium_threshold: float = Field(default=0.35, ge=0.0, le=1.0)
    revoke_on_high_drift: bool = Field(default=True)

    # ---------- Path sensitivity ----------
    high_sensitivity_paths: str = Field(
        default="/login,/checkout,/api/auth,/admin,/wp-login.php,/signin,/signup"
    )
    medium_sensitivity_paths: str = Field(
        default="/api/,/cart,/account,/profile,/payment"
    )

    # ---------- Initial training ----------
    default_org_size: str = Field(default="medium", description="small | medium | large")

    # ---------- Traffic-driven retraining ----------
    retraining_enabled: bool = Field(
        default=True,
        description="Run the background scheduler that retrains organization models from collected traffic.",
    )
    retraining_check_interval_sec: int = Field(
        default=300, ge=30, le=86_400,
        description="How often the retraining scheduler evaluates organizations.",
    )
    retraining_min_new_samples: int = Field(
        default=200, ge=10, le=100_000,
        description="Minimum traffic samples collected since the last training run before retraining is eligible.",
    )
    retraining_cooldown_sec: int = Field(
        default=21_600, ge=60, le=2_592_000,
        description="Minimum seconds between two training runs for the same organization.",
    )
    retraining_buffer_size: int = Field(
        default=1000, ge=50, le=50_000,
        description="Maximum number of traffic samples retained per organization.",
    )
    retraining_buffer_ttl_sec: int = Field(
        default=604_800, ge=600, le=2_592_000,
        description="How long collected traffic samples survive without new traffic.",
    )
    retraining_max_orgs_per_cycle: int = Field(
        default=25, ge=1, le=500,
        description="Maximum organizations evaluated by the scheduler in one cycle.",
    )

    # ---------- Optional Backend ----------
    backend_base_url: str = Field(default="http://127.0.0.1:3000")
    backend_internal_token: str = Field(default="")

    # ---------- CORS ----------
    cors_origins: str = Field(default="http://localhost:5173,http://127.0.0.1:5173")

    # ------------------------------------------------------------------
    # Derived helpers (not env vars)
    # ------------------------------------------------------------------

    @property
    def high_sensitivity_path_list(self) -> List[str]:
        return [p.strip() for p in self.high_sensitivity_paths.split(",") if p.strip()]

    @property
    def medium_sensitivity_path_list(self) -> List[str]:
        return [p.strip() for p in self.medium_sensitivity_paths.split(",") if p.strip()]

    @property
    def cors_origins_list(self) -> List[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def redis_url(self) -> str:
        """Build a Redis connection URL."""
        scheme = "rediss" if self.redis_ssl else "redis"
        auth = f":{self.redis_password}@" if self.redis_password else ""
        return f"{scheme}://{auth}{self.redis_host}:{self.redis_port}/{self.redis_db}"

    @property
    def is_production(self) -> bool:
        return self.app_env.lower() == "production"

    @property
    def base_models_dir_resolved(self) -> str:
        """Return the configured base models dir, defaulting to {model_store_path}/_base_models."""
        if self.base_models_dir and self.base_models_dir.strip():
            return self.base_models_dir.strip()
        return str(Path(self.model_store_path).resolve() / "_base_models")

    @field_validator("default_org_size")
    @classmethod
    def validate_org_size(cls, v: str) -> str:
        allowed = {"small", "medium", "large"}
        v = v.lower().strip()
        if v not in allowed:
            raise ValueError(f"default_org_size must be one of {allowed}")
        return v

    @field_validator("log_level")
    @classmethod
    def validate_log_level(cls, v: str) -> str:
        allowed = {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}
        v = v.upper().strip()
        if v not in allowed:
            raise ValueError(f"log_level must be one of {allowed}")
        return v


@lru_cache
def get_settings() -> Settings:
    """
    Cached settings instance.
    Call get_settings() everywhere instead of creating Settings() repeatedly.
    """
    return Settings()