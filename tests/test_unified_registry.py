import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("catalog", ROOT / "scripts/build_unified_registry.py")
catalog = importlib.util.module_from_spec(spec)
spec.loader.exec_module(catalog)


class UnifiedRegistryTest(unittest.TestCase):
    def test_both_legacy_catalogs_follow_the_primary_registry(self):
        catalog.synchronize(check=True)
        registry = json.loads((ROOT / "registry.json").read_text())
        unified = json.loads((ROOT / "registry-unified.json").read_text())
        python = json.loads((ROOT / "registry-python.json").read_text())
        expected = [
            dict(entry, runtime=entry.get("runtime", "javascript"))
            for entry in registry["extensions"]
        ]
        self.assertEqual(unified["extensions"], expected)
        self.assertEqual(
            python["extensions"], [entry for entry in expected if entry["runtime"] == "python"]
        )
        self.assertIn("utilities", [entry["id"] for entry in python["extensions"]])

    def test_updates_refresh_both_feeds_without_rewriting_the_source(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "registry.json"
            source.write_bytes((ROOT / "registry.json").read_bytes())
            catalog.synchronize(root=root)
            registry = json.loads(source.read_text())
            entry = next(item for item in registry["extensions"] if item["id"] == "utilities")
            entry.update(version="99.0.0", sha256="f" * 64)
            original = json.dumps(registry)
            source.write_text(original)
            with self.assertRaisesRegex(ValueError, "stale"):
                catalog.synchronize(check=True, root=root)
            catalog.synchronize(root=root)
            catalog.synchronize(check=True, root=root)
            self.assertEqual(source.read_text(), original)
            for name in ("registry-unified.json", "registry-python.json"):
                feed = root / name
                self.assertIn(entry, json.loads(feed.read_text())["extensions"])
                feed.unlink()
                with self.assertRaisesRegex(ValueError, name):
                    catalog.synchronize(check=True, root=root)
                self.assertFalse(feed.exists())
                catalog.synchronize(root=root)

    def test_invalid_entries_leave_existing_feeds_untouched(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("registry-unified.json", "registry-python.json"):
                (root / name).write_text("original")
            for error, entry in [
                ("Duplicate", {"id": "a", "runtime": "python"}),
                ("Unexpected runtime", {"id": "b", "runtime": "unknown"}),
            ]:
                with self.subTest(error=error):
                    (root / "registry.json").write_text(json.dumps({
                        "version": 1, "updated_at": "2026-11-07T00:00:00Z",
                        "extensions": [{"id": "a"}, entry],
                    }))
                    with self.assertRaisesRegex(ValueError, error):
                        catalog.synchronize(root=root)
                    for name in ("registry-unified.json", "registry-python.json"):
                        self.assertEqual((root / name).read_text(), "original")
