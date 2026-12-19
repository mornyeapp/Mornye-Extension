#!/usr/bin/env python3
"""Build reproducible source-backed extensions and refresh registry digests."""

import argparse
import hashlib
import io
import json
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo

from build_unified_registry import synchronize


ROOT = Path(__file__).resolve().parents[1]


def provider_script(source, manifest):
    # The app runs each index.js standalone. Keep its shared ranking logic
    # identical in source-based tests and in the installed package.
    code = (source / "index.js").read_bytes()
    if any(setting.get("key") == "preferExplicit" for setting in manifest.get("settings", [])):
        begin = b"// BEGIN generated from scripts/track_versions.js\n"
        end = b"// END generated track versions"
        before, marker, rest = code.partition(begin)
        _, closing, after = rest.partition(end)
        if not marker or not closing:
            raise ValueError(f"Missing track version markers in {source.name}")
        shared = (ROOT / "scripts" / "track_versions.js").read_bytes()
        code = before + begin + shared + end + after
    return code


def package(source, script):
    manifest = json.loads((source / "manifest.json").read_text())
    filenames = ["manifest.json", "index.js"]
    licenses = ["LICENSE", "COPYING", "NOTICE"]
    icon = manifest.get("icon")
    if icon:
        if not isinstance(icon, str) or Path(icon).name != icon or icon in (".", "..", *licenses):
            raise ValueError("Bundled icons must be a filename inside the provider source directory")
        if icon not in filenames:
            filenames.append(icon)
    buffer = io.BytesIO()
    with ZipFile(buffer, "w") as archive:
        for filename in filenames + licenses:
            entry = ZipInfo(filename, date_time=(2020, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            path = (ROOT if filename in licenses else source) / filename
            archive.writestr(
                entry, script if filename == "index.js" else path.read_bytes(),
                compress_type=ZIP_STORED if source.name == 'amazon' else ZIP_DEFLATED,
                compresslevel=9,
            )
    return buffer.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("providers", nargs="*", help="Source directory names (default: all)")
    parser.add_argument("--check", action="store_true", help="Verify without writing")
    args = parser.parse_args()
    providers = args.providers or sorted(path.name for path in (ROOT / "sources").iterdir() if path.is_dir())
    registry_path = ROOT / "registry.json"
    registry = json.loads(registry_path.read_text())
    timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00Z")
    changed = False
    stale = []
    # Validate every selected source before writing any artifacts.
    builds = []
    for provider in dict.fromkeys(providers):
        if Path(provider).name != provider or provider in (".", ".."):
            parser.error(f"Invalid provider directory: {provider}")
        source = ROOT / "sources" / provider
        manifest = json.loads((source / "manifest.json").read_text())
        matches = [entry for entry in registry["extensions"] if entry["id"] == manifest["name"]]
        if len(matches) != 1:
            parser.error(f"Expected one registry entry for {manifest['name']}")
        entry = matches[0]
        filename = Path(urlparse(entry["download_url"]).path).name
        if not filename.endswith(".sflx"):
            parser.error(f"Expected .sflx download URL for {provider}")
        script = provider_script(source, manifest)
        builds.append((provider, manifest, entry, ROOT / "extensions" / filename, package(source, script), script))

    for provider, manifest, entry, destination, data, script in builds:
        index = ROOT / "sources" / provider / "index.js"
        if index.read_bytes() != script:
            if args.check:
                stale.append(provider)
                continue
            index.write_bytes(script)
        digest = hashlib.sha256(data).hexdigest()
        archive_matches = destination.exists() and destination.read_bytes() == data
        registry_matches = entry["version"] == manifest["version"] and entry.get("sha256") == digest
        if not archive_matches or not registry_matches:
            if args.check:
                stale.append(provider)
                continue
            destination.write_bytes(data)
            entry.update(version=manifest["version"], sha256=digest, updated_at=timestamp)
            changed = True
        print(f"{provider} {manifest['version']} {digest}")

    if stale:
        parser.exit(1, "Stale packages or registry entries: " + ", ".join(stale) + "\n")
    if changed:
        registry["updated_at"] = timestamp
        registry_path.write_text(json.dumps(registry, indent=2, ensure_ascii=False) + "\n")
    try:
        synchronize(check=args.check)
    except ValueError as error:
        parser.exit(1, str(error) + "\n")


if __name__ == "__main__":
    main()
