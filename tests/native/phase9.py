"""Credential-free Phase 9 acceptance for a pinned App Server on loopback."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import tempfile
import threading

from phase7 import Model, Server


class ReviewModel(Model):
    def do_POST(self):
        try:
            super().do_POST()
        except (BrokenPipeError, ConnectionResetError):
            # The review client closes the response stream when interrupted.
            pass


class ObservedServer(Server):
    def __init__(self, *args, **kwargs):
        self.observed = []
        super().__init__(*args, **kwargs)

    def until(self, matches):
        for index, frame in enumerate(self.observed):
            if matches(frame):
                return self.observed.pop(index)
        while True:
            frame = self.frames.get(timeout=20)
            if matches(frame):
                return frame
            self.observed.append(frame)

    def event(self, method, accept=lambda params: True):
        return self.until(lambda frame: frame.get("method") == method and accept(frame["params"]))["params"]


def verify(cli):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), ReviewModel) as model:
        threading.Thread(target=model.serve_forever, daemon=True).start()
        home = Path(directory, "home")
        home.mkdir(mode=0o700)
        workspace = Path(directory, "workspace")
        workspace.mkdir()
        (home / "config.toml").write_text(f'''
model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "read-only"
check_for_update_on_startup = false
[features]
goals = true
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
[projects.{json.dumps(str(workspace))}]
trust_level = "trusted"
''')
        Model.respond.set()
        with ObservedServer(cli, workspace, home) as server:
            account = server.result("account/read", refreshToken=False)
            assert account["account"] is None and isinstance(account["requiresOpenaiAuth"], bool), account
            rate_error = server.call("account/rateLimits/read", {"excludeResetCreditDetails": True})["error"]
            assert rate_error["code"] == -32600 and "authentication required" in rate_error["message"], rate_error
            memory = server.result("memory/status")
            assert isinstance(memory["v2Ready"], bool) and memory["v2ConsolidatedThreads"] == 0, memory
            remote = server.result("remoteControl/status/read")
            assert remote["status"] == "disabled" and remote["environmentId"] is None, remote
            providers = server.result("modelProvider/list")
            assert any(entry["id"] == "fixture" and entry["settings"]["type"] == "customGateway"
                       for entry in providers["data"]), providers
            print("Native account, rate-limit rejection, memory, Remote Control and provider list verified.", flush=True)

            start = server.result("thread/start", cwd=str(workspace), historyMode="paginated")
            thread_id = start["thread"]["id"]
            assert start["sandbox"]["type"] == "readOnly" and start["approvalPolicy"] == "never", start
            assert "activePermissionProfile" in start
            turn = server.result("turn/start", threadId=thread_id,
                                 input=[{"type": "text", "text": "Say hello.", "text_elements": []}])["turn"]
            server.event("turn/completed", lambda p: p["turn"]["id"] == turn["id"])
            usage = server.event("thread/tokenUsage/updated", lambda p: p["threadId"] == thread_id)["tokenUsage"]
            assert usage["last"]["totalTokens"] == 2 and "cacheWriteInputTokens" in usage["total"], usage
            resumed = server.result("thread/resume", threadId=thread_id, excludeTurns=True)
            assert resumed["sandbox"] == start["sandbox"] and resumed["approvalPolicy"] == start["approvalPolicy"], resumed
            assert resumed["activePermissionProfile"] == start["activePermissionProfile"], resumed
            assert server.result("thread/compact/start", threadId=thread_id) == {}
            compact = server.event("item/completed", lambda p: p["threadId"] == thread_id and
                                   p["item"]["type"] == "contextCompaction")
            server.event("turn/completed", lambda p: p["turn"]["id"] == compact["turnId"])
            assert not any(frame.get("method") == "thread/compacted" for frame in server.observed)
            print("Native token usage and canonical Compact completion verified.", flush=True)

            Model.respond.clear()
            review = server.result("review/start", threadId=thread_id, delivery="inline",
                                   target={"type": "custom", "instructions": "Review fixture naming."})
            assert review["reviewThreadId"] == thread_id, review
            review_id = review["turn"]["id"]
            entered = server.event("item/started", lambda p: p["threadId"] == thread_id and
                                   p["item"]["type"] == "enteredReviewMode")
            assert entered["turnId"] == review_id, (entered, review)
            live = server.event("turn/started", lambda p: p["threadId"] == thread_id
                                and p["turn"]["id"] not in (turn["id"], compact["turnId"]))
            live_id = live["turn"]["id"]
            assert live_id != review_id and live["turn"]["rootTurnId"] == review_id, live
            with ObservedServer(cli, workspace, home, url=server.url) as observer:
                snapshot = observer.result("thread/resume", threadId=thread_id, excludeTurns=True,
                                           initialTurnsPage={"limit": 5, "itemsView": "summary"})["initialTurnsPage"]
                assert snapshot["data"][0]["id"] == live_id, snapshot
                assert snapshot["data"][0]["rootTurnId"] == review_id, snapshot
                assert snapshot["data"][0]["status"] == "inProgress", snapshot
            server.result("turn/interrupt", threadId=thread_id, turnId=live_id)
            interrupted = server.event("turn/completed", lambda p: p["turn"]["id"] == review_id)
            assert interrupted["turn"]["status"] == "interrupted", interrupted
            exit_item = server.event("item/completed", lambda p: p["turnId"] == review_id and
                                     p["item"]["type"] == "exitedReviewMode")
            assert exit_item["threadId"] == thread_id, exit_item
            Model.respond.set()
            print("Native inline review turn identity and interruption verified.", flush=True)

            completed_review = server.result("review/start", threadId=thread_id, delivery="inline",
                                             target={"type": "custom", "instructions": "Review the sample."})
            completed_id = completed_review["turn"]["id"]
            completed = server.event("turn/completed", lambda p: p["turn"]["id"] == completed_id)
            assert completed["turn"]["status"] == "completed", completed
            output = server.event("item/completed", lambda p: p["turnId"] == completed_id and
                                  p["item"]["type"] == "agentMessage")
            assert "Fixture response" in output["item"]["text"], output
            print("Native review completion and assistant output verified.", flush=True)

            def get_goal():
                return server.result("thread/goal/get", threadId=thread_id)["goal"]

            def set_goal(**fields):
                return server.result("thread/goal/set", threadId=thread_id, origin="user", **fields)["goal"]

            assert get_goal() is None
            goal = set_goal(objective="Finish this acceptance check.", status="paused")
            assert goal["tokenBudget"] is None and goal["status"] == "paused", goal
            goal = set_goal(tokenBudget=2000)
            assert goal["tokenBudget"] == 2000, goal
            goal = set_goal(objective="Finish the pinned acceptance check.")
            assert goal["tokenBudget"] == 2000, goal
            goal = set_goal(tokenBudget=None)
            assert goal["tokenBudget"] is None, goal
            assert set_goal(status="active")["status"] == "active"
            assert set_goal(status="paused")["status"] == "paused"
            server.event("thread/goal/updated", lambda p: p["threadId"] == thread_id and p["goal"]["status"] == "active")
            assert server.result("thread/goal/clear", threadId=thread_id, origin="user") == {"cleared": True}
            server.event("thread/goal/cleared", lambda p: p["threadId"] == thread_id)
            assert get_goal() is None
            print("Native Goal set, budget preservation and removal, resume, pause and clear verified.", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("codex", help="Absolute path to Codex CLI 0.171.0")
    verify(parser.parse_args().codex)
