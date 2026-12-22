#!/usr/bin/env python3
"""Build local packages and a detached catalog without updating the store."""

import argparse
import hashlib
import io
import json
import re
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZipFile

from build_packages import ROOT, package, provider_script


# Gateway support is maintained outside the application. An opt-in flag
# alone must never authorize a package in the independent catalog.
BASE_URL = "https://api.zarz.moe/v2"
NAMESPACE = "zarz-v2"
IDENTITIES = {
    "tidal-web": "tidal-web",
    "qobuz-web": "qobuz-web",
    "amazon": "amzn",
    "deezer": "deezer",
    "beatport": "beatport",
    "apple-music": "apple-music",
}


def build(provider):
    source = ROOT / "sources" / provider
    manifest = json.loads((source / "manifest.json").read_bytes())
    archive = package(source, provider_script(source, manifest))
    with ZipFile(io.BytesIO(archive)) as contents:
        raw = contents.read("manifest.json")
        script = contents.read("index.js")
    manifest = json.loads(raw)
    config = manifest["signedSession"]
    app = config["appVersion"]
    identity = IDENTITIES[provider]
    if (
        manifest["name"] != provider
        or manifest["minAppVersion"] != "5.6.0"
        or not re.fullmatch(re.escape(identity) + r"@\d+(?:\.\d+){1,3}", app)
        or config["namespace"] != NAMESPACE
        or config["baseUrl"] != BASE_URL
        or config["platform"] != "extension"
        or config["headerPrefix"] != "X-Zarz-"
        or config["schemeLabel"] != "ZARZ-HMAC-V1"
        or config.get("callbackUrl", "mornye://session-grant") != "mornye://session-grant"
        or config["endpoints"] != {
            "tickets": "/tickets",
            "bootstrap": "/bootstrap",
            "challenge": "/challenge",
            "exchange": "/session/exchange",
            "refresh": "/session/refresh",
        }
        or config.get("sharedDeviceVerification") is not True
        or config.get("proofOfWork") is not True
        or b"session.downloadBound" in script
        or "stagingFreeTransfer" in config
        or not manifest.get("version")
    ):
        raise ValueError(f"Refusing unapproved verification settings for {provider}")
    return archive, {
        "id": provider,
        "version": manifest["version"],
        "sha256": hashlib.sha256(archive).hexdigest(),
        "manifestSha256": hashlib.sha256(raw).hexdigest(),
        "scriptSha256": hashlib.sha256(script).hexdigest(),
    }


def retain_approved(scope, path, digest):
    """Keep only previously reviewed V2 tuples, never grant them new features."""
    raw = path.read_bytes()
    if not digest or hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("Previous catalog digest mismatch")
    previous = json.loads(raw)
    if previous.get("version") != 1 or len(previous["scopes"]) != 1:
        raise ValueError("Unexpected previous catalog")
    old = previous["scopes"][0]
    if any(old[key] != scope[key] for key in ("basePath", "namespace")):
        raise ValueError("Previous catalog scope mismatch")
    known = {(entry["id"], entry["version"]): entry for entry in scope["packages"]}
    for entry in old["packages"]:
        key = entry["id"], entry["version"]
        if key in known and known[key] != entry:
            raise ValueError("Conflicting package version")
        if key not in known:
            known[key] = entry
            scope["packages"].append(entry)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="New directory outside the repository")
    parser.add_argument("--retain-catalog", type=Path, help="Previously approved V2 catalog")
    parser.add_argument("--retain-sha256", help="Independently verified digest of that catalog")
    parser.add_argument("providers", nargs="+", choices=sorted(IDENTITIES))
    args = parser.parse_args()
    if args.output.resolve().is_relative_to(ROOT) or args.output.exists():
        parser.error("Choose a new directory outside the repository")
    selected = [build(name) for name in sorted(set(args.providers))]
    scope = {
        "basePath": urlsplit(BASE_URL).path,
        "namespace": NAMESPACE,
        "packages": [entry for _, entry in selected],
    }
    if args.retain_catalog:
        retain_approved(scope, args.retain_catalog, args.retain_sha256)
    elif args.retain_sha256:
        parser.error("--retain-sha256 requires --retain-catalog")
    args.output.mkdir(mode=0o700)
    for archive, entry in selected:
        (args.output / f"{entry['id']}.sflx").write_bytes(archive)
    catalog = {"version": 1, "scopes": [scope]}
    (args.output / "mornye-device-catalog.json").write_text(
        json.dumps(catalog, indent=2) + "\n", encoding="utf-8"
    )
    print(f"Created {len(selected)} local packages and a catalog for separate review.")


if __name__ == "__main__":
    main()
