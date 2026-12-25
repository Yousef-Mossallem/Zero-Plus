"""
Step 63 — Redis Provisioning State, Locks, and Queue Tests
Integration tests using the running Redis instance.
All keys use an isolated test namespace and are cleaned up after.
"""
from __future__ import annotations

import time
from typing import List

import pytest

from app.config import Settings
from app.persistence.redis_client import RedisClient, ProvisioningStatus

_TEST_PREFIX = "falvex:test:prov:"
_TEST_ORGS = [f"test-org-{i}" for i in range(10)]


def _test_settings() -> Settings:
    return Settings(_env_file=None)


def _test_client() -> RedisClient:
    client = RedisClient(settings=_test_settings())
    connected = client.connect()
    if not connected:
        pytest.skip("Redis not available")
    return client


def _cleanup_keys(client: RedisClient, keys: List[str]) -> None:
    for key in keys:
        client.delete(key)


class TestRedisConnection:
    def test_connection_works(self):
        client = _test_client()
        assert client.available is True
        client.close()


class TestProvisioningState:
    def test_set_and_get_state(self):
        client = _test_client()
        org_id = f"{_TEST_PREFIX}state-org-1"
        keys = [f"falvex:prov:state:{org_id}"]
        try:
            ok = client.set_provisioning_state(org_id, ProvisioningStatus.REQUESTED)
            assert ok is True

            state = client.get_provisioning_state(org_id)
            assert state is not None
            assert state["status"] == "requested"
            assert state["attempts"] == 0
            assert state["updated_at"] > 0
        finally:
            _cleanup_keys(client, keys)
            client.close()

    def test_missing_state_returns_none(self):
        client = _test_client()
        org_id = f"{_TEST_PREFIX}missing-org"
        try:
            state = client.get_provisioning_state(org_id)
            assert state is None
        finally:
            client.close()

    def test_state_transitions(self):
        client = _test_client()
        org_id = f"{_TEST_PREFIX}trans-org"
        keys = [f"falvex:prov:state:{org_id}"]
        try:
            client.set_provisioning_state(org_id, ProvisioningStatus.REQUESTED)
            client.set_provisioning_state(org_id, ProvisioningStatus.TRAINING)

            state = client.get_provisioning_state(org_id)
            assert state["status"] == "training"
        finally:
            _cleanup_keys(client, keys)
            client.close()

    def test_attempt_count_increments(self):
        client = _test_client()
        org_id = f"{_TEST_PREFIX}attempts-org"
        keys = [f"falvex:prov:state:{org_id}"]
        try:
            n1 = client.increment_provisioning_attempts(org_id)
            assert n1 == 1

            n2 = client.increment_provisioning_attempts(org_id)
            assert n2 == 2

            state = client.get_provisioning_state(org_id)
            assert state["attempts"] == 2
        finally:
            _cleanup_keys(client, keys)
            client.close()

    def test_all_status_values(self):
        client = _test_client()
        org_id = f"{_TEST_PREFIX}allstatus-org"
        keys = [f"falvex:prov:state:{org_id}"]
        try:
            for status in ProvisioningStatus:
                client.set_provisioning_state(org_id, status)
                state = client.get_provisioning_state(org_id)
                assert state["status"] == status.value
        finally:
            _cleanup_keys(client, keys)
            client.close()


