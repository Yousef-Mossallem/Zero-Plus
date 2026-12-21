# app/training/datasets.py
# ============================================================
# Zero Plus — AI Service
# Synthetic training / evaluation datasets
#
# Design:
#   • Deterministic per (org_id, seed_salt) so retraining is reproducible
#   • Scenario-labelled: clean traffic is used for learning, suspicious and
#     attack scenarios are only used for evaluation (never learned)
#   • Wide feature diversity: browser/API/mobile traffic, missing telemetry
#     blocks, legitimate sensitive paths, noisy-but-clean traffic, multiple
#     attack families (bot, scanner, credential stuffing, tor, burst)
#   • Pure CPU, no I/O
# ============================================================

from __future__ import annotations

import hashlib
import math
import random
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from app.config import Settings
from app.features.feature_extractor import extract_features
from app.models.base_model import FeatureDict
from app.schemas.request import (
    AdvancedFingerprintTelemetry,
    AnalysisPhase,
    AnalyzeRequest,
    ChallengeOutcome,
    ClearancePayload,
    FingerprintAuthPayload,
    HttpMethod,
    IpReputationPayload,
    JsChallengeTelemetry,
    RateLimitPayload,
)

# =============================================================================
# Scenario taxonomy
# =============================================================================

# Scenarios that represent legitimate (clean) traffic. Only these are learned
# by the anomaly / surge models.
CLEAN_KINDS: Tuple[str, ...] = ("normal", "mild", "sensitive_ok")

# Scenarios used for evaluation only. They must never update the baseline.
EVAL_KINDS: Tuple[str, ...] = (
    "suspicious",
    "sensitive_bad",
    "attack_bot",
    "attack_scanner",
    "attack_cred",
    "attack_tor",
)

ALL_KINDS: Tuple[str, ...] = CLEAN_KINDS + EVAL_KINDS


def is_clean_kind(kind: str) -> bool:
    """True when a scenario may be learned as part of the normal baseline."""
    return kind in CLEAN_KINDS


# =============================================================================
# Realistic pools
# =============================================================================

NORMAL_PATHS: Tuple[str, ...] = (
    "/", "/home", "/products", "/products/list", "/products/detail",
    "/blog", "/blog/post", "/blog/category/guides", "/about", "/help", "/faq",
    "/search", "/category/shoes", "/category/books", "/item/view",
    "/static/app.css", "/static/main.js", "/assets/app.js", "/assets/logo.svg",
    "/images/logo.png", "/images/hero.webp", "/favicon.ico", "/robots.txt",
    "/pricing", "/features", "/contact", "/news", "/team", "/careers",
    "/terms", "/privacy", "/docs/getting-started", "/docs/api", "/status",
    "/cart", "/orders", "/account", "/profile",
)

API_PATHS: Tuple[str, ...] = (
    "/api/v1/items", "/api/v1/search", "/api/v1/cart", "/api/v1/orders",
    "/api/v2/data", "/api/me", "/api/v1/feed", "/api/v1/notifications",
    "/api/v1/products", "/api/v1/reviews", "/graphql",
)

SENSITIVE_PATHS: Tuple[str, ...] = (
    "/login", "/signin", "/signup", "/checkout", "/payment", "/billing",
    "/account/security", "/account/settings", "/reset-password",
    "/api/auth", "/api/auth/login", "/api/token", "/api/checkout",
    "/api/payments", "/admin", "/admin/users", "/wp-login.php",
)

SCAN_PATHS: Tuple[str, ...] = (
    "/.env", "/.git/config", "/.git/HEAD", "/config.php", "/config.json",
    "/backup.sql", "/db.sql", "/phpmyadmin", "/phpinfo.php", "/server-status",
    "/actuator/env", "/actuator/health", "/api/v1/../../etc/passwd",
    "/wp-admin/", "/wp-login.php", "/xmlrpc.php", "/admin/config",
    "/.aws/credentials", "/console", "/debug", "/trace", "/metrics",
)

