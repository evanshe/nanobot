"""Explicit private pilot projection; source credentials and runnable owners are excluded."""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import stat
import sys
import tempfile
import warnings
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Any, NotRequired, TypedDict, cast
from urllib.parse import urlsplit

from nanobot import __version__
from nanobot.channels.registry import discover_plugins
from nanobot.config.network import NetworkConfig
from nanobot.webui.session_identity import is_valid_webui_chat_id, webui_chat_id


class ProviderBinding(TypedDict):
    providerBase: str
    apiKey: str


class OAuthBinding(TypedDict):
    provider: str
    mockOrigin: NotRequired[str]


class PilotServices(TypedDict):
    providers: list[ProviderBinding]
    httpOrigins: list[str]
    oauthProviders: NotRequired[list[OAuthBinding]]
    providerProxy: NotRequired[str]
    dream: NotRequired[bool]
    cron: NotRequired[bool]
    triggers: NotRequired[bool]
    subagents: NotRequired[bool]
    channels: NotRequired[dict[str, dict[str, Any]]]
    channelProxy: NotRequired[str]
    channelConnect: NotRequired[list[str]]
    channelDelivery: NotRequired[bool]
    mcp: NotRequired[dict[str, str | dict[str, Any]]]
    mcpProxy: NotRequired[str]
    mcpOAuth: NotRequired[dict[str, dict[str, str]]]
    agentPlugins: NotRequired[list[str]]
    cliApps: NotRequired[dict[str, dict[str, Any]]]


