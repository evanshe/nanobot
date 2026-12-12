"""Build the public Python sandbox argv against synthetic workspace roots."""
import json
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.execution.sandbox import build_sandbox_argv

request = json.load(sys.stdin)
with patch("nanobot.execution.sandbox.get_media_dir", return_value=Path(request["media"])):
    json.dump(build_sandbox_argv(request["backend"], request["command"], request["workspace"], request["cwd"], sandbox_ro_binds=request["ro"], sandbox_rw_binds=request["rw"]), sys.stdout)
