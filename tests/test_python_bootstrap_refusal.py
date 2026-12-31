"""A refused /bootstrap must say why, and must not be blamed on Turnstile."""

import json
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

if __package__:
    from .helpers.packaged_utilities import load_module
else:
    from helpers.packaged_utilities import load_module


def response(body, headers=None):
    return SimpleNamespace(
        status_code=403, is_success=False, reason_phrase="Forbidden", content=body.encode(),
        request=SimpleNamespace(url="https://example.test/?install_id=private"),
        text=body, headers=headers or {},
    )


class BootstrapRefusalTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.mobile = load_module("signed_session_mobile")
        self.refusal = self.mobile._bootstrap_refusal

    async def test_bootstrap_refusal_is_logged_once_and_keeps_retry_after(self):
        with tempfile.TemporaryDirectory() as folder:
            client = self.mobile.SignedSessionClient(
                base_url="https://example.test", namespace="example", data_dir=folder,
            )
            refusal = response(json.dumps({
                "origin": "gateway", "code": "BUSY", "error": "private",
            }), {"Retry-After": "900"})
            refusal.status_code = 429
            get = AsyncMock(return_value=refusal)
            client._client = SimpleNamespace(get=get)
            with self.assertLogs(self.mobile.logger, level="WARNING") as logs:
                first = await self.mobile.perform_signed_fetch(client, "GET", "/item", None, {})
                second = await self.mobile.perform_signed_fetch(client, "GET", "/item", None, {})
            get.assert_awaited_once()
            self.assertEqual(len(logs.output), 1)
            self.assertIn("bootstrap failed", logs.output[0])
            self.assertNotIn("Turnstile", logs.output[0])
            self.assertIn("429 Too Many Requests", first["error"])
            self.assertNotIn("private", str(logs.output) + str(first))
            self.assertIn("paused", second["error"])
            self.assertGreater(self.mobile.auth_backoff_remaining(client), 890)

    def test_the_gateways_own_reason_is_named(self):
        message = self.refusal(response(json.dumps({
            "error": "install blocked", "code": "INSTALL_BLOCKED", "origin": "gateway",
        })))
        self.assertIn("403 Forbidden", message)
        self.assertIn("origin=gateway, code=INSTALL_BLOCKED", message)
        self.assertNotIn("install blocked", message)

    async def test_transport_error_omits_request_url(self):
        with tempfile.TemporaryDirectory() as folder:
            client = self.mobile.SignedSessionClient(
                base_url="https://example.test", namespace="example", data_dir=folder,
            )
            timeout = TimeoutError("https://example.test/?install_id=private")
            client._client = SimpleNamespace(get=AsyncMock(side_effect=timeout))
            with self.assertLogs(self.mobile.logger, level="WARNING") as logs:
                result = await self.mobile.perform_signed_fetch(client, "GET", "/item", None, {})
            self.assertIn("TimeoutError", result["error"])
            self.assertIn("bootstrap failed", result["error"])
            self.assertNotIn("private", str(logs.output) + str(result))

    def test_a_cloudflare_page_is_named_without_the_visitors_address(self):
        message = self.refusal(response(
            "<html><title>Denied for 203.0.113.7</title><p>install_id=private</p></html>",
            {"server": "cloudflare", "cf-ray": "0123456789abcdef-MXP"},
        ))
        self.assertIn("response=html, server=cloudflare, cf-ray=0123456789abcdef-MXP", message)
        self.assertNotIn("203.0.113.7", message)
        self.assertNotIn("private", message)

    def test_free_text_and_untrusted_headers_are_never_logged(self):
        refused = response(json.dumps({
            "origin": "user@example.test", "code": "invalid\ninstall_id=private",
            "error": "https://example.test/?grant=private",
        }), {"server": "private", "cf-ray": "private"})
        refused.reason_phrase = "private"
        self.assertEqual(self.refusal(refused), "403 Forbidden from the gateway's bootstrap")

    def test_an_empty_refusal_still_has_its_status(self):
        self.assertEqual(
            self.refusal(response("")), "403 Forbidden from the gateway's bootstrap"
        )


if __name__ == "__main__":
    unittest.main()