def read_services(path: Path, *, synthetic: bool = False) -> PilotServices:
    raw: object = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("Explicit provider and HTTP-origin registry required")
    data = cast(dict[str, object], raw)
    providers, origins = data.get("providers"), data.get("httpOrigins")
    if set(data) - {"providers", "httpOrigins", "oauthProviders", "providerProxy", "dream", "cron", "triggers", "subagents", "channels", "channelProxy", "channelConnect", "channelDelivery", "mcp", "mcpProxy", "mcpOAuth", "agentPlugins", "cliApps"} or not isinstance(providers, list) or not isinstance(origins, list):
        raise ValueError("Invalid explicit service registry")
    bindings: list[ProviderBinding] = []
    for item in cast(list[object], providers):
        if not isinstance(item, dict):
            raise ValueError("Invalid explicit provider binding")
        row = cast(dict[str, object], item)
        base, key = row.get("providerBase"), row.get("apiKey")
        if set(row) != {"providerBase", "apiKey"} or not isinstance(base, str) or not isinstance(key, str):
            raise ValueError("Invalid explicit provider binding")
        _service_url(base)
        bindings.append({"providerBase": base.rstrip("/"), "apiKey": key})
    allowed: list[str] = []
    for origin in cast(list[object], origins):
        if not isinstance(origin, str):
            raise ValueError("Invalid HTTP service origin")
        _service_url(origin, origin_only=True)
        allowed.append(origin.rstrip("/"))
    if not 1 <= len(bindings) <= 32 or len(allowed) > 64 or len(set(allowed)) != len(allowed):
        raise ValueError("Invalid bounded service registry")
    if len({(row["providerBase"], row["apiKey"]) for row in bindings}) != len(bindings):
        raise ValueError("Duplicate explicit provider binding")
    result: PilotServices = {"providers": bindings, "httpOrigins": allowed}
    if "oauthProviders" in data:
        accounts = data["oauthProviders"]
        if not isinstance(accounts, list):
            raise ValueError("Invalid OAuth provider registry")
        raw_grants = cast(list[object], accounts)
        if len(raw_grants) > 3:
            raise ValueError("Invalid OAuth provider registry")
        grants: list[OAuthBinding] = []
        seen: set[str] = set()
        for item in raw_grants:
            if not isinstance(item, dict):
                raise ValueError("Invalid OAuth provider grant")
            grant = cast(dict[str, object], item)
            provider = grant.get("provider")
            if (not isinstance(provider, str) or provider not in {"openai_codex", "github_copilot", "xai_grok"}
                    or provider in seen or set(grant) - {"provider", "mockOrigin"}):
                raise ValueError("Invalid OAuth provider grant")
            seen.add(provider)
            binding: OAuthBinding = {"provider": provider}
            if "mockOrigin" in grant:
                origin = grant["mockOrigin"]
                if not synthetic or not isinstance(origin, str):
                    raise ValueError("OAuth fixture origins require a synthetic profile")
                _service_url(origin, origin_only=True)
                url = urlsplit(origin)
                if url.scheme != "http" or url.port is None:
                    raise ValueError("OAuth fixtures require explicit loopback HTTP ports")
                binding["mockOrigin"] = origin.rstrip("/")
            grants.append(binding)
        result["oauthProviders"] = grants
    if "providerProxy" in data:
        raw_proxy = data["providerProxy"]
        if not isinstance(raw_proxy, str) or "${" in raw_proxy or not (proxy := NetworkConfig.normalize_proxy(raw_proxy)):
            raise ValueError("An explicit provider proxy URL is required")
        if synthetic and urlsplit(proxy).hostname not in {"127.0.0.1", "::1"}:
            raise ValueError("Synthetic provider proxies must use loopback")
        result["providerProxy"] = proxy
    if "dream" in data:
        if not isinstance(data["dream"], bool):
            raise ValueError("Dream authority must be an explicit boolean")
        result["dream"] = data["dream"]
    if "cron" in data:
        if not isinstance(data["cron"], bool):
            raise ValueError("Cron authority must be an explicit boolean")
        result["cron"] = data["cron"]
    if "triggers" in data:
        if not isinstance(data["triggers"], bool):
            raise ValueError("Local trigger authority must be an explicit boolean")
        result["triggers"] = data["triggers"]
    if "subagents" in data:
        if not isinstance(data["subagents"], bool):
            raise ValueError("Subagent authority must be an explicit boolean")
        result["subagents"] = data["subagents"]
    if "channelProxy" in data:
        value = data["channelProxy"]
        if not isinstance(value, str) or "${" in value or not (proxy := NetworkConfig.normalize_proxy(value)):
            raise ValueError("An explicit external channel proxy URL is required")
        if synthetic and urlsplit(proxy).hostname not in {"127.0.0.1", "::1"}:
            raise ValueError("Synthetic external channel proxies must use loopback")
        result["channelProxy"] = proxy
    if "channels" in data:
        configs = data["channels"]
        if not isinstance(configs, dict):
            raise ValueError("Invalid explicit channel registry")
        channel_configs: dict[str, dict[str, Any]] = {}
        supported = set(discover_plugins()) - {"websocket"}
        for name, section in cast(dict[str, object], configs).items():
            if name not in supported or not isinstance(section, dict):
                raise ValueError("Invalid explicit channel grant")
            values = cast(dict[str, Any], section)
            if not isinstance(values.get("enabled"), bool) or "${" in json.dumps(values) or _CHANNEL_PATH_FIELDS.intersection(values):
                raise ValueError("Invalid explicit channel grant")
            if name in {"linear", "msteams"} and values.get("host") not in ("127.0.0.1", "::1"):
                raise ValueError("Channel listeners require explicit loopback scope")
            if name == "telegram" and values.get("webhookListenHost", values.get("webhook_listen_host", "127.0.0.1")) not in ("127.0.0.1", "::1"):
                raise ValueError("Channel listeners require explicit loopback scope")
            if name == "msteams" and any(
                key in values and values[key] is not True for key in ("validateInboundAuth", "validate_inbound_auth")
            ):
                raise ValueError("Teams requires authenticated ingress")
            if name == "feishu" and isinstance(instances := values.get("instances"), list):
                from nanobot.channels.feishu.instances import validate_instance_id

                ids: set[str] = set()
                for index, instance in enumerate(cast(list[object], instances)):
                    if not isinstance(instance, dict):
                        raise ValueError("Invalid Feishu channel instance")
                    entry = cast(dict[str, Any], instance)
                    raw_id = entry.get("id") or entry.get("instanceId") or entry.get("instance_id") or ("default" if index == 0 else f"assistant-{index + 1}")
                    if not isinstance(raw_id, str) or len(instance_id := validate_instance_id(raw_id)) > 64 or instance_id in ids:
                        raise ValueError("Invalid or duplicate Feishu channel instance ID")
                    ids.add(instance_id)
            if synthetic and not _synthetic_channel(name, values):
                raise ValueError("Synthetic channels require explicit local fixtures")
            channel_configs[name] = values
        result["channels"] = channel_configs
    if "channelConnect" in data:
        value = data["channelConnect"]
        if not isinstance(value, list):
            raise ValueError("Channel sign-in requires an explicit platform grant")
        supported = {"weixin"} if synthetic else {"feishu", "linear", "qq", "weixin", "whatsapp"}
        selected: list[str] = []
        for name in cast(list[object], value):
            if not isinstance(name, str) or name not in supported or name not in result.get("channels", {}) or name in selected:
                raise ValueError("Channel sign-in requires an explicit platform grant")
            selected.append(name)
        result["channelConnect"] = selected
    if "cliApps" in data:
        rows = data["cliApps"]
        if not isinstance(rows, dict) or len(cast(dict[str, object], rows)) > 64:
            raise ValueError("Invalid explicit CLI app grants")
        apps: dict[str, dict[str, Any]] = {}
        identities: set[str] = set()
        for name, entry in cast(dict[str, object], rows).items():
            if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", name) or not isinstance(entry, dict):
                raise ValueError("Invalid explicit CLI app grant")
            identity = name.replace("_", "-")
            if identity in identities:
                raise ValueError("Duplicate CLI app plugin identity")
            identities.add(identity)
            row = cast(dict[str, Any], entry)
            strategy, executable = row.get("strategy", "bundled"), row.get("entryPoint")
            args: object = row.get("managerArgs", [])
            if (
                set(row) - {"entryPoint", "strategy", "displayName", "version", "packageFile", "updateFile", "manager", "managerArgs"}
                or not isinstance(executable, str) or not _cli_arg(executable)
                or strategy not in ("bundled", "npm", "pip", "uv", "brew")
                or not _cli_arg(row.get("displayName", name)) or not _cli_arg(row.get("version", "local"))
                or strategy != "bundled" and (not re.fullmatch(r"[a-zA-Z0-9._+-]+", executable) or not _cli_arg(row.get("packageFile")))
                or strategy == "bundled" and (bool(set(row) & {"packageFile", "updateFile", "manager"}) or bool(args))
                or any(field in row and not _cli_arg(row[field]) for field in ("packageFile", "updateFile", "manager"))
                or not isinstance(args, list) or len(cast(list[object], args)) > 16
                or not all(_cli_arg(arg) for arg in cast(list[object], args))
            ):
                raise ValueError("Invalid CLI app executable or package grant")
            apps[name] = row
        result["cliApps"] = apps
    if "agentPlugins" in data:
        value = data["agentPlugins"]
        if not isinstance(value, list) or len(cast(list[object], value)) > 64:
            raise ValueError("Invalid explicit Agent Plugin grants")
        names: list[str] = []
        for name in cast(list[object], value):
            if not isinstance(name, str) or len(name) > 64 or not re.fullmatch(r"(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?", name) or name in names:
                raise ValueError("Invalid explicit Agent Plugin grant")
            names.append(name)
        result["agentPlugins"] = names
    if "mcp" in data:
        endpoints = data["mcp"]
        if not isinstance(endpoints, dict) or len(cast(dict[str, object], endpoints)) > 64:
            raise ValueError("Invalid explicit MCP grants")
        mcp: dict[str, str | dict[str, Any]] = {}
        for name, endpoint in cast(dict[str, object], endpoints).items():
            if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", name):
                raise ValueError("Invalid explicit MCP grant")
            if isinstance(endpoint, dict):
                values = cast(dict[str, object], endpoint)
                command, cwd = values.get("command"), values.get("cwd", "")
                args, env = values.get("args", []), values.get("envKeys", [])
                if (
                    set(values) - {"command", "args", "cwd", "envKeys"}
                    or not _mcp_argument(command) or not command or not _mcp_argument(cwd)
                    or not isinstance(args, list) or len(cast(list[object], args)) > 64
                    or not all(_mcp_argument(arg) for arg in cast(list[object], args))
                    or not isinstance(env, list) or len(cast(list[object], env)) > 64
                    or not all(_mcp_environment_key(key) for key in cast(list[object], env))
                    or len(set(cast(list[str], env))) != len(cast(list[str], env))
                ):
                    raise ValueError("Invalid explicit MCP stdio grant")
                mcp[name] = values
                continue
            if not isinstance(endpoint, str) or len(endpoint) > 2048 or not _mcp_argument(endpoint):
                raise ValueError("Invalid explicit MCP endpoint")
            _service_url(endpoint)
            url = urlsplit(endpoint)
            if (synthetic or url.scheme == "http") and not (
                url.scheme == "http" and url.hostname in {"127.0.0.1", "::1"} and url.port not in {None, 80}
            ):
                raise ValueError("MCP requires an explicit loopback HTTP endpoint")
            mcp[name] = endpoint
        result["mcp"] = mcp
    if "mcpProxy" in data:
        value = data["mcpProxy"]
        if not isinstance(value, str) or "${" in value or not (proxy := NetworkConfig.normalize_proxy(value)):
            raise ValueError("An explicit MCP proxy URL is required")
        if synthetic and urlsplit(proxy).hostname not in {"127.0.0.1", "::1"}:
            raise ValueError("Synthetic MCP proxies must use loopback")
        if not any(isinstance(grant, str) for grant in result.get("mcp", {}).values()):
            raise ValueError("An MCP proxy requires a remote MCP grant")
        result["mcpProxy"] = proxy
    if "mcpOAuth" in data:
        authorities = data["mcpOAuth"]
        if not isinstance(authorities, dict) or len(cast(dict[str, object], authorities)) > 64:
            raise ValueError("Invalid explicit MCP OAuth grants")
        oauth_grants: dict[str, dict[str, str]] = {}
        for name, authority in cast(dict[str, object], authorities).items():
            if not isinstance(result.get("mcp", {}).get(name), str) or not isinstance(authority, dict):
                raise ValueError("An MCP OAuth grant requires an approved remote MCP endpoint")
            grant = cast(dict[str, object], authority)
            if set(grant) - {"issuer", "clientId", "scope"}:
                raise ValueError("Invalid explicit MCP OAuth grant")
            issuer, client_id = grant.get("issuer"), grant.get("clientId")
            if not isinstance(issuer, str) or len(issuer) > 2048 or not _mcp_argument(issuer):
                raise ValueError("Invalid explicit MCP OAuth issuer")
            url = urlsplit(issuer)
            local = url.scheme == "http" and url.hostname in {"127.0.0.1", "::1"} and bool(url.port)
            if not (local or not synthetic and url.scheme == "https" and url.hostname) or url.username or url.password or url.query or url.fragment:
                raise ValueError("MCP OAuth requires an explicit HTTPS or loopback HTTP issuer")
            if "clientId" in grant and (not isinstance(client_id, str) or not re.fullmatch(r"[!-~]{1,1024}", client_id)):
                raise ValueError("Invalid explicit MCP OAuth client")
            scope = grant.get("scope")
            if "scope" in grant and (not isinstance(scope, str) or not re.fullmatch(r"[\x20-\x21\x23-\x5b\x5d-\x7e]{1,1024}", scope)):
                raise ValueError("Invalid explicit MCP OAuth scope")
            oauth_grants[name] = {
                "issuer": issuer,
                **({"clientId": client_id} if isinstance(client_id, str) and client_id else {}),
                **({"scope": scope} if isinstance(scope, str) and scope else {}),
            }
        result["mcpOAuth"] = oauth_grants
    if "channelDelivery" in data:
        delivery = data["channelDelivery"]
        if not isinstance(delivery, bool) or delivery and (not result.get("cron") or not result.get("channels")):
            raise ValueError("Scheduled external delivery requires explicit Cron and channel grants")
        result["channelDelivery"] = delivery
    return result


