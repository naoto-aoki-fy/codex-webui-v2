"""Verify acknowledged and restored Plan badges against a held native turn."""
import argparse
from http.server import ThreadingHTTPServer
from pathlib import Path
import queue
import subprocess
import tempfile
import threading

from phase7 import Model, Server


def verify(cli):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory() as scratch, ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        home, work = Path(scratch, "home"), Path(scratch, "work")
        home.mkdir()
        work.mkdir()
        (home / "config.toml").write_text(f"""
model = "gpt-5.5"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "danger-full-access"
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
""")
        threading.Thread(target=model.serve_forever, daemon=True).start()
        Model.respond.set()
        with Server(cli, work, home) as server:
            thread = server.result("thread/start", cwd=str(work), historyMode="paginated")["thread"]["id"]
            seed = server.result("turn/start", threadId=thread, input=[
                {"type": "text", "text": "Seed native history", "text_elements": []},
            ])["turn"]["id"]
            Model.requests.get(timeout=5)
            server.until(lambda frame: frame.get("method") == "turn/completed"
                         and frame["params"]["turn"]["id"] == seed)
            Model.respond.clear()
            browser = Path(__file__).with_name("plan-posts-browser.mjs")
            with subprocess.Popen(["node", str(browser), server.url, thread],
                                  text=True, stdout=subprocess.PIPE) as chrome:
                lines = queue.Queue()

                def read_logs():
                    for line in chrome.stdout:
                        lines.put(line.strip())
                    lines.put(None)

                threading.Thread(target=read_logs, daemon=True).start()
                try:
                    request = Model.requests.get(timeout=15)
                    assert "Plan post held across reload" in str(request["input"])
                    assert lines.get(timeout=14) == "Plan badge restored before response release"
                    assert not Model.respond.is_set()
                    Model.respond.set()
                    assert chrome.wait(timeout=25) == 0
                    default = Model.requests.get(timeout=1)
                    assert "Default post after Plan" in str(default["input"])
                finally:
                    Model.respond.set()
                    if chrome.poll() is None:
                        chrome.terminate()
        print("Native Chrome verified Plan after acknowledgment, while held across reload, and after a Default turn and reload.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("codex", help="Absolute path to the installed Codex CLI 0.171.0")
    verify(parser.parse_args().codex)
