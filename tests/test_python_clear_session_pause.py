"""Clearing a signed session must also end the pause of a failed verification."""

import json
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest import mock
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
BLOCK = {
    "namespace": "zarz-v2", "baseUrl": "https://gateway.invalid/v2",
    "appVersion": "tidal-web@1", "platform": "extension",
}


def load_status():
    with ZipFile(ROOT / "extensions/utilities.sflx") as archive:
        source = archive.read("signed_session_status.py")
    paths = types.ModuleType("mornye.core.paths")
    paths.data_path = Path
    stubs = {
        "mornye": types.ModuleType("mornye"),
        "mornye.core": types.ModuleType("mornye.core"),
        "mornye.core.paths": paths,
    }
    module = types.ModuleType("packaged_signed_session_status")
    with mock.patch.dict(sys.modules, stubs):
        exec(compile(source, "signed_session_status.py", "exec"), module.__dict__)
    return module


class ClearSessionPauseTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.sessions = Path(temporary.name) / "sessions"
        self.extensions = Path(temporary.name) / "extensions"
        self.sessions.mkdir()
        self.status = load_status()
        self.key = self.install("tidal-web", BLOCK)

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

    def test_clear_ends_the_pause_and_keeps_the_install_id(self):
        pause = self.pause(BLOCK)
        self.assertTrue(
            self.status.clear_signed_session(self.key, self.sessions, self.extensions)
        )
        self.assertFalse(pause.exists())
        row, = self.status.list_signed_sessions(self.sessions, self.extensions)
        self.assertEqual(row["auth_paused_s"], 0)
        record = json.loads((self.sessions / f"{self.key}.json").read_text())
        self.assertEqual(record["install_id"], "keep")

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