UA_HUMAN: Tuple[str, ...] = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36 Edg/121.0.0.0",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 13_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36 OPR/105.0.0.0",
    "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0",
)

UA_API_CLIENT: Tuple[str, ...] = (
    "okhttp/4.12.0",
    "Dalvik/2.1.0 (Linux; U; Android 13)",
    "MyApp/3.4.1 (iOS 17.1; iPhone15,2)",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
)

UA_BOT: Tuple[str, ...] = (
    "python-requests/2.31.0",
    "python-urllib/3.11",
    "curl/8.0.1",
    "curl/7.88.1",
    "Wget/1.21.3",
    "HeadlessChrome/120.0.0.0",
    "Go-http-client/1.1",
    "Java/17.0.9",
    "masscan/1.0",
    "sqlmap/1.7",
    "Nikto/2.1.6",
    "Nmap Scripting Engine",
    "Scrapy/2.11.0",
    "aiohttp/3.9.1",
    "",
)

NORMAL_JA4: Tuple[str, ...] = (
    "t13d1516h2_8daaf6152771_b1ff8ab2d16f",
    "t13d1517h2_9ebaf7263882_c2ff9ab2d17g",
    "t13d1515h2_7cbaf5041660_a0ee7ba1c05e",
    "t13d1516h2_2f3a9c8d1e4b_7a6f5c4d3e2f",
    "t12d1509h2_5c8e2a1b7f3d_9e0a1b2c3d4e",
    "q13d0312h3_55b375c5d22e_06cda9e17597",
)

NORMAL_COUNTRIES: Tuple[str, ...] = (
    "EG", "US", "DE", "GB", "SA", "AE", "FR", "CA", "NL", "IN", "BR", "JP",
)

DATACENTER_COUNTRIES: Tuple[str, ...] = ("US", "NL", "DE", "SG", "RO", "RU")

ATTACK_IPS: Tuple[str, ...] = (
    "185.220.101.1", "45.142.212.1", "193.32.162.1", "1.3.3.7",
    "9.9.9.100", "91.108.4.1", "77.111.247.1", "185.220.101.42",
    "45.155.205.233", "193.32.162.77", "198.98.51.189", "171.25.193.20",
)

NORMAL_IP_PREFIXES: Tuple[str, ...] = (
    "88", "78", "41", "31", "5", "90", "94", "62", "102", "156", "176",
    "197", "212",
)


# =============================================================================
# Deterministic RNG helpers
# =============================================================================

def stable_rng(org_id: str, salt: int) -> random.Random:
    h = hashlib.sha256(f"{org_id}:{salt}".encode("utf-8")).hexdigest()
    return random.Random(int(h[:16], 16))


def _pick(rng: random.Random, seq: Sequence) -> Any:
    return seq[rng.randrange(len(seq))]


def _chance(rng: random.Random, p: float) -> bool:
    return rng.random() < p


def _normal_ip(rng: random.Random) -> str:
    p = _pick(rng, NORMAL_IP_PREFIXES)
    return f"{p}.{rng.randint(1, 254)}.{rng.randint(1, 254)}.{rng.randint(1, 254)}"


def _ja4(rng: random.Random, valid: bool = True) -> Optional[str]:
    if not valid and _chance(rng, 0.5):
        return None
    if valid:
        if _chance(rng, 0.08):
            return None
        return _pick(rng, NORMAL_JA4)
    return f"t10d0{rng.randint(100, 999)}h0_{rng.randint(10**11, 10**12 - 1):x}"[:40]


def _timestamp(rng: random.Random, base_ts: float) -> datetime:
    """Timestamp spread across days and hours (drives hour/weekend features)."""
    # base_ts is a virtual event time; jitter it by up to ±14 days while
    # keeping the monotonic event ordering roughly intact.
    jitter_days = rng.uniform(-14.0, 14.0)
    ts = base_ts + jitter_days * 86400.0
    # Windows' datetime.fromtimestamp rejects negative values — clamp to the
    # Unix epoch so direct callers without an event_ts never crash.
    if ts < 1.0:
        ts = 1.0
    return datetime.fromtimestamp(ts, tz=timezone.utc)


