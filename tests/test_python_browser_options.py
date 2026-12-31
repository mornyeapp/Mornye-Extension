"""Check the packaged browser policy without starting a browser."""

import logging
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

if __package__:
    from .helpers.packaged_utilities import load_module
else:
    from helpers.packaged_utilities import load_module


class BrowserOptionsTest(unittest.TestCase):
    def test_software_webgl_requires_explicit_host_consent(self):
        stubs = {
            "pydoll.browser.chromium": SimpleNamespace(Chrome=None),
            "pydoll.browser.options": SimpleNamespace(ChromiumOptions=mock.Mock),
            "pydoll.browser.managers.browser_process_manager": SimpleNamespace(
                BrowserProcessManager=None
            ),
            "pydoll.protocol.network.events": SimpleNamespace(NetworkEvent=None),
        }
        with mock.patch.object(logging.getLogger("asyncio"), "setLevel"):
            browser = load_module("solver", **stubs)
        with tempfile.TemporaryDirectory() as profile:
            browser.logger = mock.Mock()
            browser._get_profile_dir = lambda: profile
            browser._find_chrome = lambda: "example"
            browser._sweep_stale_browser_dirs_once = lambda: None
            for value in (None, "0", "yes", "1"):
                env = {} if value is None else {"MORNYE_ALLOW_UNSAFE_SWIFTSHADER": value}
                with self.subTest(value=value), mock.patch.dict(os.environ, env, clear=True):
                    options, _ = browser.build_chromium_options()
                    flags = options.add_argument.call_args_list
                    enabled = mock.call("--enable-unsafe-swiftshader") in flags
                    self.assertEqual(enabled, value == "1")
                    if enabled:
                        self.assertNotIn(mock.call("--no-sandbox"), flags)
                        self.assertNotIn(mock.call("--disable-setuid-sandbox"), flags)
            browser.logger.warning.assert_called_once()


if __name__ == "__main__":
    unittest.main()
