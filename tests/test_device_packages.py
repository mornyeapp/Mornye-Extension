"""Offline checks for optional, separately approved extension packages."""

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from urllib.parse import urlparse
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
BUILDER = ROOT / "scripts" / "build_device_packages.py"


class DevicePackagesTest(unittest.TestCase):
    def test_local_packages_bind_the_manifest_and_actual_script(self):
        providers = ["tidal-web", "qobuz-web", "amazon", "deezer", "beatport", "apple-music"]
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            output = folder / "review"
            subprocess.run([sys.executable, "-B", BUILDER, "--output", output, *providers], check=True)
            self.assertEqual({p.name for p in output.iterdir()},
                             {"mornye-device-catalog.json", *(f"{name}.sflx" for name in providers)})
            catalog = json.loads((output / "mornye-device-catalog.json").read_bytes())
            self.assertEqual(catalog["version"], 1)
            scope, = catalog["scopes"]
            self.assertEqual(scope["basePath"], "/v2")
            self.assertEqual(scope["namespace"], "zarz-v2")
            entries = {item["id"]: item for item in scope["packages"]}
            self.assertEqual(sorted(entries), sorted(providers))
            registry = json.loads((ROOT / "registry.json").read_bytes())
            published = {item["id"]: item for item in registry["extensions"]}
            for provider in providers:
                with self.subTest(provider=provider), ZipFile(output / f"{provider}.sflx") as package:
                    raw = package.read("manifest.json")
                    manifest = json.loads(raw)
                    self.assertIs(manifest["signedSession"]["sharedDeviceVerification"], True)
                    self.assertIs(manifest["signedSession"]["proofOfWork"], True)
                    self.assertNotIn(b"session.downloadBound", package.read("index.js"))
                    self.assertNotIn(b"/pow/answer", package.read("index.js"))
                    self.assertNotIn("stagingFreeTransfer", manifest["signedSession"])
                    entry = published[provider]
                    self.assertEqual(manifest["minAppVersion"], "5.6.0")
                    self.assertEqual(entry["min_app_version"], manifest["minAppVersion"])
                    filename = Path(urlparse(entry["download_url"]).path).name
                    self.assertEqual(entry["version"], entries[provider]["version"])
                    self.assertEqual(entry["sha256"], entries[provider]["sha256"])
                    self.assertEqual((ROOT / "extensions" / filename).read_bytes(),
                                     (output / f"{provider}.sflx").read_bytes())
                    self.assertEqual(raw, (ROOT / "sources" / provider / "manifest.json").read_bytes())
                    self.assertEqual(entries[provider], {
                        "id": manifest["name"],
                        "version": manifest["version"],
                        "sha256": hashlib.sha256((output / f"{provider}.sflx").read_bytes()).hexdigest(),
                        "manifestSha256": hashlib.sha256(raw).hexdigest(),
                        "scriptSha256": hashlib.sha256(package.read("index.js")).hexdigest(),
                    })

    def test_catalog_keeps_reviewed_older_versions_and_rejects_conflicts(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            old = folder / "old"
            cmd = [sys.executable, "-B", BUILDER, "--output"]
            subprocess.run([*cmd, old, "amazon"], check=True)
            path = old / "mornye-device-catalog.json"
            previous = json.loads(path.read_bytes())
            item = previous["scopes"][0]["packages"][0]
            current = item.copy()
            item["version"] = "0.0.1"
            item["sha256"] = "1" * 64
            def build(target, digest=None):
                path.write_text(json.dumps(previous))
                return subprocess.run([
                    *cmd, folder / target, "--retain-catalog", path,
                    "--retain-sha256", digest or hashlib.sha256(path.read_bytes()).hexdigest(),
                    "amazon",
                ], capture_output=True)
            self.assertNotEqual(build("invalid", "0" * 64).returncode, 0)
            self.assertEqual(build("combined").returncode, 0)
            merged = json.loads((folder / "combined" / path.name).read_bytes())
            self.assertEqual(merged["scopes"][0]["packages"], [current, item])
            item["version"] = current["version"]
            self.assertNotEqual(build("conflict").returncode, 0)
            self.assertFalse((folder / "conflict").exists())

    def test_retired_transfer_profile_cannot_be_built(self):
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "staging"
            result = subprocess.run(
                [sys.executable, "-B", BUILDER, "--output", output,
                 "--staging-base", "https://127.0.0.1:34567/v2", "amazon"],
                capture_output=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(output.exists())

    def test_unknown_provider_is_not_approved(self):
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "review"
            result = subprocess.run([sys.executable, "-B", BUILDER, "--output", output,
                                     "unapproved"], capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
