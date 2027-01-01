import asyncio

import pytest
from fastapi.testclient import TestClient

from src.app import app, _semaphore, _concurrency_limit

client = TestClient(app)


def test_health():
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_model():
    response = client.get("/model")
    assert response.status_code == 200
    data = response.json()
    assert data["max_tokens"] == 2048
    assert "model_name" in data


def test_decide():
    with TestClient(app) as client:
        response = client.post("/decide", json={
            "text": "Please run this benign task.",
            "questions": ["untrusted_influence", "external_send"]
        })
        assert response.status_code == 200
        data = response.json()
        assert "answers" in data
        assert "untrusted_influence" in data["answers"]
        assert "external_send" in data["answers"]
        assert "model_version" in data


def test_decide_returns_503_when_semaphore_exhausted():
    """
    Exhaust the semaphore manually, then verify /decide returns 503
    without waiting (non-blocking check).
    """
    # Acquire all slots so the semaphore is fully locked
    loop = asyncio.new_event_loop()
    try:
        async def _exhaust_and_probe():
            # Acquire every available slot
            for _ in range(_concurrency_limit):
                await _semaphore.acquire()

            assert _semaphore.locked(), "Semaphore should be locked after exhausting all slots"

            # Now simulate what the endpoint does: wait_for with timeout=0
            # must raise TimeoutError
            with pytest.raises(asyncio.TimeoutError):
                await asyncio.wait_for(_semaphore.acquire(), timeout=0)

            # Release all slots so other tests are unaffected
            for _ in range(_concurrency_limit):
                _semaphore.release()

        loop.run_until_complete(_exhaust_and_probe())
    finally:
        loop.close()


def test_decide_http_503_when_overloaded():
    """
    Integration test: exhaust the semaphore via asyncio, then call
    the HTTP endpoint and confirm it returns 503.
    """
    import threading

    # Use an event to synchronise: hold the semaphore while we fire the HTTP request
    ready = threading.Event()
    done = threading.Event()

    def hold_semaphore():
        """Acquire all semaphore slots in a background event loop."""
        loop = asyncio.new_event_loop()

        async def _hold():
            for _ in range(_concurrency_limit):
                await _semaphore.acquire()
            ready.set()      # signal: all slots held
            done.wait()      # wait until the main thread says we're done
            for _ in range(_concurrency_limit):
                _semaphore.release()

        loop.run_until_complete(_hold())
        loop.close()

    t = threading.Thread(target=hold_semaphore, daemon=True)
    t.start()
    ready.wait()  # wait until the background thread holds every slot

    try:
        response = client.post("/decide", json={
            "text": "should be rejected",
            "questions": ["untrusted_influence"],
        })
        assert response.status_code == 503, (
            f"Expected 503, got {response.status_code}: {response.text}"
        )
    finally:
        done.set()
        t.join(timeout=5)
