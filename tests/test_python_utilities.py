"""Exercise packaged response handling without loading browser or HTTP clients."""

import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

if __package__:
    from .helpers.packaged_utilities import load_module
else:
    from helpers.packaged_utilities import load_module


class PythonUtilitiesTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.mobile = load_module("signed_session_mobile")

    async def fetch(self, body, status=502):
        response = SimpleNamespace(
            status_code=status, headers={"Retry-After": "60"},
            content=b"temporary failure", text="temporary failure",
            url="https://api.example.test/dl/media",
        )
        client = SimpleNamespace(
            authenticated=True, namespace="generic-media",
            header_prefix="X-Sig-", endpoints={},
            request=AsyncMock(return_value=response),
        )
        result = await self.mobile.perform_signed_fetch(
            client, "POST", "/dl/media", body, {},
        )
        client.request.assert_awaited_once()
        return result

    async def test_atmos_502_matches_the_tidal_fallback_contract(self):
        for body in [{"formats": ["EAC3_JOC"]}, {"quality": "DOLBY_ATMOS"}, '{"formats":"EAC3_JOC"}']:
            with self.subTest(body=body):
                self.assertEqual(await self.fetch(body), {
                    "error": "Dolby Atmos unavailable (HTTP 502 Bad Gateway)",
                    "code": "ATMOS_UNAVAILABLE", "retryable": False,
                    "retryMode": "none", "statusCode": 502, "status": 502,
                })

    async def test_other_502_responses_keep_their_retry_information(self):
        result = await self.fetch({"quality": "LOSSLESS"})
        self.assertNotIn("code", result)
        self.assertEqual(result["statusCode"], 502)
        self.assertEqual(result["retryAfterSeconds"], 60)
        self.assertEqual(result["body"], "temporary failure")

    async def test_atmos_rate_limits_are_not_reported_as_unavailable(self):
        result = await self.fetch({"formats": ["EAC3_JOC"]}, status=429)
        self.assertNotIn("code", result)
        self.assertEqual(result["statusCode"], 429)
        self.assertEqual(result["retryAfterSeconds"], 60)
