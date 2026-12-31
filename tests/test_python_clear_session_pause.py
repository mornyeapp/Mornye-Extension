"""A session reset can clear local delays but must respect server deadlines."""

import json
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

if __package__:
    from .helpers.packaged_utilities import load_module
else:
    from helpers.packaged_utilities import load_module

BLOCK = {
    "namespace": "example", "baseUrl": "https://gateway.invalid/v2",
    "appVersion": "first@1", "platform": "extension",
}


class ClearSessionPauseTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.sessions = Path(temporary.name) / "sessions"
        self.extensions = Path(temporary.name) / "extensions"
        self.sessions.mkdir()
        self.mobile = load_module("signed_session_mobile")
        self.status = self.mobile._status
        self.key = self.install("first", BLOCK)
        self.client = self.mobile.SignedSessionClient(
            base_url=BLOCK["baseUrl"], namespace=BLOCK["namespace"],
            app_version=BLOCK["appVersion"], data_dir=str(self.sessions),
        )

    def install(self, name, block):
        (self.extensions / name).mkdir(parents=True)
        (self.extensions / name / "manifest.json").write_text(
            json.dumps({"name": name, "version": "1", "signedSession": block})
        )
        key = self.status.gateway_file_stem(block)
        (self.sessions / f"{key}.json").write_text(json.dumps({"install_id": "keep"}))
        return key

    def pause(self, block):
        path = self.status._auth_backoff_file(
            self.sessions, {"namespace": block["namespace"], "base_url": block["baseUrl"]}
        )
        path.write_text(json.dumps({"failures": 5, "not_before": time.time() + 14400}))
        return path

    def test_clear_ends_a_local_pause_and_keeps_the_install_id(self):
        self.mobile._record_auth_failure(self.client)
        pause = self.mobile._auth_backoff_path(self.client)
        self.assertTrue(pause.exists())
        self.assertTrue(
            self.status.clear_signed_session(self.key, self.sessions, self.extensions)
        )
        self.assertFalse(pause.exists())
        row, = self.status.list_signed_sessions(self.sessions, self.extensions)
        self.assertEqual(row["auth_paused_s"], 0)
        record = json.loads((self.sessions / f"{self.key}.json").read_text())
        self.assertEqual(record["install_id"], "keep")

    def test_server_deadlines_survive_reset_across_extensions_and_restart(self):
        second = self.install("second", {**BLOCK, "appVersion": "second@2"})
        now = 100000
        with mock.patch.object(time, "time", return_value=now):
            self.mobile._record_auth_failure(self.client, 17 * 3600)
            self.mobile._record_auth_failure(self.client, 60)
            self.status.clear_signed_session(second, self.sessions, self.extensions)
            restarted = load_module("signed_session_mobile")
            self.assertEqual(restarted.auth_backoff_remaining(self.client), 17 * 3600)
            rows = restarted._status.list_signed_sessions(
                self.sessions, self.extensions, datetime.fromtimestamp(now, timezone.utc)
            )
            self.assertEqual(len(rows), 2)
            for row in rows:
                self.assertEqual(row["auth_paused_s"], 17 * 3600)
        with mock.patch.object(time, "time", return_value=now + 17 * 3600):
            self.assertEqual(restarted.auth_backoff_remaining(self.client), 0)

    def test_reset_shortens_only_the_local_part_of_a_wait(self):
        with mock.patch.object(time, "time", return_value=100000):
            self.mobile._record_auth_failure(self.client, 45)
            self.assertGreater(self.mobile.auth_backoff_remaining(self.client), 45)
            self.status.clear_signed_session(self.key, self.sessions, self.extensions)
            self.assertEqual(self.mobile.auth_backoff_remaining(self.client), 45)

    def test_legacy_deadline_of_unknown_origin_is_preserved(self):
        legacy = self.mobile._auth_backoff_path(self.client).with_suffix(".json")
        legacy.write_text(json.dumps({"failures": 3, "not_before": time.time() + 900}))
        before = legacy.read_bytes()
        self.status.clear_signed_session(self.key, self.sessions, self.extensions)
        self.assertEqual(legacy.read_bytes(), before)
        self.assertGreater(self.mobile.auth_backoff_remaining(self.client), 890)

    def test_failed_persistence_keeps_the_server_wait_in_memory(self):
        with mock.patch.object(time, "time", return_value=100000):
            with mock.patch.object(self.status, "_write_json", side_effect=OSError):
                self.mobile._record_auth_failure(self.client, 900)
            self.status.clear_signed_session(self.key, self.sessions, self.extensions)
            self.assertEqual(self.mobile.auth_backoff_remaining(self.client), 900)
        with mock.patch.object(time, "time", return_value=100901):
            self.assertEqual(self.mobile.auth_backoff_remaining(self.client), 0)

    def test_another_gateways_pause_is_left_alone(self):
        other = {**BLOCK, "baseUrl": "https://other.invalid/v2"}
        self.install("other", other)
        pause = self.pause(other)
        self.assertTrue(
            self.status.clear_signed_session(self.key, self.sessions, self.extensions)
        )
        self.assertTrue(pause.exists())

    def test_an_unknown_key_ends_no_pause(self):
        pause = self.pause(BLOCK)
        self.assertFalse(
            self.status.clear_signed_session("unknown", self.sessions, self.extensions)
        )
        self.assertTrue(pause.exists())


if __name__ == "__main__":
    unittest.main()