class TestProvisioningLock:
    def test_first_acquisition_succeeds(self):
        client = _test_client()
        org_id = f"{_TEST_PREFIX}lock-org-1"
        keys = [f"falvex:prov:lock:{org_id}"]
        try:
            token = client.acquire_provisioning_lock(org_id, ttl_sec=5)
            assert token is not None
            assert len(token) == 32
        finally:
            _cleanup_keys(client, keys)
            client.close()

    def test_second_acquisition_fails(self):
        client = _test_client()
        org_id = f"{_TEST_PREFIX}lock-org-2"
        keys = [f"falvex:prov:lock:{org_id}"]
        try:
            t1 = client.acquire_provisioning_lock(org_id, ttl_sec=5)
            assert t1 is not None

            t2 = client.acquire_provisioning_lock(org_id, ttl_sec=5)
            assert t2 is None
        finally:
            _cleanup_keys(client, keys)
            client.close()

    def test_different_org_independent(self):
        client = _test_client()
        org_a = f"{_TEST_PREFIX}lock-org-a"
        org_b = f"{_TEST_PREFIX}lock-org-b"
        keys = [f"falvex:prov:lock:{org_a}", f"falvex:prov:lock:{org_b}"]
        try:
            ta = client.acquire_provisioning_lock(org_a, ttl_sec=5)
            tb = client.acquire_provisioning_lock(org_b, ttl_sec=5)
            assert ta is not None
            assert tb is not None
            assert ta != tb
        finally:
            _cleanup_keys(client, keys)
            client.close()

    def test_only_owner_can_release(self):
        client = _test_client()
        org_id = f"{_TEST_PREFIX}lock-org-own"
        keys = [f"falvex:prov:lock:{org_id}"]
        try:
            token = client.acquire_provisioning_lock(org_id, ttl_sec=5)
            assert token is not None

            released = client.release_provisioning_lock(org_id, "wrong-token")
            assert released is False

            released = client.release_provisioning_lock(org_id, token)
            assert released is True

            t2 = client.acquire_provisioning_lock(org_id, ttl_sec=5)
            assert t2 is not None
        finally:
            _cleanup_keys(client, keys)
            client.close()

    def test_expired_lock_reacquirable(self):
        client = _test_client()
        org_id = f"{_TEST_PREFIX}lock-org-exp"
        keys = [f"falvex:prov:lock:{org_id}"]
        try:
            t1 = client.acquire_provisioning_lock(org_id, ttl_sec=1)
            assert t1 is not None

            time.sleep(1.5)

            t2 = client.acquire_provisioning_lock(org_id, ttl_sec=5)
            assert t2 is not None
            assert t2 != t1
        finally:
            _cleanup_keys(client, keys)
            client.close()


class TestProvisioningQueue:
    def test_add_and_dequeue(self):
        client = _test_client()
        org_id = f"{_TEST_PREFIX}queue-org-1"
        keys = ["falvex:prov:queue"]
        try:
            ok = client.queue_provisioning(org_id)
            assert ok is True

            assert client.provisioning_queue_length() >= 1

            dequeued = client.dequeue_provisioning()
            assert dequeued == org_id
        finally:
            _cleanup_keys(client, keys)
            client.close()

    def test_duplicate_prevention(self):
        client = _test_client()
        org_id = f"{_TEST_PREFIX}queue-org-dup"
        keys = ["falvex:prov:queue"]
        try:
            client.queue_provisioning(org_id)
            client.queue_provisioning(org_id)
            client.queue_provisioning(org_id)

            count = 0
            while client.dequeue_provisioning() is not None:
                count += 1
                if count > 10:
                    break
            assert count == 1
        finally:
            _cleanup_keys(client, keys)
            client.close()

    def test_fifo_order(self):
        client = _test_client()
        orgs = [f"{_TEST_PREFIX}fifo-{i}" for i in range(3)]
        keys = ["falvex:prov:queue"]
        try:
            for oid in orgs:
                client.queue_provisioning(oid)

            results = []
            while True:
                item = client.dequeue_provisioning()
                if item is None:
                    break
                results.append(item)

            assert results == orgs
        finally:
            _cleanup_keys(client, keys)
            client.close()

    def test_empty_queue_returns_none(self):
        client = _test_client()
        keys = ["falvex:prov:queue"]
        try:
            result = client.dequeue_provisioning()
            assert result is None
        finally:
            _cleanup_keys(client, keys)
            client.close()

    def test_queue_membership(self):
        client = _test_client()
        org_in = f"{_TEST_PREFIX}queue-member-in"
        org_not = f"{_TEST_PREFIX}queue-member-not"
        keys = ["falvex:prov:queue"]
        try:
            client.queue_provisioning(org_in)

            assert client.is_in_provisioning_queue(org_in) is True
            assert client.is_in_provisioning_queue(org_not) is False
        finally:
            _cleanup_keys(client, keys)
            client.close()