# =============================================================================
# Request builder
# =============================================================================

def build_synthetic_request(
    org_id: str,
    *,
    path: str,
    rng: random.Random,
    kind: str = "normal",
    event_ts: Optional[float] = None,
) -> AnalyzeRequest:
    """
    Build one synthetic request for a scenario.

    kind: normal | mild | suspicious | sensitive_ok | sensitive_bad
          attack_bot | attack_scanner | attack_cred | attack_tor
    """
    # ── baseline (human browser) ─────────────────────────────
    method = HttpMethod.GET
    risk = rng.uniform(0, 15)
    ua = _pick(rng, UA_HUMAN)
    ja4 = _ja4(rng, valid=True)
    dev_fp = f"fp_{rng.randint(10**8, 10**9 - 1)}"
    ip = _normal_ip(rng)
    country = _pick(rng, NORMAL_COUNTRIES)
    referer = None
    content_length = 0
    prev_ai = None
    future_applied = None
    clearance_ttl = 60
    fp_source = "cookie"

    iprep = IpReputationPayload(
        score=rng.uniform(0, 15),
        is_tor_exit=False, is_proxy=False,
        is_datacenter=False, is_known_attacker=False,
        country=country,
    )
    rate = RateLimitPayload(
        limited=False,
        current_count=rng.randint(1, 25),
        limit=100, remaining=rng.randint(75, 99),
        window_sec=60,
    )
    fp_auth = FingerprintAuthPayload(
        has_usable_device_fp=True,
        device_fp=dev_fp,
        device_fp_source="cookie",
        ja4=ja4,
        ja4_valid_format=True,
        edge_server_token_ok=True,
    )
    clearance = ClearancePayload(
        present=True, valid=True,
        expired=False, revoked=False,
        ttl_minutes=clearance_ttl, source="cookie",
    )
    js: Optional[JsChallengeTelemetry] = None
    adv: Optional[AdvancedFingerprintTelemetry] = None
    device_fp: Optional[str] = dev_fp

    # ── legitimate variation for normal traffic ──────────────
    if kind == "normal":
        variant = rng.random()
        if variant < 0.18:
            # API / mobile app client: JSON API, no clearance cookie, no JS
            path = _pick(rng, API_PATHS)
            ua = _pick(rng, UA_API_CLIENT)
            method = _pick(rng, [HttpMethod.GET, HttpMethod.GET, HttpMethod.POST])
            fp_source = "header"
            clearance = None
            fp_auth = FingerprintAuthPayload(
                has_usable_device_fp=True,
                device_fp=dev_fp,
                device_fp_source="header",
                ja4=ja4,
                ja4_valid_format=ja4 is not None,
                edge_server_token_ok=True,
            )
            content_length = rng.randint(0, 800) if method == HttpMethod.POST else 0
        elif variant < 0.30:
            # Static asset fetch: very short, often no cookies
            path = _pick(rng, NORMAL_PATHS[:22])
            clearance = None
            js = None
        elif variant < 0.42:
            # First visit: no clearance yet, maybe no device fp
            clearance = ClearancePayload(present=False, valid=False, expired=False, revoked=False)
            if _chance(rng, 0.5):
                device_fp = None
                fp_auth = FingerprintAuthPayload(
                    has_usable_device_fp=False,
                    ja4=ja4,
                    ja4_valid_format=ja4 is not None,
                    edge_server_token_ok=True,
                )
        elif variant < 0.52:
            # Expired clearance but normal browsing
            clearance = ClearancePayload(present=True, valid=False, expired=True, revoked=False, ttl_minutes=0, source="cookie")
        elif variant < 0.62:
            # Search / form submission
            method = HttpMethod.POST
            path = _pick(rng, ["/search", "/contact", "/api/v1/search", "/newsletter"])
            content_length = rng.randint(20, 2000)
        elif variant < 0.72:
            # JS challenge passed on an ordinary page
            js = JsChallengeTelemetry(
                challenged=True, outcome=ChallengeOutcome.PASSED,
                solve_time_ms=rng.uniform(250, 4500),
                suspicion_score=rng.uniform(0.0, 0.2),
                hard_failure=False,
            )
        elif variant < 0.80:
            # Mobile network with slightly higher risk / rate
            risk = rng.uniform(8, 28)
            rate = RateLimitPayload(
                limited=False, current_count=rng.randint(20, 55),
                limit=100, remaining=rng.randint(45, 80), window_sec=60,
            )
        elif variant < 0.88:
            # Continuity: previous AI action applied
            prev_ai = None
            future_applied = _pick(rng, [None, None, None])
            referer = "https://www.google.com/"
        # occasional missing optional blocks (telemetry gaps)
        if _chance(rng, 0.10):
            clearance = None
        if _chance(rng, 0.08):
            iprep = None
        if _chance(rng, 0.06):
            rate = None
        if _chance(rng, 0.05):
            fp_auth = None

    # ── mild: noisy but still clean ──────────────────────────
    elif kind == "mild":
        risk = rng.uniform(15, 38)
        rate = RateLimitPayload(
            limited=False,
            current_count=rng.randint(30, 78),
            limit=100, remaining=rng.randint(10, 50),
            window_sec=60,
        )
        variant = rng.random()
        if variant < 0.30:
            iprep = IpReputationPayload(
                score=rng.uniform(25, 50),
                is_datacenter=True,
                country=_pick(rng, DATACENTER_COUNTRIES),
            )
        elif variant < 0.50:
            # shared office / carrier NAT: many requests from same IP, still human
            rate = RateLimitPayload(
                limited=False, current_count=rng.randint(55, 90),
                limit=100, remaining=rng.randint(5, 30), window_sec=60,
            )
        elif variant < 0.68:
            # proxy / VPN user with otherwise normal browser
            iprep = IpReputationPayload(
                score=rng.uniform(20, 45), is_proxy=True,
                is_datacenter=False, country=country,
            )
        elif variant < 0.82:
            clearance = ClearancePayload(present=True, valid=False, expired=True, revoked=False, ttl_minutes=0, source="cookie")
        if _chance(rng, 0.25):
            method = _pick(rng, [HttpMethod.GET, HttpMethod.POST])
            path = _pick(rng, API_PATHS + NORMAL_PATHS)
            content_length = rng.randint(0, 1500) if method == HttpMethod.POST else 0
        if _chance(rng, 0.12):
            iprep = None

    # ── sensitive_ok: legitimate visitor on login/checkout ───
    elif kind == "sensitive_ok":
        method = _pick(rng, [HttpMethod.GET, HttpMethod.POST, HttpMethod.POST])
        risk = rng.uniform(5, 28)
        content_length = rng.randint(30, 1200) if method == HttpMethod.POST else 0
        js = JsChallengeTelemetry(
            challenged=True,
            outcome=ChallengeOutcome.PASSED,
            solve_time_ms=rng.uniform(300, 5000),
            suspicion_score=rng.uniform(0.0, 0.18),
            hard_failure=False,
        )
        variant = rng.random()
        if variant < 0.25:
            # returning user: valid clearance
            clearance = ClearancePayload(
                present=True, valid=True, expired=False, revoked=False,
                ttl_minutes=rng.randint(15, 120), source="cookie",
            )
        elif variant < 0.40:
            # password reset flow: no clearance yet
            clearance = ClearancePayload(present=False, valid=False, expired=False, revoked=False)
        elif variant < 0.55:
            # API checkout with token
            path = _pick(rng, ["/api/auth/login", "/api/checkout", "/api/payments"])
            ua = _pick(rng, UA_API_CLIENT)
            clearance = None
        if _chance(rng, 0.15):
            iprep = IpReputationPayload(
                score=rng.uniform(10, 30), is_proxy=_chance(rng, 0.4),
                is_datacenter=_chance(rng, 0.3), country=country,
            )

    # ── suspicious ───────────────────────────────────────────
    elif kind == "suspicious":
        risk = rng.uniform(38, 68)
        iprep = IpReputationPayload(
            score=rng.uniform(42, 76),
            is_proxy=True,
            is_datacenter=_chance(rng, 0.6),
            country=_pick(rng, DATACENTER_COUNTRIES),
            geo_anomaly_hint="country_mismatch" if _chance(rng, 0.6) else None,
        )
        rate = RateLimitPayload(
            limited=_chance(rng, 0.25),
            current_count=rng.randint(45, 95),
            limit=100, remaining=rng.randint(5, 55),
            window_sec=60,
        )
        js = JsChallengeTelemetry(
            challenged=True,
            outcome=_pick(rng, [ChallengeOutcome.PASSED, ChallengeOutcome.TIMEOUT, ChallengeOutcome.SKIPPED]),
            solve_time_ms=_pick(rng, [rng.uniform(5, 70), rng.uniform(6000, 26000), 0.0]),
            suspicion_score=rng.uniform(0.35, 0.72),
            hard_failure=_chance(rng, 0.3),
        )
        if _chance(rng, 0.45):
            ua = _pick(rng, UA_BOT + UA_HUMAN[:3])
        if _chance(rng, 0.35):
            method = _pick(rng, [HttpMethod.POST, HttpMethod.GET])
            content_length = rng.randint(0, 2000) if method == HttpMethod.POST else 0
        if _chance(rng, 0.35):
            clearance = ClearancePayload(present=False, valid=False, expired=False, revoked=False)
        if _chance(rng, 0.25):
            fp_auth = FingerprintAuthPayload(
                has_usable_device_fp=False,
                ja4=_ja4(rng, valid=False),
                ja4_valid_format=False,
                edge_server_token_ok=False,
                device_fp_source="none",
            )
            device_fp = None

    # ── sensitive_bad: attack against login/checkout ─────────
    elif kind == "sensitive_bad":
        method = HttpMethod.POST
        risk = rng.uniform(68, 98)
        ua = _pick(rng, UA_BOT + UA_HUMAN[:1])
        ip = _pick(rng, ATTACK_IPS)
        path = path if path in SENSITIVE_PATHS else _pick(rng, SENSITIVE_PATHS)
        ja4 = _ja4(rng, valid=False)
        content_length = rng.randint(20, 600)
        clearance = ClearancePayload(present=False, valid=False, expired=False, revoked=False)
        iprep = IpReputationPayload(
            score=rng.uniform(68, 99),
            is_tor_exit=_chance(rng, 0.4), is_proxy=True,
            is_datacenter=True, is_known_attacker=_chance(rng, 0.7),
            country="XX" if _chance(rng, 0.5) else _pick(rng, DATACENTER_COUNTRIES),
        )
        rate = RateLimitPayload(
            limited=True, current_count=rng.randint(120, 500),
            limit=100, remaining=0, window_sec=60,
        )
        js = JsChallengeTelemetry(
            challenged=True,
            outcome=_pick(rng, [ChallengeOutcome.FAILED, ChallengeOutcome.TIMEOUT]),
            solve_time_ms=rng.uniform(1, 35),
            suspicion_score=rng.uniform(0.8, 1.0),
            hard_failure=True,
        )
        fp_auth = FingerprintAuthPayload(
            has_usable_device_fp=False,
            ja4=ja4,
            ja4_valid_format=False,
            edge_server_token_ok=False,
            device_fp_source="none",
        )
        device_fp = None

    # ── attack_bot ───────────────────────────────────────────
    elif kind == "attack_bot":
        method = _pick(rng, [HttpMethod.GET, HttpMethod.POST])
        risk = rng.uniform(72, 98)
        ua = _pick(rng, UA_BOT)
        ip = _pick(rng, ATTACK_IPS)
        ja4 = _ja4(rng, valid=False)
        content_length = rng.randint(0, 1000) if method == HttpMethod.POST else 0
        iprep = IpReputationPayload(
            score=rng.uniform(75, 100),
            is_tor_exit=_chance(rng, 0.35),
            is_proxy=True, is_datacenter=True,
            is_known_attacker=_chance(rng, 0.8),
        )
        rate = RateLimitPayload(
            limited=True, current_count=rng.randint(150, 999),
            limit=100, remaining=0, window_sec=60,
        )
        js = JsChallengeTelemetry(
            challenged=True,
            outcome=_pick(rng, [ChallengeOutcome.FAILED, ChallengeOutcome.TIMEOUT]),
            solve_time_ms=rng.uniform(1, 30),
            suspicion_score=rng.uniform(0.85, 1.0),
            hard_failure=True,
        )
        fp_auth = FingerprintAuthPayload(
            has_usable_device_fp=False,
            ja4=ja4,
            ja4_valid_format=False,
            edge_server_token_ok=False,
            device_fp_source="none",
        )
        clearance = ClearancePayload(present=False, valid=False, expired=False, revoked=False)
        device_fp = None
        if _chance(rng, 0.3):
            adv = AdvancedFingerprintTelemetry(
                challenged=True, outcome=ChallengeOutcome.FAILED,
                score=rng.uniform(0.7, 1.0),
                ua_tls_consistency=rng.uniform(0.0, 0.35),
                ja4_looks_valid=False,
            )

    # ── attack_scanner ───────────────────────────────────────
    elif kind == "attack_scanner":
        path = _pick(rng, SCAN_PATHS)
        if _chance(rng, 0.3):
            path = path + "?" + _pick(rng, ["id=1", "debug=1", "redirect=http://x", "next=../../"])
        method = _pick(rng, [HttpMethod.GET, HttpMethod.GET, HttpMethod.HEAD])
        risk = rng.uniform(78, 99)
        ua = _pick(rng, UA_BOT)
        ip = _pick(rng, ATTACK_IPS)
        ja4 = _ja4(rng, valid=False)
        iprep = IpReputationPayload(
            score=rng.uniform(82, 100),
            is_known_attacker=True,
            is_datacenter=True,
            is_proxy=_chance(rng, 0.7),
        )
        rate = RateLimitPayload(
            limited=True, current_count=rng.randint(250, 2000),
            limit=100, remaining=0, window_sec=60,
        )
        clearance = ClearancePayload(present=False, valid=False, expired=False, revoked=False)
        fp_auth = FingerprintAuthPayload(
            has_usable_device_fp=False,
            ja4=ja4,
            ja4_valid_format=False,
            edge_server_token_ok=False,
            device_fp_source="none",
        )
        device_fp = None

    # ── attack_cred (credential stuffing) ────────────────────
    elif kind == "attack_cred":
        path = _pick(rng, ["/login", "/signin", "/api/auth/login", "/api/auth", "/reset-password"])
        method = HttpMethod.POST
        risk = rng.uniform(62, 95)
        ua = _pick(rng, UA_BOT + UA_HUMAN[:2])
        ip = _pick(rng, ATTACK_IPS)
        content_length = rng.randint(30, 400)
        iprep = IpReputationPayload(
            score=rng.uniform(55, 92),
            is_proxy=True, is_datacenter=True,
            is_tor_exit=_chance(rng, 0.2),
        )
        rate = RateLimitPayload(
            limited=True, current_count=rng.randint(100, 500),
            limit=100, remaining=0, window_sec=60,
        )
        js = JsChallengeTelemetry(
            challenged=True,
            outcome=_pick(rng, [ChallengeOutcome.FAILED, ChallengeOutcome.TIMEOUT]),
            solve_time_ms=rng.uniform(1, 55),
            suspicion_score=rng.uniform(0.72, 1.0),
            hard_failure=True,
        )
        if _chance(rng, 0.5):
            clearance = ClearancePayload(present=False, valid=False, expired=False, revoked=False)
        if _chance(rng, 0.4):
            fp_auth = FingerprintAuthPayload(
                has_usable_device_fp=False, ja4=_ja4(rng, valid=False),
                ja4_valid_format=False, edge_server_token_ok=False,
            )
            device_fp = None

    # ── attack_tor ───────────────────────────────────────────
    elif kind == "attack_tor":
        method = _pick(rng, [HttpMethod.POST, HttpMethod.GET])
        risk = rng.uniform(68, 98)
        ua = _pick(rng, UA_HUMAN + UA_BOT)
        ip = _pick(rng, ATTACK_IPS)
        ja4 = _ja4(rng, valid=False)
        content_length = rng.randint(0, 1500) if method == HttpMethod.POST else 0
        iprep = IpReputationPayload(
            score=rng.uniform(75, 100),
            is_tor_exit=True, is_proxy=True,
            is_known_attacker=_chance(rng, 0.45),
            country=_pick(rng, DATACENTER_COUNTRIES),
        )
        rate = RateLimitPayload(
            limited=_chance(rng, 0.55),
            current_count=rng.randint(40, 300),
            limit=100, remaining=rng.randint(0, 55),
            window_sec=60,
        )
        adv = AdvancedFingerprintTelemetry(
            challenged=True,
            outcome=ChallengeOutcome.FAILED,
            score=rng.uniform(0.65, 1.0),
            ua_tls_consistency=rng.uniform(0.0, 0.3),
            ja4_looks_valid=False,
        )
        if _chance(rng, 0.4):
            clearance = ClearancePayload(present=False, valid=False, expired=False, revoked=False)
        if _chance(rng, 0.4):
            fp_auth = FingerprintAuthPayload(
                has_usable_device_fp=False, ja4=ja4,
                ja4_valid_format=False, edge_server_token_ok=False,
                device_fp_source="none",
            )
            device_fp = None

    # mix API paths for normal/mild
    if kind in ("normal", "mild") and _chance(rng, 0.20):
        path = _pick(rng, API_PATHS)
    if kind in ("normal", "mild", "sensitive_ok") and method == HttpMethod.POST and content_length == 0:
        content_length = rng.randint(10, 1500)

    ts = _timestamp(
        rng,
        event_ts if event_ts is not None else 1_700_000_000.0 + rng.uniform(0, 86400 * 30),
    )

    return AnalyzeRequest(
        phase=AnalysisPhase.PRE_DECISION,
        org_id=org_id,
        request_id=f"boot_{rng.randint(1, 10**9)}",
        session_id=f"sess_boot_{rng.randint(1, 10**6)}",
        ip=ip,
        path=path,
        method=method,
        user_agent=ua,
        referer=referer,
        timestamp=ts,
        ja4=ja4,
        device_fp=device_fp if kind in ("normal", "mild", "sensitive_ok", "suspicious") else None,
        risk_score_so_far=min(100.0, max(0.0, risk)),
        content_length=content_length,
        fingerprint_auth=fp_auth,
        ip_reputation=iprep,
        rate_limit=rate,
        js_challenge=js,
        advanced_fingerprint=adv,
        clearance=clearance,
        previous_ai=prev_ai,
        future_action_applied=future_applied,
    )