_CHANNEL_PATH_FIELDS = {"attachmentsDir", "attachments_dir", "databasePath", "database_path", "mediaDir", "media_dir", "stateDir", "state_dir"}


def _cli_arg(value: object) -> bool:
    return isinstance(value, str) and 0 < len(value) <= 4096 and not re.search(r"[\x00-\x1f]", value)


def _mcp_argument(value: object) -> bool:
    return isinstance(value, str) and len(value) <= 4096 and not re.search(r"[\x00\r\n]", value) and "${" not in value


def _mcp_environment_key(value: object) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[A-Z_][A-Z0-9_]{0,127}", value)) and not re.match(
        r"(?:LD_|DYLD_|PATH$|HOME$|NODE_OPTIONS$|PYTHONPATH$|PYTHONHOME$|BASH_ENV$|ENV$|PLUGIN_)", value,
    )


def _synthetic_channel(name: str, values: dict[str, Any]) -> bool:
    loopback = {"127.0.0.1", "::1", "localhost"}

    def port(value: object) -> bool:
        return type(value) is int and 1 <= value <= 65535

    def local_url(field: str, schemes: tuple[str, ...]) -> bool:
        value = values.get(field)
        if not isinstance(value, str):
            return False
        try:
            parsed = urlsplit(value)
            return (parsed.scheme in schemes and parsed.hostname in loopback and port(parsed.port)
                    and not parsed.username and not parsed.password and not parsed.fragment)
        except ValueError:
            return False

    if name == "signal":
        return (values.get("daemonHost") in ("127.0.0.1", "localhost") and port(values.get("daemonPort"))
                and not {"daemon_host", "daemon_port"}.intersection(values))
    if name == "email":
        return (all(values.get(field) in ("127.0.0.1", "::1", "localhost") for field in ("imapHost", "smtpHost"))
                and all(port(values.get(field)) for field in ("imapPort", "smtpPort"))
                and not {"imap_host", "smtp_host", "imap_port", "smtp_port"}.intersection(values))
    endpoints = {
        "napcat": ("wsUrl", "ws_url", ("ws", "wss")),
        "mattermost": ("serverUrl", "server_url", ("http", "https")),
        "matrix": ("homeserver", "", ("http", "https")),
        "mochat": ("baseUrl", "base_url", ("http", "https")),
        "weixin": ("baseUrl", "base_url", ("http", "https")),
    }
    spec = endpoints.get(name)
    if spec is None or spec[1] in values or not local_url(spec[0], spec[2]):
        return False
    if name == "mochat":
        fields = {"socketUrl", "socket_url"}.intersection(values)
        return len(fields) == 0 or len(fields) == 1 and (
            values[field := next(iter(fields))] == "" or local_url(field, ("http", "https"))
        )
    return name != "weixin" or (local_url("cdnBaseUrl", ("http", "https"))
                               and "cdn_base_url" not in values
                               and isinstance(values.get("token"), str) and bool(values["token"]))


