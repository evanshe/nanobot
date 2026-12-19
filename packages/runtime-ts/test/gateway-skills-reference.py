"""Exercise Python local skill management on an isolated synthetic workspace."""
import json
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.agent.skills import SkillsLoader
from nanobot.config.loader import load_config
from nanobot.webui.skills_api import (
    SkillManagementError,
    delete_webui_skill,
    set_webui_skill_enabled,
    webui_skill_detail_payload,
    webui_skills_payload,
)

args = json.load(sys.stdin)
workspace, config_path = Path(args["workspace"]), Path(args["config"])
disabled = set(load_config(config_path).agents.defaults.disabled_skills)
with patch("nanobot.webui.skills_api.SkillsLoader", side_effect=lambda path: SkillsLoader(path, builtin_skills_dir=Path(args["builtin"]))):
    try:
        action = None
        if args["action"] == "update":
            action = set_webui_skill_enabled(workspace, args["name"], enabled=args["enabled"], disabled_skills=disabled, config_path=config_path)
        elif args["action"] == "delete":
            action = delete_webui_skill(workspace, args["name"], disabled_skills=disabled, config_path=config_path)
        result = webui_skill_detail_payload(workspace, args["name"], disabled_skills=disabled) if args["action"] == "detail" else webui_skills_payload(workspace, disabled_skills=disabled)
        if action is not None:
            result["last_action"] = action
    except SkillManagementError as exc:
        result = {"status": exc.status}
print(json.dumps(result))
