"""A refused /bootstrap must say why, and must not be blamed on Turnstile."""

import ast
import json
import re
import sys
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]


def load_refusal():
    with ZipFile(ROOT / "extensions/utilities.sflx") as archive:
        errors_source = archive.read("signed_session_errors.py")
        tree = ast.parse(archive.read("signed_session_mobile.py"))
    errors = types.ModuleType("packaged_signed_session_errors")
    sys.modules[errors.__name__] = errors  # dataclasses looks its module up
    exec(compile(errors_source, "signed_session_errors.py", "exec"), errors.__dict__)
    wanted = [
        node for node in tree.body
        if isinstance(node, ast.FunctionDef) and node.name == "_bootstrap_refusal"
    ]
    module = ast.parse("from __future__ import annotations\n")
    module.body.extend(wanted)
    namespace = {"re": re, "Any": Any, "parse_session_error": errors.parse_session_error}
    exec(compile(module, "packaged bootstrap refusal", "exec"), namespace)
    return namespace["_bootstrap_refusal"]


def response(body, headers=None):
    return SimpleNamespace(
        status_code=403, reason_phrase="Forbidden", content=body.encode(),
        text=body, headers=headers or {},
    )


class BootstrapRefusalTest(unittest.TestCase):
    def setUp(self):
        self.refusal = load_refusal()

    def test_the_gateways_own_reason_is_named(self):
        message = self.refusal(response(json.dumps({
            "error": "install blocked", "code": "INSTALL_BLOCKED", "origin": "gateway",
        })))
        self.assertIn("403 Forbidden", message)
        self.assertIn("origin=gateway, code=INSTALL_BLOCKED, error=install blocked", message)

    def test_a_cloudflare_page_is_named_without_the_visitors_address(self):
        message = self.refusal(response(
            "<html><title>Access\n denied</title><p>Your IP: 203.0.113.7</p></html>",
            {"server": "cloudflare", "cf-ray": "abc-MXP"},
        ))
        self.assertIn("page=Access denied, server=cloudflare, cf-ray=abc-MXP", message)
        self.assertNotIn("203.0.113.7", message)

    def test_an_empty_refusal_still_has_its_status(self):
        self.assertEqual(
            self.refusal(response("")), "403 Forbidden from the gateway's bootstrap"
        )


if __name__ == "__main__":
    unittest.main()