def _service_url(value: str, *, origin_only: bool = False) -> None:
    url = urlsplit(value)
    if not url.hostname or url.username or url.password or url.query or url.fragment or url.scheme not in {"https", "http"} or url.scheme == "http" and url.hostname not in {"127.0.0.1", "::1"} or origin_only and url.path not in {"", "/"}:
        raise ValueError("Services require HTTPS or explicit loopback HTTP without credentials or query")
    _ = url.port


_ROOT_NAMES = ("configRoot", "stateRoot", "workspaceRoot")
_EXCLUDED_CONFIG = {"auth", "pairing.json", "whatsapp-auth", "weixin", "matrix-store", "linear", "mochat", "cli-apps", "mcp", "runtime-data", "plugin-data", "updates", "gateway"}
_CONFIG_STORES = {"sessions", "media", "cron", "delivery", "llm_usage.sqlite3", "llm_usage.sqlite3-wal", "llm_usage.sqlite3-shm"}
_WEBUI_STORES = {"sidebar-state.json", "workspace-state.json", "star-prompt.json", "background.json", "background"}


def _absolute(raw: str | Path) -> Path:
    path = Path(raw)
    if not path.is_absolute() or any(char in str(path) for char in "\0\r\n"):
        raise ValueError("Pilot roots must be explicit canonical absolute paths")
    from nanobot.cli.typescript_windows_profile import require_windows_local_storage

    require_windows_local_storage(path)
    if path.resolve() != path:
        raise ValueError("Pilot roots must be explicit canonical absolute paths")
    return path


def _within(root: Path, path: Path) -> bool:
    return path == root or path.is_relative_to(root)


def _remap(value: Any, mapping: list[tuple[Path, Path]]) -> Any:
    if isinstance(value, str):
        path = Path(value)
        if path.is_absolute() and ".." not in path.parts:
            for old, new in mapping:
                if path.is_relative_to(old):
                    return str(new / path.relative_to(old))
    if isinstance(value, list):
        return [_remap(item, mapping) for item in cast(list[Any], value)]
    if isinstance(value, dict):
        return {key: _remap(item, mapping) for key, item in cast(dict[str, Any], value).items()}
    return value


