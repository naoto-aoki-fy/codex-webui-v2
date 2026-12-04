"""Verify the production WebUI's local history readers against a native App Server."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import tempfile
import threading

from phase7 import Model, Server
from phase8a import send_turn


def check(cli):
    assert subprocess.check_output([cli, "--version"], encoding="utf-8").strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory() as temporary, ThreadingHTTPServer(("127.0.0.1", 0), Model) as provider:
        root = Path(temporary).resolve()
        home, storage, workspace = [root / name for name in ("Codex home", "SQLite 日本語", "Workspace 日本語")]
        for directory in (home, storage, workspace):
            directory.mkdir(mode=0o700)
        # The App Server and the standalone reader get the same SQLite home
        # through their environment. Browser settings are empty.
        (home / "config.toml").write_text(f"""
model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "danger-full-access"
check_for_update_on_startup = false
features.plugins = false
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{provider.server_port}/v1"
wire_api = "responses"
[projects.{json.dumps(str(workspace), ensure_ascii=False)}]
trust_level = "trusted"
""", encoding="utf-8")
        threading.Thread(target=provider.serve_forever, daemon=True).start()
        Model.respond.set()
        with Server(cli, workspace, home, sqlite_home=storage) as server:
            thread = server.result("thread/start", cwd=str(workspace), historyMode="paginated")["thread"]["id"]
            past = send_turn(server, thread, "gpt-5.4", "low", "Saved history from the local provider")
            assert (storage / "state_5.sqlite").is_file()
            assert any((home / "sessions").rglob(f"*{thread}.jsonl")), thread
            Model.respond.clear()
            try:
                live = server.result("turn/start", threadId=thread, model="gpt-5.2", effort="high",
                                     input=[{"type": "text", "text": "Keep this turn open"}])["turn"]["id"]
                request = Model.requests.get(timeout=8)
                assert request["model"] == "gpt-5.2" and request["reasoning"]["effort"] == "high"
                driver = Path(__file__).with_suffix(".mjs")
                subprocess.run(["node", str(driver), server.url, thread, past, live], check=True, timeout=25)
            finally:
                Model.respond.set()
            complete = server.until(lambda frame: frame.get("method") == "turn/completed"
                                    and frame["params"]["turn"]["id"] == live)
            assert complete["params"]["turn"]["status"] == "completed"
    print("Production Chrome recovered a native SQLite sidebar and completed and live rollout metadata.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex", required=True)
    check(parser.parse_args().codex)
