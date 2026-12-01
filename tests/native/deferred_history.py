"""Verify deferred saved history and compare two production builds against Codex 0.171.0."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import threading

from phase7 import Model, Server

HERE = Path(__file__).resolve().parent
FINAL = "The saved response is readable."
DEFER = {"commandExecution": True, "mcpToolCall": True}


def mcp():
    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request:
            continue
        method = request["method"]
        if method == "initialize":
            result = {"protocolVersion": request["params"]["protocolVersion"],
                      "capabilities": {"tools": {}}, "serverInfo": {"name": "fixture", "version": "1"}}
        elif method == "tools/list":
            result = {"tools": [{"name": name, "inputSchema": {"type": "object"}}
                                for name in ("text", "structured", "failed")]}
        elif method == "tools/call":
            name = request["params"]["name"]
            value = {"text": "MCP SUCCESS " + "m" * 160_000,
                     "structured": "MCP STRUCTURED", "failed": "MCP FAILURE"}[name]
            result = {"content": [{"type": "text", "text": value}]}
            if name == "structured":
                result["structuredContent"] = {"count": 42}
            if name == "failed":
                result["isError"] = True
        else:
            result = {}
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)


class HistoryModel(Model):
    def events_for(self, body):
        instructions = [entry for entry in body["input"] if entry.get("role") == "user"]
        outputs = {entry.get("call_id") for entry in body["input"]
                   if entry["type"] in ("function_call_output", "custom_tool_call_output")}
        # Running turns can receive another user instruction between model calls.
        next_call = next((i for i in range(5) if f"fixture-{i}" not in outputs), None)
        if next_call is None:
            assert "Intermediate instruction" in str(instructions), instructions
            events = [self.message("fixture-final", FINAL, "final_answer")]
        elif next_call < 2:
            success = next_call == 0
            code = ("print('COMMAND SUCCESS ' + 'c' * 160000)" if success
                    else "print('COMMAND FAILURE'); raise SystemExit(7)")
            command = f"python3 -I -c {shlex.quote(code)}"
            tool = "exec_command" if any(t.get("name") == "exec_command" for t in body["tools"]) else "shell_command"
            events = [self.call(next_call, tool, {"cmd" if tool == "exec_command" else "command": command})]
            if success:
                events.insert(0, self.message("fixture-intermediate", "An intermediate reply.", "commentary"))
        else:
            name = ["text", "structured", "failed"][next_call - 2]
            tools = body["tools"]
            namespace = next((entry for entry in tools if entry["type"] == "namespace"
                              and any(tool["name"] == name for tool in entry["tools"])), None)
            if namespace:
                events = [self.call(next_call, name, {}, namespace["name"])]
            else:
                tool = next(entry["name"] for entry in tools if entry.get("name", "").endswith("__" + name))
                events = [self.call(next_call, tool, {})]
        return [("response.output_item.done", {"item": item}) for item in events]

    @staticmethod
    def message(id_, text, phase):
        return {"id": id_, "type": "message", "role": "assistant", "phase": phase,
                "content": [{"type": "output_text", "text": text, "annotations": []}]}

    @staticmethod
    def call(index, tool, arguments, namespace=None):
        id_ = f"fixture-{index}"
        item = {"id": id_, "type": "function_call", "name": tool, "call_id": id_,
                "arguments": json.dumps(arguments)}
        if namespace:
            item["namespace"] = namespace
        return item


def prompt(text):
    return [{"type": "text", "text": text, "text_elements": []}]


def verify(cli, baseline):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory() as temporary, ThreadingHTTPServer(("127.0.0.1", 0), HistoryModel) as model:
        root = Path(temporary)
        home, work = root / "home", root / "workspace"
        home.mkdir()
        work.mkdir()
        (home / "config.toml").write_text(f"""
model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "danger-full-access"
features.plugins = false
tool_output_token_limit = 100000
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
[mcp_servers.fixture]
command = {json.dumps(sys.executable)}
args = ["-B", {json.dumps(str(Path(__file__).resolve()))}, "--mcp"]
""")
        threading.Thread(target=model.serve_forever, daemon=True).start()
        with Server(cli, work, home) as server:
            thread_id = server.result("thread/start", cwd=str(work), historyMode="paginated")["thread"]["id"]
            turn_id = server.result("turn/start", threadId=thread_id, input=prompt("Initial instruction"))["turn"]["id"]
            Model.requests.get(timeout=20)
            server.result("turn/steer", threadId=thread_id, expectedTurnId=turn_id,
                          input=prompt("Intermediate instruction"))
            Model.respond.set()
            finished = server.until(lambda frame: frame.get("method") == "turn/completed")
            assert finished["params"]["turn"]["status"] == "completed", finished

        # A fresh server serves persisted history for both production builds.
        with Server(cli, work, home) as server:
            args = {"threadId": thread_id, "limit": 25, "sortDirection": "desc"}
            full = server.result("thread/turns/list", itemsView="full", **args)["data"][0]
            summary = server.result("thread/turns/list", itemsView="summary", **args)["data"][0]
            assert summary["itemsView"] == "summary" and full["itemsView"] == "full"
            saved = server.result("thread/items/list", threadId=thread_id, turnId=turn_id,
                                  deferOutput=DEFER, sortDirection="asc")["data"]
            assert [entry["item"]["id"] for entry in saved] == [item["id"] for item in full["items"]]
            deferred = [entry for entry in saved if entry.get("outputDeferred")]
            assert [entry["item"]["type"] for entry in deferred] == ["commandExecution", "mcpToolCall"], (
                [(e["item"]["type"], e["item"].get("status"), e.get("outputDeferred")) for e in saved])
            for token in ("c" * 1024, "m" * 1024):
                assert token not in json.dumps(summary) and token not in json.dumps(saved)
                assert token in json.dumps(full)
            for token in ("COMMAND FAILURE", "MCP STRUCTURED", "MCP FAILURE", "Intermediate instruction", FINAL):
                assert token in json.dumps(saved)
            assert any(e["item"]["type"] == "mcpToolCall" and e["item"]["status"] == "failed" for e in saved)
            for entry, token in zip(deferred, ("c" * 1024, "m" * 1024)):
                data = server.result("thread/items/read", threadId=thread_id, turnId=turn_id,
                                     itemIds=[entry["item"]["id"]])["data"]
                assert len(data) == 1 and token in json.dumps(data) and not data[0].get("outputDeferred")
            print("Native saved order, intermediate instruction, output deferral, and targeted reads verified.", flush=True)
            if baseline:
                subprocess.run(["node", str(HERE / "deferred-history-browser.mjs"), server.url, thread_id, baseline,
                                json.dumps([item["type"] for item in full["items"]])],
                               check=True, cwd=HERE.parents[1])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex")
    parser.add_argument("--baseline", help="Built dist directory from the baseline Git revision")
    parser.add_argument("--mcp", action="store_true", help=argparse.SUPPRESS)
    options = parser.parse_args()
    if options.mcp:
        mcp()
    elif options.codex:
        verify(options.codex, options.baseline)
    else:
        parser.error("--codex is required")
