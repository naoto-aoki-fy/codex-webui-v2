"""Verify an inclusive historical fork while its native source is still executing."""
import argparse
from http.server import ThreadingHTTPServer
from pathlib import Path
import subprocess
import tempfile
import threading

from phase7 import Model, Server


def start_turn(server, thread_id, text):
    return server.result("turn/start", threadId=thread_id, input=[
        {"type": "text", "text": text, "text_elements": []},
    ])["turn"]["id"]


def completed(server, thread_id, turn_id):
    frame = server.until(lambda frame: frame.get("method") == "turn/completed"
                         and frame["params"]["turn"]["id"] == turn_id)
    assert frame["params"]["threadId"] == thread_id
    assert frame["params"]["turn"]["status"] == "completed", frame


def history(server, thread_id):
    return server.result("thread/turns/list", threadId=thread_id, itemsView="full", sortDirection="desc")["data"]


def verify(cli):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory() as temporary, ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        home, workspace = Path(temporary, "home"), Path(temporary, "workspace")
        home.mkdir()
        workspace.mkdir()
        (home / "config.toml").write_text(f"""
model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "read-only"
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
""")
        threading.Thread(target=model.serve_forever, daemon=True).start()
        Model.respond.set()
        with Server(cli, workspace, home) as server:
            for mode in ("paginated", "legacy"):
                verify_history_mode(server, workspace, mode)
                print(f"Native 0.171.0 {mode} fork retained the selected history and the source turn completed.")


def verify_history_mode(server, workspace, mode):
    thread_id = server.result("thread/start", cwd=str(workspace), historyMode=mode)["thread"]["id"]
    first = start_turn(server, thread_id, "Selected saved turn")
    Model.requests.get(timeout=10)
    completed(server, thread_id, first)
    second = start_turn(server, thread_id, "Later completed turn")
    Model.requests.get(timeout=10)
    completed(server, thread_id, second)
    saved = history(server, thread_id)
    assert [turn["id"] for turn in saved] == [second, first]

    Model.respond.clear()
    try:
        ongoing = start_turn(server, thread_id, "Original turn must continue")
        assert "Original turn must continue" in str(Model.requests.get(timeout=10)["input"])
        fork = server.result("thread/fork", threadId=thread_id, lastTurnId=first, excludeTurns=True)["thread"]
        assert fork["id"] != thread_id and fork["forkedFromId"] == thread_id
        retained = history(server, fork["id"])
        assert [turn["id"] for turn in retained] == [first]
        assert retained[0]["items"] == saved[1]["items"]
        assert server.result("thread/read", threadId=thread_id)["thread"]["status"]["type"] == "active"
        assert Model.requests.empty()
    finally:
        Model.respond.set()
    completed(server, thread_id, ongoing)
    assert [turn["id"] for turn in history(server, thread_id)] == [ongoing, second, first]
    assert [turn["id"] for turn in history(server, fork["id"])] == [first]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("codex")
    verify(parser.parse_args().codex)