# =============================================================================
# Dataset assembly
# =============================================================================

def _attack_pool() -> Tuple[Tuple[str, Tuple[str, ...]], ...]:
    return (
        ("sensitive_bad", SENSITIVE_PATHS),
        ("attack_bot", SENSITIVE_PATHS + NORMAL_PATHS + API_PATHS),
        ("attack_scanner", NORMAL_PATHS),
        ("attack_cred", SENSITIVE_PATHS),
        ("attack_tor", SENSITIVE_PATHS + API_PATHS),
    )


def iter_dataset_features(
    org_id: str,
    *,
    n_normal: int,
    n_mild: int,
    n_sensitive_ok: int,
    n_suspicious: int,
    n_sensitive_bad: int,
    normal_gap_sec: Tuple[float, float] = (0.05, 0.25),
    burst_gap_sec: Tuple[float, float] = (0.001, 0.015),
    seed_salt: int = 23,
    settings: Optional[Settings] = None,
    extra: int = 0,
) -> Iterable[Tuple[str, FeatureDict]]:
    """
    Yield (scenario_kind, feature_dict) samples in curriculum order.

    Clean scenarios come first (normal → mild → sensitive_ok), then
    evaluation-only scenarios (suspicious → attack families). Event timestamps
    advance monotonically so the surge detector sees a realistic arrival rate.
    """
    rng = stable_rng(org_id, seed_salt)
    t = 1_700_000_000.0

    def emit(kind: str, path: str, burst: bool = False) -> Tuple[str, FeatureDict]:
        nonlocal t
        lo, hi = burst_gap_sec if burst else normal_gap_sec
        t += rng.uniform(lo, hi)
        req = build_synthetic_request(org_id, path=path, rng=rng, kind=kind, event_ts=t)
        feats = extract_features(req, settings=settings)
        feats["_event_ts"] = t
        return kind, feats

    # 1) Normal baseline
    for _ in range(n_normal):
        yield emit("normal", _pick(rng, NORMAL_PATHS + API_PATHS))

    # 2) Mild noise (still clean)
    for _ in range(n_mild):
        yield emit("mild", _pick(rng, NORMAL_PATHS + API_PATHS))

    # 3) Legitimate sensitive traffic
    for _ in range(n_sensitive_ok):
        yield emit("sensitive_ok", _pick(rng, SENSITIVE_PATHS))

    # 4) Optional extra clean samples (CLI --samples). Kept before the
    #    evaluation-only block so learned timestamps stay contiguous.
    if extra > 0:
        normal_extra = int(extra * 0.65)
        susp_extra = int(extra * 0.20)
        atk_extra = extra - normal_extra - susp_extra
        for _ in range(normal_extra):
            kind = _pick(rng, list(CLEAN_KINDS))
            path = _pick(rng, NORMAL_PATHS + API_PATHS + SENSITIVE_PATHS)
            yield emit(kind, path)
    else:
        susp_extra = atk_extra = 0

    # 5) Suspicious general (evaluation only)
    for _ in range(n_suspicious):
        yield emit("suspicious", _pick(rng, NORMAL_PATHS + API_PATHS + SENSITIVE_PATHS))
    for _ in range(susp_extra):
        yield emit("suspicious", _pick(rng, NORMAL_PATHS + API_PATHS))

    # 6) Attack families (evaluation only)
    pool = _attack_pool()
    if n_sensitive_bad > 0:
        base_per_type, remainder = divmod(n_sensitive_bad, len(pool))
        for idx, (kind, paths) in enumerate(pool):
            count = base_per_type + (1 if idx < remainder else 0)
            for i in range(count):
                burst = (i % 4 == 0) and kind in ("attack_bot", "attack_cred")
                yield emit(kind, _pick(rng, paths), burst=burst)
                if burst:
                    for _ in range(rng.randint(3, 8)):
                        yield emit(kind, _pick(rng, paths), burst=True)
    for _ in range(atk_extra):
        kind, paths = _pick(rng, pool)
        yield emit(kind, _pick(rng, paths))


__all__ = [
    "CLEAN_KINDS",
    "EVAL_KINDS",
    "ALL_KINDS",
    "is_clean_kind",
    "build_synthetic_request",
    "iter_dataset_features",
    "stable_rng",
]
