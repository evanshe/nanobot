"""Python audio/settings reference with synthetic bytes and networking forbidden."""
import asyncio
import base64
import json
import os
import sys
import tempfile
from dataclasses import asdict
from pathlib import Path
from unittest.mock import patch

from nanobot.audio.transcription import (
    TranscriptionIngressError,
    resolve_transcription_config,
    transcribe_audio_data_url,
)
from nanobot.config.schema import Config
from nanobot.webui.settings_capabilities import (
    capability_settings_payload,
    update_transcription_settings,
)
from nanobot.webui.settings_contracts import MutationParams, WebUISettingsError

args = json.load(sys.stdin)
results = []
with patch.dict(os.environ, args.get("environment", {}), clear=True), patch("socket.getaddrinfo", side_effect=AssertionError("network forbidden")), patch("socket.socket.connect", side_effect=AssertionError("network forbidden")):
    if args["mode"] == "settings":
        for values in args["cases"]:
            config = Config.model_validate(args.get("config", {}))
            try:
                changed = update_transcription_settings(config, MutationParams(values))
                results.append({"changed": changed, "config": config.transcription.model_dump(by_alias=True), "payload": capability_settings_payload(config, oauth_status=lambda _spec: {"configured": False, "account": None, "expires_at": None, "login_supported": False})["transcription"]})
            except WebUISettingsError as error:
                results.append({"error": str(error)})
    elif args["mode"] == "effective":
        results = asdict(resolve_transcription_config(Config.model_validate(args.get("config", {}))))
    else:
        async def run():
            with tempfile.TemporaryDirectory(prefix="nanobot-audio-reference-") as directory:
                captured = []

                async def transcribe(path, _config):
                    file = Path(path)
                    captured.append({"extension": file.suffix, "bytes": base64.b64encode(file.read_bytes()).decode()})
                    return "synthetic audio reference text"

                for case in args["cases"]:
                    config = resolve_transcription_config(Config.model_validate(case.get("config", args.get("config", {}))))
                    try:
                        with patch("nanobot.audio.transcription.get_media_dir", return_value=Path(directory)), patch("nanobot.audio.transcription.transcribe_audio_file", side_effect=transcribe):
                            text = await transcribe_audio_data_url(case.get("data_url"), config, duration_ms=case.get("duration_ms"))
                        results.append({"text": text, **captured[-1]})
                    except TranscriptionIngressError as error:
                        results.append({"error": error.detail, **error.extra})
                    assert not list(Path(directory).iterdir())
        asyncio.run(run())
print(json.dumps(results))
