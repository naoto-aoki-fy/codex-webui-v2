"""Verify native subagent navigation with App Server 0.171.0 and a local model."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import tempfile
import threading

from phase7 import Model, Server


def tool(name, call, *, namespace="multi_agent_v1", **arguments):
    return [("response.output_item.done", {"item": {
        "id": f"{call}-item", "type": "function_call", **({"namespace": namespace} if namespace else {}),
        "name": name, "call_id": call, "arguments": json.dumps(arguments),
    }})]


class DelegatingModel(Model):
    def events_for(self, body):
        inputs = body["input"]
        prompts = {part["text"] for record in inputs for part in record.get("content", [])
                   if isinstance(part.get("text"), str)}
        answer = super().events_for(body)
        message = answer[0][1]["item"]
        message["phase"] = "final_answer"
        for letter in ("A", "B"):
            if any(f"Child {letter} task" in prompt for prompt in prompts):
                message["content"][0]["text"] = f"Child {letter} finished its task."
                return answer

        outputs = {record["call_id"]: record["output"] for record in inputs
                   if record.get("type") == "function_call_output"}
        if "Delegate by path" in prompts:
            if "spawn-path" not in outputs:
                return tool("spawn_agent", "spawn-path", namespace="collaboration",
                            task_name="worker", message="Child A task", fork_turns="none")
            return answer
        if body["model"] == "gpt-5.5":
            message["content"][0]["text"] = "Child A finished its task."
            return answer
        for letter in ("A", "B"):
            call = f"spawn-{letter}"
            if call not in outputs:
                return tool("spawn_agent", call, message=f"Child {letter} task", fork_context=False)
        if "wait" not in outputs:
            children = [json.loads(outputs[f"spawn-{letter}"])["agent_id"] for letter in ("A", "B")]
            return tool("wait_agent", "wait", targets=children, timeout_ms=10000)
        return answer


def verify_activity(cli, workspace, home, browser):
    catalog = json.loads(subprocess.check_output([cli, "debug", "models", "--bundled"], text=True))
    preset = next(model for model in catalog["models"] if model["slug"] == "gpt-5.5")
    preset["multi_agent_version"] = "v2"
    catalog_file = home / "fixture-models.json"
    catalog_file.write_text(json.dumps({"models": [preset]}))
    overrides = ("-c", "features.multi_agent_v2=true", "-c", 'model="gpt-5.5"',
                 "-c", f"model_catalog_json={json.dumps(str(catalog_file))}")
    with Server(cli, workspace, home, config_overrides=overrides) as server:
        parent = server.result("thread/start", cwd=str(workspace), historyMode="paginated")["thread"]["id"]
        turn = server.result("turn/start", threadId=parent,
                             input=[{"type": "text", "text": "Delegate by path"}])["turn"]["id"]
        child = None
        finished = set()
        while child is None or not {parent, child} <= finished:
            frame = server.until(lambda frame: frame.get("method") in ("item/completed", "turn/completed"))
            params = frame["params"]
            if frame["method"] == "turn/completed":
                assert params["turn"]["status"] == "completed", params["turn"]
                finished.add(params["threadId"])
            else:
                item = params["item"]
                if params["threadId"] == parent and item["type"] == "subAgentActivity" and item["kind"] == "started":
                    child = item["agentThreadId"]
                    assert item["agentPath"] == "/root/worker", item
        listed, = server.result("thread/list", ancestorThreadId=parent, archived=False, modelProviders=[],
                                sourceKinds=["subAgentThreadSpawn"])["data"]
        assert listed["id"] == child and listed["parentThreadId"] == parent, listed
        assert listed["source"]["subAgent"]["thread_spawn"]["agent_path"] == "/root/worker", listed
        assert listed["canAcceptDirectInput"] is False, listed
        events = server.result("thread/items/list", threadId=parent, turnId=turn)["data"]
        assert any(entry["item"].get("agentThreadId") == child for entry in events), events
        if browser:
            subprocess.run(["node", str(Path(__file__).with_name("subagents-browser.mjs")),
                            server.url, parent, json.dumps({child: "Child A task"}), "{}", "/root/worker"],
                           check=True, timeout=45)
        else:
            history = server.result("thread/turns/list", threadId=child, sortDirection="desc",
                                    limit=1, itemsView="full")["data"]
            assert any(item.get("text") == "Child A finished its task." for turn in history for item in turn["items"]), history
    print("Native task-path activity, view-only capability and history agree on the generated child ID.")


def verify(cli, browser):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), DelegatingModel) as model:
        home = Path(directory, "home")
        workspace = Path(directory, "workspace")
        home.mkdir()
        workspace.mkdir()
        (home / "config.toml").write_text(f"""
