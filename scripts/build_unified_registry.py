"""Build the two legacy catalogs from the single store registry."""

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def legacy_catalogs(root=ROOT):
    registry = json.loads((root / "registry.json").read_text())
    entries = []
    seen = set()
    for original in registry["extensions"]:
        if original["id"] in seen:
            raise ValueError("Duplicate extension id: " + original["id"])
        seen.add(original["id"])
        runtime = original.get("runtime", "javascript")
        if runtime not in ("javascript", "python"):
            raise ValueError("Unexpected runtime for " + original["id"])
        entries.append(dict(original, runtime=runtime))

    # Python installations can auto-install every listed package. Keep their
    # old feed Python-only, even when both runtimes share the source catalog.
    python = [entry for entry in entries if entry["runtime"] == "python"]
    return {
        "registry-unified.json": dict(registry, extensions=entries),
        "registry-python.json": dict(
            registry,
            updated_at=max(
                (entry.get("updated_at") or registry["updated_at"] for entry in python),
                default=registry["updated_at"],
            ),
            extensions=python,
        ),
    }


def synchronize(*, check=False, root=ROOT):
    for name, catalog in legacy_catalogs(root).items():
        destination = root / name
        expected = json.dumps(catalog, indent=2, ensure_ascii=False) + "\n"
        if destination.exists() and destination.read_text() == expected:
            continue
        if check:
            raise ValueError(f"{name} is stale; run scripts/build_unified_registry.py")
        destination.write_text(expected)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify without writing")
    args = parser.parse_args()
    try:
        synchronize(check=args.check)
    except ValueError as error:
        parser.exit(1, str(error) + "\n")


if __name__ == "__main__":
    main()
