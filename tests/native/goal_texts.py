"""Verify reusable Goal text files through the pinned App Server's command/exec."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

from phase7 import Server
from phase7b import Commands

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from test_goal_texts import HELPER, verify_file_operations


def verify(cli, fixture_parent, os_permissions):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory(dir=fixture_parent) as temporary:
        root = Path(temporary)
        workspace = root / "workspace"
        home = workspace / "home"
        home.mkdir(mode=0o700, parents=True)
        sandbox_mode = "danger-full-access" if os_permissions else "workspace-write"
        (home / "config.toml").write_text(f"""
approval_policy = "never"
sandbox_mode = "{sandbox_mode}"
sandbox_workspace_write.exclude_slash_tmp = true
sandbox_workspace_write.exclude_tmpdir_env_var = true
features.plugins = false
[projects.{json.dumps(str(workspace))}]
trust_level = "trusted"
""")
        with Server(cli, workspace, home) as server:
            commands = Commands(server, workspace)
            source = HELPER.read_text()

            def call(action, directory="", text=None, **params):
                args = json.dumps(dict(action=action, directory=str(directory), **params))
                request = commands.start(source, args, cap=2 * 1024 * 1024 + 1, input_stream=text is not None)
                if text is not None:
                    commands.ready(request)
                    commands.write(request[1], text.encode("utf-8"))
                    commands.write(request[1], close=True)
                response, out, err, caps = commands.finish(request)
                assert response["exitCode"] == 0 and not err and not caps, (response, err, caps)
                return json.loads(out)

            verify_file_operations(call, home, workspace / "custom")
            denied = root / "outside-workspace"
            denied.mkdir()
            if os_permissions:
                denied.chmod(0o500)
            try:
                assert call("list", directory=denied) == {"names": []}
                assert call("create", directory=denied, name="goal.md", text="Denied") == {"error": "permission"}
                assert not list(denied.iterdir())
            finally:
                if os_permissions:
                    denied.chmod(0o700)
    print(f"Native App Server Goal text file operations passed ({sandbox_mode}).")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("codex", help="Absolute path to Codex CLI 0.171.0")
    parser.add_argument("--fixture-parent", type=Path, default=Path.cwd(),
                        help="Writable directory for the isolated App Server fixture")
    parser.add_argument("--os-permissions", action="store_true",
                        help="Test native RPC and Linux filesystem permissions using a full-access fixture")
    args = parser.parse_args()
    verify(args.codex, args.fixture_parent, args.os_permissions)
