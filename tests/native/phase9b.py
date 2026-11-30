"""Credential-free Phase 9B acceptance against App Server 0.171.0 on loopback."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import shlex
import subprocess
import tempfile
import threading
import time

from deferred_history import HistoryModel, prompt
from phase9 import ObservedServer


class TerminalModel(HistoryModel):
    def events_for(self, body):
        outputs = {entry.get("call_id") for entry in body["input"] if entry["type"] == "function_call_output"}
        index = next((i for i in range(2) if f"fixture-{i}" not in outputs), None)
        if index is None:
            item = self.message("fixture-final", "Background fixture ready.", "final_answer")
        else:
            marker = shlex.quote(str(self.server.workspace / f"release-{index}"))
            command = f"for tick in $(seq 1 240); do [ ! -f {marker} ] || exit 0; sleep 0.25; done"
            assert any(tool.get("name") == "exec_command" for tool in body["tools"])
            item = self.call(index, "exec_command", {"cmd": command, "yield_time_ms": 1000})
        return [("response.output_item.done", {"item": item})]


def verify_terminals(server, thread_id, workspace):
    list_method = "thread/backgroundTerminals/list"
    stop_method = "thread/backgroundTerminals/terminate"
    assert server.result(list_method, threadId=thread_id) == {"data": [], "nextCursor": None}
    turn = server.result("turn/start", threadId=thread_id, input=prompt("Start two background fixtures."))["turn"]
    server.event("turn/completed", lambda p: p["turn"]["id"] == turn["id"])
    first = server.result(list_method, threadId=thread_id, limit=1, cursor=None)
    assert len(first["data"]) == 1 and first["nextCursor"], first
    second = server.result(list_method, threadId=thread_id, limit=1, cursor=first["nextCursor"])
    assert len(second["data"]) == 1 and second["nextCursor"] is None, second
    rows = first["data"] + second["data"]
    assert len({entry["processId"] for entry in rows}) == 2
    assert all(entry["cwd"] == str(workspace) for entry in rows)
    explicit = next(entry for entry in rows if "release-0" in entry["command"])
    natural = next(entry for entry in rows if "release-1" in entry["command"])
    assert server.result(stop_method, threadId=thread_id, processId=explicit["processId"]) == {"terminated": True}
    assert server.result(list_method, threadId=thread_id)["data"] == [natural]
    (workspace / "release-1").touch()
    deadline = time.monotonic() + 6
    while server.result(list_method, threadId=thread_id)["data"]:
        assert time.monotonic() < deadline, "Natural exit was not observed."
        time.sleep(0.1)
    # A completed session can still be registered after disappearing from the list.
    assert isinstance(server.result(stop_method, threadId=thread_id, processId=natural["processId"])["terminated"], bool)
    assert server.result(stop_method, threadId=thread_id, processId="-1") == {"terminated": False}
    assert server.result(list_method, threadId=thread_id) == {"data": [], "nextCursor": None}
    print("Native background-terminal pagination, termination, natural exit and post-operation lists verified.", flush=True)


def verify_mcp(server, thread_id, config):
    method = "mcpServerStatus/list"
    first = server.result(method, threadId=thread_id, detail="toolsAndAuthOnly", limit=1, cursor=None)
    assert len(first["data"]) == 1 and first["nextCursor"], first
    second = server.result(method, threadId=thread_id, detail="toolsAndAuthOnly", limit=1, cursor=first["nextCursor"])
    assert len(second["data"]) == 1 and second["nextCursor"] is None, second
    entries = first["data"] + second["data"]
    assert {entry["name"] for entry in entries} == {"alpha", "beta"}
    for entry in entries:
        assert "runtimeStatus" in entry and "authStatus" in entry
        assert not entry["resources"] and not entry["resourceTemplates"]
    alpha = next(entry for entry in entries if entry["name"] == "alpha")
    result = server.result(method, threadId=thread_id, serverName="alpha",
                           environmentId=alpha.get("environmentId"), detail="full")
    detail, = result["data"]
    assert detail["name"] == "alpha" and detail.get("environmentId") == alpha.get("environmentId")
    assert detail["tools"]["sample"]["description"] == "Sample tool"
    assert detail["resources"][0]["description"] == "Sample resource"
    assert detail["resourceTemplates"][0]["description"] == "Sample template"
    assert detail["toolsError"] is None
    second_thread = server.result("thread/start", historyMode="paginated")["thread"]["id"]
    config.write_text(config.read_text().replace("[mcp_servers.beta]", "[mcp_servers.gamma]"))
    server.serial += 1
    server.send({"id": server.serial, "method": "config/mcpServer/reload"})
    assert server.until(lambda frame: frame.get("id") == server.serial)["result"] == {}
    for loaded in (thread_id, second_thread):
        result = server.result(method, threadId=loaded, detail="toolsAndAuthOnly")
        assert {entry["name"] for entry in result["data"]} == {"alpha", "gamma"}, result
    print("Native MCP pagination, scoped inventory, reload and post-reload lists on two threads verified.", flush=True)


def mcp():
    import sys

    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request:
            continue
        method = request["method"]
        if method == "initialize":
            result = {"protocolVersion": request["params"]["protocolVersion"],
                      "capabilities": {"tools": {}, "resources": {}},
                      "serverInfo": {"name": "fixture", "version": "1"}}
        elif method == "tools/list":
            result = {"tools": [{"name": "sample", "description": "Sample tool", "inputSchema": {"type": "object"}}]}
        elif method == "resources/list":
            result = {"resources": [{"name": "sample", "description": "Sample resource", "uri": "file:///sample"}]}
        elif method == "resources/templates/list":
            result = {"resourceTemplates": [{"name": "sample", "description": "Sample template",
                                             "uriTemplate": "file:///{name}"}]}
        else:
            result = {}
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)


def local_plugin(home, workspace):
    (workspace / ".git").mkdir()
    market = workspace / ".agents/plugins/marketplace.json"
    market.parent.mkdir(parents=True)
    market.write_text(json.dumps({"name": "fixture-market", "plugins": [{
        "name": "demo", "source": {"source": "local", "path": "./plugins/demo"},
    }]}))
    source = workspace / "plugins/demo"
    manifest = {"name": "demo", "description": "Local plugin fixture"}
    for root in (source, home / "plugins/cache/fixture-market/demo/local"):
        plugin = root / ".codex-plugin"
        plugin.mkdir(parents=True)
        (plugin / "plugin.json").write_text(json.dumps(manifest))
    skill = workspace / ".agents/skills/fixture/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\nname: fixture\ndescription: Local skill fixture\n---\n")
    return market, skill


def verify_catalogs(server, thread_id, workspace, market, skill):
    scope, = server.result("skills/list", cwds=[str(workspace)])["data"]
    row = next(row for row in scope["skills"] if row["name"] == "fixture")
    assert scope["cwd"] == str(workspace) and row["path"] == str(skill)
    assert row["description"] == "Local skill fixture" and row["scope"] == "repo" and row["enabled"] is True
    markets = server.result("plugin/installed", cwds=[str(workspace)])["marketplaces"]
    local = next((entry for entry in markets if entry["path"] == str(market)), None)
    assert local and any(plugin["name"] == "demo" and plugin["installed"] and plugin["enabled"]
                         for plugin in local["plugins"]), markets
    details = server.result("plugin/read", marketplacePath=local["path"], pluginName="demo")["plugin"]
    assert details["marketplacePath"] == str(market) and details["summary"]["name"] == "demo"
    assert details["description"] == "Local plugin fixture", details
    apps = server.result("app/list", threadId=thread_id, limit=1, cursor=None)
    assert apps == {"data": [], "nextCursor": None}, apps
    print("Native cwd-scoped Skills and installed Plugins, exact local Plugin detail and signed-out Apps verified.", flush=True)


def verify_provider(server, config):
    original = config.read_text()
    for provider, expected in (
        ("openai", {"imageGeneration": True, "webSearch": True}),
        ("amazon-bedrock", {"imageGeneration": False, "webSearch": True}),
    ):
        config.write_text(original.replace('model_provider = "fixture"', f'model_provider = "{provider}"', 1))
        result = server.result("modelProvider/capabilities/read")
        assert result == expected, (provider, result)
    print("Native connection-level Provider flags verified for two effective defaults without inference.", flush=True)


def verify(cli):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), TerminalModel) as model:
        home = Path(directory, "home")
        home.mkdir(mode=0o700)
        # Keep Codex's optional curated marketplace sync from contacting its public Git remote.
        (home / ".gitconfig").write_text('[protocol "https"]\nallow = never\n[protocol "http"]\nallow = never\n')
        workspace = Path(directory, "workspace")
        workspace.mkdir()
        market, skill = local_plugin(home, workspace)
        model.workspace = workspace
        threading.Thread(target=model.serve_forever, daemon=True).start()
        config = home / "config.toml"
        config.write_text(f'''
model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "danger-full-access"
check_for_update_on_startup = false
[features]
plugins = true
remote_plugin = false
apps = true
[plugins."demo@fixture-market"]
enabled = true
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
[projects.{json.dumps(str(workspace))}]
trust_level = "trusted"
[mcp_servers.alpha]
command = "python3"
args = ["-B", {json.dumps(str(Path(__file__).resolve()))}, "--mcp"]
[mcp_servers.beta]
command = "python3"
args = ["-B", {json.dumps(str(Path(__file__).resolve()))}, "--mcp"]
''')
        TerminalModel.respond.set()
        with ObservedServer(cli, workspace, home) as server:
            thread_id = server.result("thread/start", cwd=str(workspace), historyMode="paginated")["thread"]["id"]
            verify_terminals(server, thread_id, workspace)
            verify_mcp(server, thread_id, config)
            verify_catalogs(server, thread_id, workspace, market, skill)
            verify_provider(server, config)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("codex", nargs="?")
    parser.add_argument("--mcp", action="store_true")
    args = parser.parse_args()
    if args.mcp:
        mcp()
    elif args.codex:
        verify(args.codex)
    else:
        parser.error("provide the Codex executable")