def _private_json(path: Path, value: object) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    path.chmod(0o600)


def _snapshot(source: Path, target: Path, records: dict[str, tuple[int, int, int, int, str]], budget: list[int]) -> None:
    info = source.lstat()
    if (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or source.resolve() != source
            or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode))
            or stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
        raise ValueError("Source snapshot contains an alias or unsupported file")
    if len(records) >= 100000:
        raise ValueError("Pilot copy exceeds the supported file inventory")
    if stat.S_ISDIR(info.st_mode):
        target.mkdir(mode=0o700, parents=True, exist_ok=True)
        records[str(source)] = (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, "directory")
        for child in sorted(source.iterdir()):
            _snapshot(child, target / child.name, records, budget)
    else:
        budget[0] += info.st_size
        if budget[0] > 2 * 1024**3:
            raise ValueError("Pilot copy exceeds the supported two-GiB snapshot")
        digest = hashlib.sha256()
        with source.open("rb") as original, target.open("xb") as copied:
            while chunk := original.read(1024 * 1024):
                digest.update(chunk)
                copied.write(chunk)
        target.chmod(0o600)
        records[str(source)] = (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, digest.hexdigest())


def _disable_copied_cron(root: Path) -> None:
    execution = root / "cron" / "execution"
    if execution.is_dir():
        shutil.rmtree(execution)

    def disable(raw: object) -> None:
        if not isinstance(raw, dict):
            return
        job = cast(dict[str, object], raw)
        job["enabled"] = False
        state = job.get("state")
        if isinstance(state, dict):
            job_state = cast(dict[str, object], state)
            job_state["nextRunAtMs"] = None
            job_state.pop("next_run_at_ms", None)
            payload = job.get("payload")
            if isinstance(payload, dict):
                values = cast(dict[str, object], payload)
                message = values.get("message")
                if values.get("kind", "agent_turn") == "agent_turn" and (
                    not isinstance(message, str) or not message.strip() or len(message.encode("utf-16-le")) > 64_000
                ):
                    job_state["lastStatus"] = "error"
                    job_state["lastError"] = "Automation message must have 1 to 32,000 characters."

    jobs = root / "cron" / "jobs.json"
    if jobs.exists():
        raw: dict[str, object] = json.loads(jobs.read_text(encoding="utf-8"))
        rows = raw.get("jobs")
        if isinstance(rows, list):
            for row in cast(list[object], rows):
                disable(row)
        _private_json(jobs, raw)

    actions = root / "cron" / "action.jsonl"
    if actions.exists():
        rows = [cast(dict[str, object], json.loads(line)) for line in actions.read_text(encoding="utf-8").splitlines() if line.strip()]
        for row in rows:
            if row.get("action") in {"add", "update"}:
                disable(row.get("params"))
        actions.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")



def _isolate_copied_triggers(workspace: Path, config: Path) -> None:
    root = workspace / "triggers"
    if not root.is_dir():
        return
    private = config / "local-triggers"
    root.rename(private)
    for name in ("inbox", "processing", "failed"):
        path = private / name
        if path.is_dir():
            shutil.rmtree(path)
    records = private / "triggers.json"
    if records.exists():
        raw: dict[str, object] = json.loads(records.read_text(encoding="utf-8"))
        rows = raw.get("triggers")
        if isinstance(rows, list):
            for row in cast(list[dict[str, object]], rows):
                row["enabled"] = False
                row.pop("sessionGeneration", None)
                row.pop("session_generation", None)
        _private_json(records, raw)



def _verify_snapshot(records: dict[str, tuple[int, int, int, int, str]]) -> None:
    for name, original in records.items():
        info = Path(name).lstat()
        if (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns) != original[:4]:
            raise ValueError("Source changed during the explicit quiescent snapshot")


def _validate_copied_session_numbers(staging: Path) -> None:
    from nanobot.session.typescript_eligibility import (
        validate_session_database_numbers,
        validate_session_json_numbers,
    )

    for root in (staging / "state", staging / "config/sessions", staging / "workspace/sessions"):
        for directory, children, names in os.walk(root):
            if "jsonl-backup" in children:
                children.remove("jsonl-backup")
            for name in names:
                path = Path(directory) / name
                if name == "sessions.sqlite3":
                    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as database:
                        validate_session_database_numbers(database)
                elif name.endswith(".jsonl"):
                    with path.open(encoding="utf-8") as source:
                        for line in source:
                            if line.strip():
                                validate_session_json_numbers(line)
                elif name.endswith(".checkpoint.json"):
                    validate_session_json_numbers(path.read_text(encoding="utf-8"))


