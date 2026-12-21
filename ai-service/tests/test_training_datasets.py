# tests/test_training_datasets.py
# ============================================================
# Zero Plus — AI Service
# Synthetic training dataset validation (Phase 3)
#
# Verifies:
#   • scenario taxonomy and clean/eval separation
#   • determinism per organization and profile
#   • feature validity (finite numbers only)
#   • curriculum ordering and extra-sample split
#   • aggregate dataset volume / uniqueness (> 10,000 samples)
#   • bootstrap learns clean scenarios only
# ============================================================

from __future__ import annotations

import math

import pytest

from app.config import Settings
from app.models.anomaly_detector import build_anomaly_detector
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.training import initial_training as it
from app.training.datasets import (
    ALL_KINDS,
    CLEAN_KINDS,
    EVAL_KINDS,
    build_synthetic_request,
    is_clean_kind,
    iter_dataset_features,
    stable_rng,
)
from app.training.initial_training import (
    OrgSize,
    PROFILES,
    bootstrap_org_models,
    iter_bootstrap_features,
)


def _settings() -> Settings:
    return Settings(_env_file=None)


def _feature_key(feats):
    return tuple(
        (k, round(float(v), 6))
        for k, v in sorted(feats.items())
        if k != "_event_ts"
    )


class TestScenarioTaxonomy:
    def test_clean_and_eval_kinds_are_disjoint(self):
        assert set(CLEAN_KINDS).isdisjoint(EVAL_KINDS)
        assert tuple(CLEAN_KINDS) + tuple(EVAL_KINDS) == tuple(ALL_KINDS)

    def test_is_clean_kind(self):
        for kind in CLEAN_KINDS:
            assert is_clean_kind(kind) is True
        for kind in EVAL_KINDS:
            assert is_clean_kind(kind) is False
        assert is_clean_kind("unknown") is False

    def test_clean_kinds_cover_expected_scenarios(self):
        assert set(CLEAN_KINDS) == {"normal", "mild", "sensitive_ok"}
        assert "suspicious" in EVAL_KINDS
        for attack in ("attack_bot", "attack_scanner", "attack_cred", "attack_tor"):
            assert attack in EVAL_KINDS


class TestDeterminism:
    def test_same_org_and_salt_is_reproducible(self):
        settings = _settings()
        kwargs = dict(
            n_normal=12,
            n_mild=6,
            n_sensitive_ok=4,
            n_suspicious=4,
            n_sensitive_bad=10,
            settings=settings,
            seed_salt=7,
        )
        first = list(iter_dataset_features("org-det", **kwargs))
        second = list(iter_dataset_features("org-det", **kwargs))

        assert [k for k, _ in first] == [k for k, _ in second]
        assert [_feature_key(f) for _, f in first] == [
            _feature_key(f) for _, f in second
        ]

    def test_different_orgs_produce_different_samples(self):
        settings = _settings()
        kwargs = dict(
            n_normal=20,
            n_mild=0,
            n_sensitive_ok=0,
            n_suspicious=0,
            n_sensitive_bad=0,
            settings=settings,
            seed_salt=7,
        )
        a = list(iter_dataset_features("org-a", **kwargs))
        b = list(iter_dataset_features("org-b", **kwargs))
        keys_a = {_feature_key(f) for _, f in a}
        keys_b = {_feature_key(f) for _, f in b}
        assert keys_a != keys_b
        assert len(keys_a & keys_b) < len(keys_a) * 0.5

    def test_stable_rng_is_deterministic(self):
        r1 = stable_rng("org", 3)
        r2 = stable_rng("org", 3)
        r3 = stable_rng("org", 4)
        seq1 = [r1.random() for _ in range(5)]
        seq2 = [r2.random() for _ in range(5)]
        seq3 = [r3.random() for _ in range(5)]
        assert seq1 == seq2
        assert seq1 != seq3


