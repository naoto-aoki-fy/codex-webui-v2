"""Verify skill configuration and explicit skill input on isolated App Server 0.171.0."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import tempfile
import threading

from phase7 import Model, Server


def create_skill(workspace, directory, marker):
    skill = workspace / ".agents" / "skills" / directory / "SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text(f"---\nname: shared\ndescription: Fixture skill in {directory}\n---\n\n{marker}\n")
    return skill


def verify(cli, browser):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        home = Path(directory, "home")
        home.mkdir()
        workspace = Path(directory, "workspace")
        workspace.mkdir()
        (workspace / ".git").mkdir()
        first = create_skill(workspace, "one", "FIRST_EXPLICIT_SKILL_BODY")
        second = create_skill(workspace, "two space", "SECOND_EXPLICIT_SKILL_BODY")
        (home / "config.toml").write_text(f'''
model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "read-only"
check_for_update_on_startup = false
[features]
plugins = false
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
[projects.{json.dumps(str(workspace))}]
trust_level = "trusted"
''')
        Model.respond.set()
        threading.Thread(target=model.serve_forever, daemon=True).start()
        with Server(cli, workspace, home) as server:
            def listed(cwds, force_reload=False):
                group, = server.result("skills/list", cwds=cwds, forceReload=force_reload)["data"]
                assert group["cwd"] == str(workspace) and not group["errors"], group
                return {row["path"]: row["enabled"] for row in group["skills"] if row["name"] == "shared"}

            expected = {str(first): True, str(second): True}
            assert listed([]) == expected
            for enabled in (False, True):
                result = server.result("skills/config/write", path=str(first), enabled=enabled)
                assert result == {"effectiveEnabled": enabled}, result
                expected[str(first)] = enabled
                assert listed([str(workspace)], True) == expected
            if browser:
                subprocess.run(["node", str(Path(__file__).with_name("skills-browser.mjs")), server.url,
                                str(workspace), str(first), str(second)], check=True, timeout=45)
            else:
                thread = server.result("thread/start", cwd=str(workspace), historyMode="paginated")["thread"]["id"]
                turn = server.result("turn/start", threadId=thread,
                                     input=[{"type": "skill", "name": "shared", "path": str(second)}])["turn"]
                completed = server.until(lambda frame: frame.get("method") == "turn/completed"
                                         and frame["params"]["turn"]["id"] == turn["id"])
                assert completed["params"]["turn"]["status"] == "completed", completed
            inputs = Model.requests.get(timeout=20)["input"]
            user_text = "\n".join(part.get("text", "") for item in inputs if item.get("role") == "user"
                                  for part in item.get("content", []))
            assert "SECOND_EXPLICIT_SKILL_BODY" in user_text, user_text
            assert "FIRST_EXPLICIT_SKILL_BODY" not in user_text, user_text
            assert listed([], True) == expected
            assert server.result("skills/config/write", path=str(first), enabled=False) == {"effectiveEnabled": False}
            expected[str(first)] = False
        with Server(cli, workspace, home) as restarted:
            group, = restarted.result("skills/list", cwds=[])["data"]
            assert {row["path"]: row["enabled"] for row in group["skills"] if row["name"] == "shared"} == expected
    print("Native cwd scopes, path-specific disable/enable, persistence and explicit skill input verified.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", help="Path to Codex CLI 0.171.0")
    parser.add_argument("--browser", action="store_true", help="Also exercise configuration and skill input from production Chrome")
    args = parser.parse_args()
    verify(args.cli, args.browser)