def _rewrite_copied_data(root: Path, mapping: list[tuple[Path, Path]]) -> None:
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root)
        if relative.parts[0] == "workspace" and (len(relative.parts) < 2 or relative.parts[1] not in {".nanobot", "memory", "sessions", "cron", "triggers", "subagents"}) and path.name != ".workspace":
            continue
        if not path.is_file() or path.name.endswith(("-wal", "-shm")):
            continue
        if path.suffix in {".sqlite", ".sqlite3", ".db"}:
            # All files including WAL were copied under the source's exclusive
            # store lease. SQLite touches only this private copy, never the source.
            temporary = path.with_name(path.name + ".private-backup")
            with closing(sqlite3.connect(path)) as copied, closing(sqlite3.connect(temporary)) as backup:
                copied.backup(backup)
            temporary.replace(path)
            for suffix in ("-wal", "-shm"):
                path.with_name(path.name + suffix).unlink(missing_ok=True)
            with closing(sqlite3.connect(path)) as database, database:
                def quote(name: str) -> str:
                    return '"' + name.replace('"', '""') + '"'

                tables = database.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()
                for (table,) in tables:
                    columns = [row[1] for row in database.execute(f"PRAGMA table_info({quote(table)})")]
                    for row in database.execute(f"SELECT rowid, * FROM {quote(table)}").fetchall():
                        for column, value in zip(columns, row[1:]):
                            if not isinstance(value, str):
                                continue
                            try:
                                decoded = json.loads(value)
                                remapped = _remap(decoded, mapping)
                                rewritten = json.dumps(remapped, ensure_ascii=False, separators=(",", ":")) if decoded != remapped else value
                            except (ValueError, TypeError):
                                rewritten = _remap(value, mapping)
                            if rewritten != value:
                                database.execute(f"UPDATE {quote(table)} SET {quote(column)}=? WHERE rowid=?", (rewritten, row[0]))
            path.chmod(0o600)
        elif path.suffix in {".json", ".jsonl"}:
            try:
                rows = path.read_text(encoding="utf-8").splitlines() if path.suffix == ".jsonl" else [path.read_text(encoding="utf-8")]
                rewritten = [json.dumps(_remap(json.loads(row), mapping), ensure_ascii=False) for row in rows]
                path.write_text("\n".join(rewritten) + "\n", encoding="utf-8")
            except (ValueError, UnicodeError):
                raise ValueError("Structured copied data is invalid") from None
        elif path.name == ".workspace":
            path.write_text(_remap(path.read_text(encoding="utf-8").strip(), mapping) + "\n", encoding="utf-8")