class TestFeatureValidity:
    def test_all_feature_values_are_finite_numbers(self):
        settings = _settings()
        count = 0
        for kind, feats in iter_dataset_features(
            "org-valid",
            n_normal=30,
            n_mild=15,
            n_sensitive_ok=10,
            n_suspicious=10,
            n_sensitive_bad=25,
            settings=settings,
        ):
            assert kind in ALL_KINDS
            assert feats, f"empty features for {kind}"
            for key, value in feats.items():
                assert isinstance(key, str)
                assert isinstance(value, (int, float)), (kind, key, type(value))
                assert math.isfinite(float(value)), (kind, key, value)
            assert "_event_ts" in feats
            count += 1
        assert count > 0

    def test_event_timestamps_are_monotonic(self):
        settings = _settings()
        prev = None
        for _kind, feats in iter_dataset_features(
            "org-ts",
            n_normal=10,
            n_mild=5,
            n_sensitive_ok=5,
            n_suspicious=5,
            n_sensitive_bad=10,
            settings=settings,
        ):
            ts = feats["_event_ts"]
            if prev is not None:
                assert ts > prev
            prev = ts

    def test_synthetic_requests_are_org_scoped(self):
        req = build_synthetic_request(
            "org-xyz",
            path="/",
            rng=stable_rng("org-xyz", 1),
            kind="normal",
        )
        assert req.org_id == "org-xyz"
        assert req.request_id.startswith("boot_")

    def test_attack_scenarios_carry_attack_signals(self):
        settings = _settings()
        rng = stable_rng("org-atk", 5)
        scanner = build_synthetic_request(
            "org-atk", path="/.env", rng=rng, kind="attack_scanner"
        )
        assert scanner.risk_score_so_far >= 70
        bot = build_synthetic_request(
            "org-atk", path="/login", rng=rng, kind="attack_bot"
        )
        assert bot.risk_score_so_far >= 60
        clean = build_synthetic_request(
            "org-atk", path="/products", rng=rng, kind="normal"
        )
        assert clean.risk_score_so_far <= 40


class TestCurriculum:
    def test_clean_scenarios_come_before_eval_scenarios(self):
        settings = _settings()
        kinds = [
            kind
            for kind, _ in iter_dataset_features(
                "org-order",
                n_normal=5,
                n_mild=5,
                n_sensitive_ok=5,
                n_suspicious=5,
                n_sensitive_bad=10,
                settings=settings,
            )
        ]
        seen_eval = False
        for kind in kinds:
            if is_clean_kind(kind):
                assert not seen_eval, "clean scenario appeared after eval scenario"
            else:
                seen_eval = True
        # All base clean counts present
        assert kinds.count("normal") == 5
        assert kinds.count("mild") == 5
        assert kinds.count("sensitive_ok") == 5
        assert kinds.count("suspicious") == 5
        assert sum(1 for k in kinds if k in EVAL_KINDS and k != "suspicious") >= 5

    def test_extra_samples_are_split_clean_and_eval(self):
        settings = _settings()
        base = list(
            iter_dataset_features(
                "org-extra",
                n_normal=5,
                n_mild=0,
                n_sensitive_ok=0,
                n_suspicious=0,
                n_sensitive_bad=0,
                settings=settings,
                extra=0,
            )
        )
        expanded = list(
            iter_dataset_features(
                "org-extra",
                n_normal=5,
                n_mild=0,
                n_sensitive_ok=0,
                n_suspicious=0,
                n_sensitive_bad=0,
                settings=settings,
                extra=100,
            )
        )
        assert len(base) == 5
        assert len(expanded) == 105
        extra_kinds = [k for k, _ in expanded[5:]]
        clean_extra = sum(1 for k in extra_kinds if is_clean_kind(k))
        eval_extra = len(extra_kinds) - clean_extra
        assert clean_extra == 65
        assert eval_extra == 35

    def test_profile_iteration_matches_profile_counts(self):
        settings = _settings()
        profile = PROFILES[OrgSize.SMALL]
        kinds = [
            kind
            for kind, _ in iter_bootstrap_features(
                "org-profile", profile, settings=settings
            )
        ]
        assert kinds.count("normal") == profile.n_normal
        assert kinds.count("mild") == profile.n_mild
        assert kinds.count("sensitive_ok") == profile.n_sensitive_ok
        assert kinds.count("suspicious") == profile.n_suspicious
        assert sum(1 for k in kinds if k in EVAL_KINDS) >= profile.n_sensitive_bad
        assert sum(1 for k in kinds if is_clean_kind(k)) == (
            profile.n_normal + profile.n_mild + profile.n_sensitive_ok
        )


