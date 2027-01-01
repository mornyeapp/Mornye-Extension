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
    def test_software_webgl_by_host(self):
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
        container, gpu = "/.dockerenv", "/dev/dri"
        cases = [
            # variable, host paths, software WebGL, --no-sandbox
            (None, (), False, True),
            ("0", (), False, True),
            ("yes", (), False, True),
            ("1", (), True, False),
            (None, (gpu,), False, True),
            (None, (container,), True, True),
            (None, ("/run/.containerenv",), True, True),
            (None, (container, gpu), False, True),
            (None, (container, "/dev/nvidiactl"), False, True),
            ("0", (container,), False, True),
            ("1", (container,), True, True),
            ("1", (container, gpu), True, True),
        ]
        exists = os.path.exists
        host = {*browser._CONTAINER_MARKERS, *browser._GPU_DEVICES}
        with tempfile.TemporaryDirectory() as profile:
            browser._get_profile_dir = lambda: profile
            browser._find_chrome = lambda: "example"
            browser._sweep_stale_browser_dirs_once = lambda: None
            for value, paths, webgl, no_sandbox in cases:
                browser.logger = mock.Mock()
                env = {} if value is None else {"MORNYE_ALLOW_UNSAFE_SWIFTSHADER": value}
                fake = lambda path: path in paths if path in host else exists(path)
                with self.subTest(value=value, paths=paths), mock.patch.dict(
                    os.environ, env, clear=True
                ), mock.patch.object(os.path, "exists", fake):
                    options, _ = browser.build_chromium_options()
                    flags = options.add_argument.call_args_list
                    self.assertEqual(mock.call("--enable-unsafe-swiftshader") in flags, webgl)
                    for flag in ("--no-sandbox", "--disable-setuid-sandbox"):
                        self.assertEqual(mock.call(flag) in flags, no_sandbox)
                    self.assertEqual(browser.logger.warning.called, value == "1")


if __name__ == "__main__":
    unittest.main()
