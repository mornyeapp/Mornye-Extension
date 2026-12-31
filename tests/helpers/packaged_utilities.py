"""Import the actual utility package with offline host and HTTP substitutes."""

import importlib
import sys
from pathlib import Path
from types import ModuleType
from unittest.mock import patch

ARCHIVE = Path(__file__).resolve().parents[2] / "extensions/utilities.sflx"


class HTTPStatusError(Exception):
    def __init__(self, message, *, request, response):
        super().__init__(message)
        self.request = request
        self.response = response


def load_module(name, **overrides):
    package = ModuleType("packaged_utilities")
    package.__path__ = [str(ARCHIVE)]
    paths = ModuleType("mornye.core.paths")
    paths.data_path = Path
    httpx = ModuleType("httpx")
    httpx.HTTPStatusError = HTTPStatusError
    httpx.TimeoutException = TimeoutError
    stubs = {
        package.__name__: package,
        "httpx": httpx,
        "mornye": ModuleType("mornye"),
        "mornye.core": ModuleType("mornye.core"),
        "mornye.core.paths": paths,
        **overrides,
    }
    with patch.dict(sys.modules, stubs):
        return importlib.import_module(f"packaged_utilities.{name}")
