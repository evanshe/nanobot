"""Export immutable built-in feature/setup descriptors, without profile or dependency state."""
import argparse
import json
from pathlib import Path

from nanobot.channels.registry import discover_plugins
from nanobot.optional_features import (
    _feature_dependencies,
    _feature_requires_restart,
    optional_dependency_groups,
)

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
extras = optional_dependency_groups()
plugins = discover_plugins()
features = []
for name in sorted(set(plugins) | set(extras)):
    plugin = plugins.get(name)
    dependencies = _feature_dependencies(name, plugin, extras)
    row = {
        "name": name,
        "display_name": plugin.display_name if plugin else name.replace("_", " ").title(),
        "type": "channel" if plugin else "feature",
        "requires_dependencies": bool(dependencies),
        "install_supported": bool(dependencies) or plugin is not None,
        "requires_restart": _feature_requires_restart(name, is_channel=plugin is not None),
    }
    if plugin:
        row["capabilities"] = sorted(plugin.capabilities)
        row["settings_visible"] = plugin.settings_visible
        if plugin.webui is not None:
            row["webui"] = plugin.webui
        if plugin.setup:
            row["setup"] = plugin.setup.to_public_dict(name)
    features.append({
        "row": row,
        "dependencies": dependencies,
        "default_enabled": bool(plugin and plugin.default_enabled),
        "multi_instance": bool(plugin and plugin.management.multi_instance),
        "instance_defaults": plugin.management.default_config() if plugin and plugin.management.multi_instance and plugin.management.default_config else {},
        "snapshots": list(plugin.setup.snapshot_fields) if plugin and plugin.setup else [],
        "secrets": sorted(plugin.setup.secrets) if plugin and plugin.setup else [],
        "required": [requirement.alternatives for requirement in plugin.setup.required] if plugin and plugin.setup else [],
    })
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway/feature-catalog.json"
encoded = json.dumps(features, ensure_ascii=False, indent=2) + "\n"
if args.check:
    if path.read_text() != encoded:
        raise SystemExit("feature metadata catalog is stale")
else:
    path.write_text(encoded)