model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "read-only"
check_for_update_on_startup = false
[features]
collab = true
plugins = false
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
""")
        Model.respond.set()
        threading.Thread(target=model.serve_forever, daemon=True).start()
        with Server(cli, workspace, home) as server:
            parent = server.result("thread/start", cwd=str(workspace), historyMode="paginated")["thread"]["id"]
            turn = server.result("turn/start", threadId=parent,
                                 input=[{"type": "text", "text": "Delegate two fixture tasks"}])["turn"]["id"]
            launches = {}
            wait_targets = set()
            finished = set()
            while True:
                frame = server.until(lambda frame: frame.get("method") in ("item/started", "item/completed", "turn/completed"))
                params = frame["params"]
                if frame["method"] == "turn/completed" and params["threadId"] != parent:
                    finished.add(params["threadId"])
                if params["threadId"] != parent:
                    continue
                if frame["method"] == "turn/completed" and params["turn"]["id"] == turn:
                    assert params["turn"]["status"] == "completed", params["turn"]
                    break
                item = params.get("item", {})
                if item.get("type") == "collabAgentToolCall":
                    if item["tool"] == "spawnAgent" and item["status"] == "completed":
                        child, = item["receiverThreadIds"]
                        launches[child] = item["prompt"]
                    if item["tool"] == "wait":
                        wait_targets.update(item["receiverThreadIds"])
            assert len(launches) == 2 and wait_targets == launches.keys(), (launches, wait_targets)
            for child in launches.keys() - finished:
                completed = server.until(lambda frame: frame.get("method") == "turn/completed"
                                         and frame["params"]["threadId"] == child)
                assert completed["params"]["turn"]["status"] == "completed", completed
            children = {}
            seen = set()
            cursor = None
            while True:
                assert cursor not in seen, cursor
                seen.add(cursor)
                page = server.result("thread/list", ancestorThreadId=parent, archived=False, modelProviders=[],
                                     sourceKinds=["subAgentThreadSpawn"], limit=1, cursor=cursor)
                children.update((child["id"], child) for child in page["data"])
                cursor = page["nextCursor"]
                if cursor is None:
                    break
            assert children.keys() == launches.keys(), children.keys()
            events = server.result("thread/items/list", threadId=parent, turnId=turn)["data"]
            by_item = {entry["item"]["id"]: entry["item"]["receiverThreadIds"] for entry in events
                       if entry["item"]["type"] == "collabAgentToolCall"}
            assert {id_ for ids in by_item.values() for id_ in ids} == launches.keys(), by_item
            assert by_item["wait"] and set(by_item["wait"]) <= launches.keys(), by_item
            for child, record in children.items():
                assert record["parentThreadId"] == parent
                opened = server.result("thread/resume", threadId=child, excludeTurns=True)["thread"]
                assert opened["id"] == child and opened["parentThreadId"] == parent, opened
                history = server.result("thread/turns/list", threadId=child, sortDirection="desc",
                                        limit=1, itemsView="full")["data"]
                latest, = history
                messages = [item for item in latest["items"] if item["type"] == "userMessage"]
                assert any(part["text"] == launches[child] for item in messages for part in item["content"]), history
            if browser:
                subprocess.run(["node", str(Path(__file__).with_name("subagents-browser.mjs")),
                                server.url, parent, json.dumps(launches), json.dumps(by_item)], check=True, timeout=45)
        print("Native descendant pages, launch and multi-target wait events, and opened child histories agree on both IDs.")
        verify_activity(cli, workspace, home, browser)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", help="Path to Codex CLI 0.171.0")
    parser.add_argument("--browser", action="store_true", help="Open the generated history from production Chrome")
    args = parser.parse_args()
    verify(args.cli, args.browser)