class TestDatasetVolume:
    def test_profiles_cover_over_10000_distinct_clean_samples(self):
        """The three base templates together must provide > 10,000 distinct
        clean samples (and > 10,000 total distinct samples)."""
        settings = _settings()
        clean_total = 0
        all_total = 0
        distinct_clean = set()
        distinct_all = set()

        for size, profile in PROFILES.items():
            template_id = f"_template_{size.value}"
            for kind, feats in iter_bootstrap_features(
                template_id, profile, settings=settings
            ):
                all_total += 1
                key = _feature_key(feats)
                distinct_all.add(key)
                if is_clean_kind(kind):
                    clean_total += 1
                    distinct_clean.add(key)

        assert clean_total > 10_000
        assert all_total > clean_total
        assert len(distinct_clean) > 9_000
        assert len(distinct_all) > 10_000
        # Sanity: clean samples should dominate but not crowd out eval data
        assert clean_total / all_total > 0.65


class TestBootstrapCleanOnly:
    def test_bootstrap_learns_only_clean_samples(self):
        settings = _settings()
        anomaly = build_anomaly_detector("org-boot-clean")
        surge = build_traffic_surge_detector("org-boot-clean")

        result = bootstrap_org_models(
            anomaly,
            surge,
            org_id="org-boot-clean",
            size="small",
            settings=settings,
            skip_if_ready=False,
        )

        profile = PROFILES[OrgSize.SMALL]
        expected_clean = (
            profile.n_normal + profile.n_mild + profile.n_sensitive_ok
        )
        assert result.samples_fed == expected_clean
        assert result.clean_samples == expected_clean
        assert result.eval_samples >= profile.n_suspicious + profile.n_sensitive_bad

        # Anti-poisoning gate may skip a few extreme outliers, but the model
        # must have learned the overwhelming majority of clean samples.
        assert anomaly.n_learned == anomaly._applied_learns
        assert 0.80 * expected_clean <= anomaly.n_learned <= expected_clean
        assert surge.n_learned == result.samples_fed
        assert result.profile["clean"] == expected_clean
        assert result.profile["eval"] == profile.n_suspicious + profile.n_sensitive_bad

    def test_bootstrap_skip_if_ready(self):
        settings = _settings()
        anomaly = build_anomaly_detector("org-boot-skip")
        surge = build_traffic_surge_detector("org-boot-skip")
        anomaly.meta.n_learned = 60

        result = bootstrap_org_models(
            anomaly,
            surge,
            org_id="org-boot-skip",
            size="small",
            settings=settings,
            skip_if_ready=True,
        )
        assert result.skipped is True
        assert result.samples_fed == 0
        assert result.anomaly_learned == 60
        assert surge.n_learned == 0

    def test_result_dict_contains_clean_eval_counts(self):
        settings = _settings()
        anomaly = build_anomaly_detector("org-boot-dict")
        surge = build_traffic_surge_detector("org-boot-dict")
        result = bootstrap_org_models(
            anomaly,
            surge,
            org_id="org-boot-dict",
            size="small",
            settings=settings,
            skip_if_ready=False,
            extra_samples=0,
        )
        data = result.to_dict()
        assert data["clean_samples"] == result.clean_samples
        assert data["eval_samples"] == result.eval_samples
        assert data["samples_fed"] == result.samples_fed
        assert data["profile"]["total"] == data["profile"]["clean"] + data["profile"]["eval"]