def _bind_copied_subagents(state: Path, workspace: Path, target_workspace: Path) -> int:
    """Bind a legacy child only to the copied conversation containing its original input."""
    marker = workspace / ".nanobot" / "workspace-id"
    if marker.is_file():
        identity = marker.read_text(encoding="utf-8").strip()
        candidates = [state / identity] if re.fullmatch(r"[0-9a-f]{32}", identity) else []
    else:
        candidates = [path for path in state.iterdir() if re.fullmatch(r"[0-9a-f]{32}", path.name)]
    owned = [
        path / "sessions.sqlite3" for path in candidates
        if (path / ".workspace").is_file() and (path / ".workspace").read_text(encoding="utf-8").strip() == str(target_workspace)
        and (path / "sessions.sqlite3").is_file()
    ]
    if len(owned) != 1:
        return 0

    with closing(sqlite3.connect(owned[0])) as db, db:
        tables = {name for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {"sessions", "messages"} <= tables:
            return 0
        rows = db.execute("""
            SELECT key, metadata FROM sessions
            WHERE json_valid(metadata) AND json_extract(metadata, '$.session_type')='subagent'
               AND json_extract(metadata, '$.parent_generation') IS NULL
        """).fetchall()
        isolated = len(rows)
        for key, raw in rows:
            metadata = json.loads(raw)
            task = metadata.get("subagent_task")
            parent = metadata.get("parent_session_key")
            if not isinstance(task, dict) or not isinstance(parent, str) or not is_valid_webui_chat_id(webui_chat_id(parent)):
                continue
            values = cast(dict[str, object], task)
            task_id, turn, created = values.get("task_id"), values.get("origin_turn_id"), values.get("created_at")
            if (not isinstance(task_id, str) or key != f"subagent:{task_id}" or values.get("owner") != parent
                    or not isinstance(turn, str) or not turn or not isinstance(created, (int, float))
                    or isinstance(created, bool) or not 0 < created < 253_402_300_800):
                continue
            row = db.execute("SELECT generation, metadata, created_at FROM sessions WHERE key=? AND json_valid(metadata)", (parent,)).fetchone()
            if not row:
                continue
            generation, parent_raw, parent_created = row
            if not isinstance(generation, str) or not generation or not isinstance(parent_created, str):
                continue
            parent_metadata = json.loads(parent_raw)
            if not isinstance(parent_metadata, dict):
                continue
            parent_values = cast(dict[str, object], parent_metadata)
            if parent_values.get("session_type", "conversation") != "conversation" or parent_values.get("_webui_preset_draft"):
                continue
            try:
                if datetime.fromisoformat(parent_created).timestamp() > created:
                    continue
            except (ValueError, OverflowError, OSError):
                continue
            display_match = "history_entries" in tables and db.execute("""
                SELECT 1 FROM history_entries WHERE session_key=? AND kind='input' AND json_valid(record)
                AND json_extract(record, '$.turn_id')=? AND json_type(record, '$.created_at_ms')='integer'
                AND json_extract(record, '$.created_at_ms') BETWEEN 1 AND ? LIMIT 1
            """, (parent, turn, int(created * 1000))).fetchone()
            if not display_match:
                matches = db.execute("""
                    SELECT json_extract(record, '$.timestamp') FROM messages
                    WHERE session_key=? AND json_valid(record) AND json_extract(record, '$.role')='user'
                    AND (json_extract(record, '$.webui_turn_id')=? OR json_extract(record, '$.turn_id')=?)
                """, (parent, turn, turn))
                for (stamp,) in matches:
                    try:
                        if isinstance(stamp, str) and datetime.fromisoformat(stamp).timestamp() <= created:
                            break
                    except (ValueError, OverflowError, OSError):
                        continue
                else:
                    continue
            metadata["parent_generation"] = generation
            db.execute("UPDATE sessions SET metadata=? WHERE key=?", (json.dumps(metadata, ensure_ascii=False), key))
            isolated -= 1
        return isolated


def create_private_pilot(*, source: dict[str, str], destination: Path, services_path: Path, model: str, provenance: str, source_stopped: bool) -> Path:
    if sys.platform not in {"linux", "darwin", "win32"} or not source_stopped or provenance not in {"synthetic-fixture", "explicit-source"}:
        raise ValueError("Pilot creation requires a supported platform, explicit provenance and a stopped source")
    original = {name: _absolute(source[name]) for name in _ROOT_NAMES}
    # A state/workspace ancestor of config could copy authentication domains
    # wholesale. A workspace nested under config is safe only when state is disjoint.
    config_root, state_root, workspace_root = (original[name] for name in _ROOT_NAMES)
    from nanobot.config.runtime_owner import require_typescript_tool_compatibility

    require_typescript_tool_compatibility(config_root / "config.json")
    if _within(state_root, config_root) or _within(workspace_root, config_root) or _within(state_root, workspace_root) or _within(workspace_root, state_root):
        raise ValueError("Source state/workspace roots must not contain config or overlap each other")
    destination = _absolute(destination)
    if destination.exists() or any(_within(path, destination) or _within(destination, path) for path in original.values()):
        raise ValueError("Pilot destination must be new and disjoint from every source root")
    services_path = _absolute(services_path)
    if not stat.S_ISREG(services_path.lstat().st_mode) or services_path.stat().st_size > 1024 * 1024 or services_path.stat().st_nlink != 1 or os.name != "nt" and services_path.stat().st_mode & 0o077:
        raise ValueError("Explicit service registry must be a private regular file")
    from nanobot.cli.typescript_windows_profile import check_windows_pilot_acl

    check_windows_pilot_acl((services_path,))
    services = read_services(services_path, synthetic=provenance == "synthetic-fixture")
    if not model.strip() or any(char in model for char in "\r\n\0"):
        raise ValueError("An explicit active Chat Completions model is required")
    destination.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".typescript-pilot-", dir=destination.parent))
    target = {name: destination / leaf for name, leaf in zip(_ROOT_NAMES, ("config", "state", "workspace"))}
    temporary = {name: staging / leaf for name, leaf in zip(_ROOT_NAMES, ("config", "state", "workspace"))}
    records: dict[str, tuple[int, int, int, int, str]] = {}
    try:
        check_windows_pilot_acl((staging,), limit_acl=True)
        for path in temporary.values():
            path.mkdir(mode=0o700)
        from nanobot.data_access import data_access, profile_data_paths

        stores = profile_data_paths(home=original["configRoot"], data_dir=original["configRoot"], config=original["configRoot"] / "config.json", workspace=original["workspaceRoot"])
        with data_access((*stores, original["stateRoot"]), updating=True):
            config_path = original["configRoot"] / "config.json"
            require_typescript_tool_compatibility(config_path)
            _snapshot(config_path, staging / "source-config.json", records, [0])
            raw = json.loads((staging / "source-config.json").read_text(encoding="utf-8"))
            environment = dict(os.environ)
            try:
                os.environ.clear()
                os.environ["HOME"] = str(staging)
                from nanobot.config.schema import Config

                raw = Config.model_validate(raw).model_dump(mode="json", by_alias=True)
            finally:
                os.environ.clear()
                os.environ.update(environment)
            budget = [0]
            for name in _CONFIG_STORES:
                path = original["configRoot"] / name
                if path.exists() and not _within(original["stateRoot"], path):
                    _snapshot(path, temporary["configRoot"] / name, records, budget)
            webui = original["configRoot"] / "webui"
            (temporary["configRoot"] / "webui").mkdir(mode=0o700)
            for name in _WEBUI_STORES:
                if (webui / name).exists():
                    _snapshot(webui / name, temporary["configRoot"] / "webui" / name, records, budget)
            for name in ("stateRoot", "workspaceRoot"):
                _snapshot(original[name], temporary[name], records, budget)
            _verify_snapshot(records)
        (staging / "source-config.json").unlink()
        _validate_copied_session_numbers(staging)
        mapping = sorted([(original[name], target[name]) for name in _ROOT_NAMES], key=lambda pair: -len(str(pair[0])))
        _rewrite_copied_data(staging, mapping)
        # Preserve user policy and ordinary preferences; executable integrations
        # and source connection credentials are projected out explicitly.
        defaults = _remap(raw.get("agents", {}).get("defaults", {}), mapping)
        dream = defaults["dream"]
        dream["enabled"] = False
        defaults.update({"workspace": str(target["workspaceRoot"]), "provider": "openai", "model": model, "modelPreset": None, "fallbackModels": [], "langfuseEnabled": False, "api": {"supportedApis": ["chat_completions"], "preferredApi": "chat_completions"}})
        for name in ("model_preset", "fallback_models", "langfuse_enabled"):
            defaults.pop(name, None)
        tools = _remap(raw.get("tools", {}), mapping)
        for name in ("mcpServers", "mcp_servers", "imageGeneration", "image_generation", "cliApps", "cli_apps", "my"):
            tools.pop(name, None)
        shell = tools.setdefault("exec", {})
        if sys.platform == "linux":
            if shell.get("sandbox", "") not in {"", "bwrap"}:
                raise ValueError("The private Linux pilot cannot substitute another configured sandbox")
            shell["sandbox"] = "bwrap"
        else:
            shell["enable"] = False
        web = tools.setdefault("web", {})
        web.update({"useProxy": False, "fetch": {"useJinaReader": False}, "search": {"apiKey": "", "baseUrl": ""}})
        web.pop("use_proxy", None)
        tools.update({"webuiAllowRemotePackageInstall": False, "mcpServers": {}, "imageGeneration": {"enabled": False}, "cliApps": {"enable": bool(services.get("cliApps"))}, "my": {"enable": False}})
        tools.pop("webui_allow_remote_package_install", None)
        presets = _remap(raw.get("modelPresets", raw.get("model_presets", {})), mapping)
        for preset in presets.values():
            for name in ("extraHeaders", "extra_headers", "extraBody", "extra_body", "extraQuery", "extra_query"):
                preset.pop(name, None)
        override = dream.get("modelOverride")
        projection_notes: list[str] = []
        if override and override != "default" and presets.get(override, {}).get("provider") != "openai":
            dream["modelOverride"] = None
            if services.get("dream"):
                note = "The source Dream model override uses a connection outside the copied provider scope. Select a bound pilot preset before enabling Dream."
                projection_notes.append(note)
                warnings.warn(note, stacklevel=2)
        first = services["providers"][0]
        projected = {"agents": {"defaults": defaults}, "providers": {"openai": {"apiBase": first["providerBase"], "apiKey": first["apiKey"], "api": {"supportedApis": ["chat_completions"], "preferredApi": "chat_completions"}}}, "modelPresets": presets, "tools": tools, "channels": {"websocket": {"enabled": True, "host": "127.0.0.1", "port": 0, "tokenIssueSecret": secrets.token_urlsafe(32)}}, "gateway": {"host": "127.0.0.1", "port": 0, "heartbeat": {"enabled": False}}}
        projected["channels"].update(services.get("channels", {}))
        if "providerProxy" in services:
            projected["network"] = {"proxy": services["providerProxy"]}
        _private_json(temporary["configRoot"] / "config.json", projected)
        if services.get("cron"):
            _disable_copied_cron(temporary["configRoot"])
        if services.get("triggers"):
            _isolate_copied_triggers(temporary["workspaceRoot"], temporary["configRoot"])
        if services.get("subagents"):
            isolated = _bind_copied_subagents(temporary["stateRoot"], temporary["workspaceRoot"], target["workspaceRoot"])
            if isolated:
                note = f"{isolated} copied subagent task(s) remain isolated because their original parent conversation generation could not be verified."
                projection_notes.append(note)
                warnings.warn(note, stacklevel=2)
        manifest = {"schema_version": 1, "runtime": "typescript", "version": __version__, "provenance": provenance, "source": {name: str(path) for name, path in original.items()}, "target": {name: str(path) for name, path in target.items()}, "services": services, "model": model, "source_snapshot": {name: record[4] for name, record in records.items()}, "excluded_source_domains": sorted(_EXCLUDED_CONFIG), "external_owners_disabled": ["delivery", *([] if services.get("channels") else ["channels"]), "tracing", *([] if services.get("agentPlugins") else ["plugins"]), *([] if services.get("mcp") else ["mcp"]), *([] if services.get("cliApps") else ["cli"]), "write_recovery", *([] if services.get("dream") else ["dream"]), *([] if services.get("cron") else ["cron"]), *([] if services.get("triggers") else ["triggers"]), *([] if services.get("subagents") else ["subagents"])]}
        if projection_notes:
            manifest["projection_notes"] = projection_notes
        _private_json(staging / "pilot.json", manifest)
        _private_json(temporary["configRoot"] / ".typescript-pilot.json", {"schema_version": 1, "manifest": str(destination / "pilot.json"), "runtime": "typescript"})
        staging.rename(destination)
        return destination / "pilot.json"
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("config", "state", "workspace"):
        parser.add_argument("--source-" + name, type=Path, required=True)
    parser.add_argument("--destination", type=Path, required=True)
    parser.add_argument("--services", type=Path, required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--provenance", choices=("synthetic-fixture", "explicit-source"), required=True)
    parser.add_argument("--source-stopped", action="store_true", required=True)
    args = parser.parse_args()
    print(create_private_pilot(source={"configRoot": str(args.source_config), "stateRoot": str(args.source_state), "workspaceRoot": str(args.source_workspace)}, destination=args.destination, services_path=args.services, model=args.model, provenance=args.provenance, source_stopped=args.source_stopped))
