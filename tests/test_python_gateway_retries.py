"""What the gateway asks to retry is retried, and is not held against the client."""

import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

if __package__:
    from .helpers.packaged_utilities import HTTPStatusError, load_module
else:
    from helpers.packaged_utilities import HTTPStatusError, load_module

BUSY = {"code": "V2_BUSY", "origin": "gateway", "retryable": True}
UNAVAILABLE = {
    "code": "PROVIDER_UNAVAILABLE", "origin": "provider",
    "retryable": True, "retry_mode": "same_operation",
}
INVALID = {"code": "TICKET_INVALID", "origin": "gateway", "retryable": True}
SESSION = {
    "session_id": "s", "session_secret": "k",
    "expires_at": (datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
}


def response(status, body=None, headers=None):
    text = json.dumps(body if body is not None else {})
    result = SimpleNamespace(
        status_code=status, is_success=status < 400, content=text.encode(), text=text,
        headers=headers or {}, url="https://example.test", request=None,
        json=lambda: json.loads(text),
    )

    def raise_for_status():
        if status >= 400:
            raise HTTPStatusError(str(status), request=None, response=result)

    result.raise_for_status = raise_for_status
    return result


class GatewayRetriesTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.mobile = load_module("signed_session_mobile")
        self.mobile._TICKET_REQUESTS.clear()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.client = self.mobile.SignedSessionClient(
            base_url="https://example.test", namespace="example",
            header_prefix="X-Zarz-", data_dir=folder.name,
        )
        self.waits = []

        async def sleep(seconds):
            self.waits.append(seconds)

        patcher = patch.object(self.mobile.asyncio, "sleep", sleep)
        patcher.start()
        self.addCleanup(patcher.stop)

    def signed_in(self, *responses):
        for key, value in SESSION.items():
            setattr(self.client, key, value)
        self.client.request = AsyncMock(side_effect=responses)
        return self.client.request

    async def fetch(self, path="/dl/tid", headers=None, body=None):
        return await self.mobile.perform_signed_fetch(
            self.client, "POST", path, body or {}, headers or {}
        )

    async def test_busy_bootstrap_is_retried(self):
        get = AsyncMock(side_effect=[response(429, BUSY), response(200, SESSION)])
        self.client._client = SimpleNamespace(get=get)
        self.assertIs(await self.client.bootstrap(), True)
        self.assertEqual(get.await_count, 2)

    async def test_busy_exchange_keeps_the_solved_challenge(self):
        post = AsyncMock(side_effect=[response(429, BUSY), response(200, SESSION)])
        self.client._client = SimpleNamespace(post=post)
        await self.client.exchange_grant("grant")
        self.assertTrue(self.client.authenticated)
        self.assertEqual(post.await_args_list[0], post.await_args_list[1])

    async def test_a_gateway_that_stays_busy_does_not_pause_verification(self):
        get = AsyncMock(return_value=response(429, BUSY))
        self.client._client = SimpleNamespace(get=get)
        with self.assertLogs(self.mobile.logger, level="WARNING") as logs:
            result = await self.fetch()
        self.assertEqual(get.await_count, 3)
        self.assertIn("V2_BUSY", result["error"])
        self.assertIn("next request will try again", logs.output[0])
        self.assertEqual(self.mobile.auth_backoff_remaining(self.client), 0)

    async def test_a_long_busy_wait_is_kept_but_never_escalates(self):
        get = AsyncMock(return_value=response(429, BUSY, {"Retry-After": "60"}))
        self.client._client = SimpleNamespace(get=get)
        with self.assertLogs(self.mobile.logger, level="WARNING"):
            await self.fetch()
        get.assert_awaited_once()
        self.assertEqual(self.waits, [])
        remaining = self.mobile.auth_backoff_remaining(self.client)
        self.assertTrue(50 < remaining <= 60, remaining)

    async def test_another_429_still_pauses_at_once(self):
        get = AsyncMock(return_value=response(429, {"code": "RATE_LIMITED", "origin": "gateway"}))
        self.client._client = SimpleNamespace(get=get)
        with self.assertLogs(self.mobile.logger, level="WARNING"):
            await self.fetch()
        get.assert_awaited_once()
        self.assertGreater(self.mobile.auth_backoff_remaining(self.client), 200)

    async def test_busy_and_unavailable_requests_are_sent_again(self):
        for status, body in ((429, BUSY), (503, UNAVAILABLE)):
            with self.subTest(status=status):
                self.waits.clear()
                request = self.signed_in(
                    response(status, body, {"Retry-After": "3"}), response(200)
                )
                self.assertTrue((await self.fetch())["ok"])
                self.assertEqual(request.await_args_list[0], request.await_args_list[1])
                self.assertGreaterEqual(self.waits[0], 3)

    async def test_retries_end_and_the_extension_is_told(self):
        for status, body, sent in ((429, BUSY, 5), (503, UNAVAILABLE, 3)):
            with self.subTest(status=status):
                request = self.signed_in(*[response(status, body)] * 9)
                result = await self.fetch()
                self.assertEqual(request.await_count, sent)
                self.assertEqual(result["statusCode"], status)
                self.assertEqual(result["code"], body["code"])
                self.assertIs(result["retryHandled"], True)

    async def test_a_wait_longer_than_the_bridge_allows_is_left_to_the_caller(self):
        request = self.signed_in(response(503, UNAVAILABLE, {"Retry-After": "60"}))
        result = await self.fetch()
        request.assert_awaited_once()
        self.assertEqual(result["retryAfterSeconds"], 60)

    async def test_refusals_that_do_not_allow_it_are_not_retried(self):
        for status, body in (
            (429, {**BUSY, "retryable": False}),
            (429, {**BUSY, "origin": "provider"}),
            (429, {"code": "RATE_LIMITED", "origin": "gateway", "retryable": True}),
            (503, {**UNAVAILABLE, "origin": "gateway"}),
            (503, {**UNAVAILABLE, "retry_mode": "poll_existing"}),
            (403, {"code": "FORBIDDEN", "origin": "provider"}),
        ):
            with self.subTest(status=status, body=body):
                request = self.signed_in(response(status, body))
                result = await self.fetch()
                request.assert_awaited_once()
                self.assertNotIn("retryHandled", result)

    async def test_an_invalid_ticket_is_replaced_once(self):
        asked = {"capability": "download_ticket", "resource_hash": "h"}
        request = self.signed_in(
            response(200, {"ticket_id": "old"}),
            response(403, INVALID),
            response(200, {"ticket_id": "new"}),
            response(403, INVALID),
        )
        await self.fetch("/tickets", body=asked)
        headers = {"x-zarz-ticket": "old"}
        result = await self.fetch(headers=headers, body={"id": "1"})
        self.assertEqual(result["statusCode"], 403)
        calls = request.await_args_list
        self.assertEqual(len(calls), 4)
        self.assertEqual(calls[2].args, ("POST", "/tickets"))
        self.assertEqual(calls[2].kwargs["json_body"], asked)
        self.assertEqual(calls[3].kwargs["extra_headers"], {"x-zarz-ticket": "new"})
        self.assertEqual(calls[3].kwargs["json_body"], {"id": "1"})
        self.assertEqual(headers, {"x-zarz-ticket": "old"})

    async def test_a_ticket_that_may_be_spent_is_never_replaced(self):
        for first in (response(200), TimeoutError()):
            with self.subTest(first=first):
                self.mobile._remember_ticket("old", "s", "/tickets", {})
                request = self.signed_in(first, response(403, INVALID))
                await self.fetch(headers={"X-Zarz-Ticket": "old"})
                result = await self.fetch(headers={"X-Zarz-Ticket": "old"})
                self.assertEqual(result["statusCode"], 403)
                self.assertEqual(request.await_count, 2)

    async def test_a_ticket_of_another_session_is_not_replaced(self):
        self.mobile._remember_ticket("old", "other", "/tickets", {})
        request = self.signed_in(response(403, INVALID))
        await self.fetch(headers={"X-Zarz-Ticket": "old"})
        request.assert_awaited_once()

    async def test_a_late_replacement_is_not_spent(self):
        self.mobile._remember_ticket("old", "s", "/tickets", {})
        request = self.signed_in(response(403, INVALID), response(200, {"ticket_id": "new"}))
        clock = {"now": 0.0}
        answers = iter(request.side_effect)

        async def slow(*_args, **_kwargs):
            clock["now"] += 20
            return next(answers)

        request.side_effect = slow
        with patch.object(self.mobile.time, "monotonic", lambda: clock["now"]):
            result = await self.fetch(headers={"X-Zarz-Ticket": "old"})
        self.assertEqual(result["statusCode"], 403)
        self.assertEqual(request.await_count, 2)

    async def test_a_ticket_service_fault_is_not_missing_atmos(self):
        self.mobile._remember_ticket("old", "s", "/tickets", {})
        self.signed_in(response(403, INVALID), response(502))
        result = await self.fetch(
            headers={"X-Zarz-Ticket": "old"}, body={"quality": "DOLBY_ATMOS"}
        )
        self.assertEqual(result["statusCode"], 502)
        self.assertNotIn("code", result)

    async def test_the_wait_is_read_under_both_names(self):
        for name in ("retry_after_seconds", "retry_after"):
            with self.subTest(name=name):
                self.waits.clear()
                self.signed_in(response(503, {**UNAVAILABLE, name: 7}), response(200))
                await self.fetch()
                self.assertGreaterEqual(self.waits[0], 7)

    async def test_a_busy_exchange_pauses_so_challenges_are_not_repeated(self):
        async def authenticate(**_kwargs):
            self.client.auth_stage = "exchange"
            response(429, BUSY).raise_for_status()

        self.client.authenticate_with_turnstile = AsyncMock(side_effect=authenticate)
        with self.assertLogs(self.mobile.logger, level="WARNING"):
            await self.fetch()
        await self.fetch()
        self.client.authenticate_with_turnstile.assert_awaited_once()
        self.assertGreater(self.mobile.auth_backoff_remaining(self.client), 200)

    async def test_a_ticket_is_not_replaced_without_permission(self):
        for ticket, body in (
            ("unknown", INVALID), ("old", {**INVALID, "retryable": False}),
        ):
            with self.subTest(ticket=ticket):
                self.mobile._remember_ticket("old", "s", "/tickets", {})
                request = self.signed_in(response(403, body))
                await self.fetch(headers={"X-Zarz-Ticket": ticket})
                request.assert_awaited_once()

    async def test_a_refused_replacement_is_what_the_extension_sees(self):
        self.mobile._remember_ticket("old", "s", "/tickets", {})
        self.signed_in(response(403, INVALID), response(402, {"code": "QUOTA"}))
        result = await self.fetch(headers={"X-Zarz-Ticket": "old"})
        self.assertEqual(result["statusCode"], 402)

    def test_remembered_tickets_are_bounded(self):
        for number in range(self.mobile._TICKET_REQUESTS_MAX + 5):
            self.mobile._remember_ticket(str(number), "s", "/tickets", {})
        self.assertEqual(
            len(self.mobile._TICKET_REQUESTS), self.mobile._TICKET_REQUESTS_MAX
        )
        self.assertNotIn("0", self.mobile._TICKET_REQUESTS)

    async def test_a_wrong_clock_is_named_and_does_not_pause_verification(self):
        skew = response(403, {"code": "CLOCK_SKEW", "origin": "gateway"})
        get = AsyncMock(return_value=skew)
        self.client._client = SimpleNamespace(get=get)
        with self.assertLogs(self.mobile.logger, level="WARNING"):
            result = await self.fetch()
            self.assertIn("clock is wrong", result["error"])
            self.assertEqual(self.mobile.auth_backoff_remaining(self.client), 0)
            self.signed_in(skew)
            result = await self.fetch()
        self.assertIn("clock is wrong", result["error"])
        self.assertEqual(result["code"], "CLOCK_SKEW")


if __name__ == "__main__":
    unittest.main()
