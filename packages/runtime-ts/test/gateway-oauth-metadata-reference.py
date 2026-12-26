"""Actual source token loaders and status adapters over explicit synthetic files only."""
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from oauth_cli_kit.storage import FileTokenStorage

from nanobot.cli.typescript_installation import inspect_typescript_oauth_backends
from nanobot.providers.registry import find_by_name
from nanobot.webui.settings_model_oauth import oauth_provider_status

args = json.load(sys.stdin)
root = Path(args['root'])
result = []
# No host-store discovery or Codex auto-import is authorized by a metadata read.
def storage(**kwargs):
    kwargs['import_codex_cli'] = False
    return FileTokenStorage(**kwargs)

for case in args['cases']:
    path = root / 'auth' / case['filename']
    with patch.dict(os.environ, {'OAUTH_CLI_KIT_TOKEN_PATH': str(path)}, clear=True), patch('oauth_cli_kit.storage.FileTokenStorage', storage), patch('nanobot.providers.xai_oauth.get_xai_oauth_storage_path', return_value=path):
        result.append(oauth_provider_status(find_by_name(case['provider'])))
print(json.dumps({'statuses': result, 'available': inspect_typescript_oauth_backends()}))
