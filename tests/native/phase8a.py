"""Credential-free native Phase 8A acceptance using disposable 0.171.0 histories."""
import argparse
from hashlib import sha256
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time

from phase7 import Model, Server
from phase7b import Commands

SCRIPTS = Path(__file__).resolve().parents[2] / "src/history/scripts"
POLICY = {"sandboxPolicy": {"type": "dangerFullAccess"}}


class HistoryModel(Model):
    def do_POST(self):
        try:
            super().do_POST()
        except (BrokenPipeError, ConnectionResetError):
            # An interrupted turn closes its Responses stream.
            pass

    def events_for(self, body):
        contents = {part.get("text") for record in body["input"] for part in record.get("content", [])
                    if isinstance(part, dict)}
        if ("Spawn history fixture" in contents and "Subagent history fixture" not in contents
                and not any(record.get("call_id") == "fixture-spawn" for record in body["input"])):
            # The pinned API accepts a namespaced function call for collab.
            return [("response.output_item.done", {"item": {
                "id": "fixture-spawn-item", "type": "function_call", "namespace": "multi_agent_v1",
                "name": "spawn_agent", "call_id": "fixture-spawn", "arguments": json.dumps({
                    "message": "Subagent history fixture", "fork_context": True,
                    "model": "gpt-5.5", "reasoning_effort": "high",
                }),
            }})]
        events = super().events_for(body)
        item = events[0][1]["item"]
        if "Steering history fixture" in contents:
            item.update(id="fixture-steered", phase="final_answer")
        elif "Proposed plan history fixture" in contents:
            text = "<proposed_plan>\n# Fixture plan\n\nComplete the fixture.\n</proposed_plan>"
            item["content"][0]["text"] = text
            item["phase"] = "final_answer"
        elif "Two replies history fixture" in contents:
            item.update(id="fixture-intermediate", phase="commentary")
            final = dict(item, id="fixture-final", phase="final_answer")
            events.append(("response.output_item.done", {"item": final}))
        return events


def steer_turn(server, commands, script, home, db, thread):
    def prompt(text):
        return [{"type": "text", "text": text, "text_elements": []}]

    Model.respond.clear()
    turn = server.result("turn/start", threadId=thread, model="gpt-5.4", effort="low",
                         input=prompt("Initial history fixture"))["turn"]["id"]
    try:
        Model.requests.get(timeout=5)
        native = read(server, thread)
        args = dict(threadId=thread, forkedFromId=native["forkedFromId"], rolloutPath=native["path"],
                    mode=native["historyMode"], codexHome=str(home), sqliteHome=str(db), turns=[],
                    inProgressTurnId=turn)
        result, stdout, stderr, caps = commands.finish(commands.start(
            script, json.dumps(args), overrides=POLICY, timeout=10_000, cap=131073))
        assert result["exitCode"] == 0 and not stderr and not caps, (result, stderr)
        evidence = json.loads(stdout)
        assert evidence["status"] == "ok" and evidence["inProgress"] == {
            "id": turn, "model": {"status": "recorded", "value": "gpt-5.4"},
            "effort": {"status": "recorded", "value": "low"},
            "mode": {"status": "recorded", "value": "default"},
        }, evidence
        print("Native in-progress turn model and effort match the held response.")
        queued = server.result("turn/steer", threadId=thread, expectedTurnId=turn,
                               input=prompt("Steering history fixture"))
        assert queued["turnId"] == turn
    finally:
        Model.respond.set()
    follow_up = Model.requests.get(timeout=5)
    assert "Steering history fixture" in str(follow_up["input"])
    final = server.until(lambda frame: frame.get("method") == "turn/completed"
                         and frame["params"]["turn"]["id"] == turn)
    assert final["params"]["turn"]["status"] == "completed"
    return turn


def read(server, thread):
    return server.result("thread/read", threadId=thread, includeTurns=False)["thread"]


def proposed_plan_times(server, thread):
    Model.respond.clear()
    try:
        turn = server.result("turn/start", threadId=thread, collaborationMode={
            "mode": "plan", "settings": {
                "model": "gpt-5.4", "reasoning_effort": "low", "developer_instructions": None,
            },
        }, input=[{"type": "text", "text": "Proposed plan history fixture", "text_elements": []}])["turn"]["id"]
        Model.requests.get(timeout=5)
    finally:
        Model.respond.set()

    def plan(frame, method):
        params = frame.get("params", {})
        return (frame.get("method") == method and params["threadId"] == thread
                and params["turnId"] == turn and params["item"]["type"] == "plan")

    started = server.until(lambda frame: plan(frame, "item/started"))["params"]
    completed = server.until(lambda frame: plan(frame, "item/completed"))["params"]
    assert started["item"]["id"] == completed["item"]["id"]
    assert 0 < started["startedAtMs"] <= completed["completedAtMs"]
    server.until(lambda frame: frame.get("method") == "turn/completed" and frame["params"]["turn"]["id"] == turn)
    return turn, started["item"]["id"], started["startedAtMs"], completed["completedAtMs"]


def interrupt_turn(server, thread):
    Model.respond.clear()
    try:
        turn = server.result("turn/start", threadId=thread, model="gpt-5.4", effort="low",
                             input=[{"type": "text", "text": "Interrupt history fixture", "text_elements": []}])["turn"]["id"]
        Model.requests.get(timeout=5)
        server.result("turn/interrupt", threadId=thread, turnId=turn)
        terminal = server.until(lambda frame: frame.get("method") == "turn/completed"
                                and frame["params"]["turn"]["id"] == turn)
        assert terminal["params"]["turn"]["status"] == "interrupted"
        return turn
    finally:
        Model.respond.set()


def send_turn(server, thread, model, effort, text="Fixture"):
    response = server.result("turn/start", threadId=thread, model=model, effort=effort,
                             input=[{"type": "text", "text": text, "text_elements": []}])
    turn = response["turn"]["id"]
    final = server.until(lambda frame: frame.get("method") == "turn/completed"
                         and frame["params"]["turn"]["id"] == turn)
    assert final["params"]["turn"]["status"] == "completed"
    request = Model.requests.get(timeout=5)
    assert request["model"] == model and request["reasoning"]["effort"] == effort
    return turn


def fork(server, thread, cutoff=None):
    params = {"threadId": thread, "excludeTurns": True}
    if cutoff is not None:
        params["lastTurnId"] = cutoff
    return server.result("thread/fork", **params)["thread"]["id"]


def request_for(server, home, db, thread):
    native = read(server, thread)
    assert native["id"] == thread and native["turns"] == []
    history = server.result("thread/turns/list", threadId=thread, itemsView="full",
                            limit=25, sortDirection="asc")["data"]
    targets = [{"id": turn["id"], "items": {item["id"]: item["type"] for item in turn["items"]
                                          if item["type"] in ("userMessage", "agentMessage")}}
               for turn in history]
    return dict(threadId=thread, forkedFromId=native["forkedFromId"], rolloutPath=native["path"],
                mode=native["historyMode"], codexHome=str(home), sqliteHome=str(db), turns=targets), history


def rollout_files(home, pattern):
    for directory in ("sessions", "archived_sessions"):
        yield from (home / directory).rglob(pattern)


def source_files(home, db):
    return {
        str(path): sha256(path.read_bytes()).digest()
        for path in [*rollout_files(home, "rollout-*.jsonl*"), *db.glob("*.sqlite*")]
        if path.is_file() and not path.name.endswith("-shm")
    }


def recover(server, commands, script, home, db, thread, *, use_directory_override=True):
    args, history = request_for(server, home, db, thread)
    if not use_directory_override:
        args["sqliteHome"] = ""
    before = source_files(home, db)
    result, stdout, stderr, caps = commands.finish(commands.start(
        script, json.dumps(args), overrides=POLICY, timeout=10_000, cap=131073))
    assert not caps and not stderr and result["exitCode"] == 0, (result, stderr)
    evidence = json.loads(stdout)
    assert evidence["status"] == "ok", (evidence, args["mode"])
    assert source_files(home, db) == before, "The metadata reader changed a rollout or database."
    assert Model.requests.empty(), "Historical metadata must not call the model."
    return evidence, history


def assert_turn(evidence, turn_id, owner, model, effort):
    turn = next(row for row in evidence["turns"] if row["id"] == turn_id)
    assert turn["ownerId"] == owner and turn["inherited"] == (owner != evidence["threadId"]), turn
    response = turn.get("singleResponse")
    if response is None:
        response = next(item for item in turn["items"] if "model" in item)
    assert response["model"] == {"status": "recorded", "value": model}, turn
    assert response["effort"] == {"status": "recorded", "value": effort}, turn


def verify_managed_policy(cli, script):
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        work, home = root / "workspace", root / "home"
        work.mkdir()
        home.mkdir()
        with Server(cli, work, home) as server:
            result = server.result("configRequirements/read")
            modes = (result.get("requirements") or {}).get("allowedSandboxModes")
            assert modes and "danger-full-access" not in modes, (
                "Managed acceptance requires a system allowed_sandbox_modes policy excluding danger-full-access."
            )
            response = server.call("command/exec", {
                "command": ["python3", "-I", "-c", script], **POLICY,
                "timeoutMs": 1000, "outputBytesCap": 1024,
            })
            error = response.get("error", {})
            assert "invalid sandbox policy" in error.get("message", ""), (
                "Expected App Server to reject the metadata command's explicit sandbox policy."
            )
        print("Native administrator policy rejected the outside-sandbox metadata command.")


def main(cli, browser, require_sandbox_control, managed_policy):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    script = "\n".join((SCRIPTS / name).read_text(encoding="utf-8") for name in ("macos.py", "windows.py", "storage.py", "extract.py"))
    if managed_policy:
        verify_managed_policy(cli, script)
        return
    with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 0), HistoryModel) as model:
        root = Path(temp)
        home, db, work = [root / part for part in ("home", "sqlite", "workspace")]
        for path in (home, db, work):
            path.mkdir(mode=0o700)
        config = f"""
model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "never"
sqlite_home = {json.dumps(str(db))}
default_permissions = "fixture"
check_for_update_on_startup = false
features.collab = true
features.plugins = false
[permissions.fixture.filesystem]
":root" = "read"
{json.dumps(str(db))} = "deny"
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
[projects.{json.dumps(str(work))}]
trust_level = "trusted"
"""
        (home / "config.toml").write_text(config)
        marker = db / "fixture"
        marker.write_text("disposable read boundary")
        Model.respond.set()
        threading.Thread(target=model.serve_forever, daemon=True).start()
        with Server(cli, work, home) as server:
            commands = Commands(server, work)
            code = "import pathlib,sys; print(pathlib.Path(sys.argv[1]).read_text())"
            ordinary, out, error, _ = commands.finish(commands.start(code, marker))
            assert ordinary["exitCode"] != 0 and not out, (ordinary, out)
            if b"bubblewrap command" in error:
                assert not require_sandbox_control, "The default-policy control stopped at bubblewrap setup."
                print("Default-policy deny-read check blocked by nested bubblewrap setup.")
            else:
                assert b"Permission" in error or b"No such file" in error, error
            outside, out, _, _ = commands.finish(commands.start(code, marker, overrides=POLICY))
            assert outside["exitCode"] == 0 and out == b"disposable read boundary\n"
            if os.geteuid() != 0:
                marker.chmod(0)
                denied_by_os, out, err, _ = commands.finish(commands.start(code, marker, overrides=POLICY))
                assert denied_by_os["exitCode"] != 0 and not out and b"PermissionError" in err
                marker.chmod(0o600)
            denied = server.call("command/exec", {"command": ["python3", "-I", "-c", script],
                                                 "permissionProfile": "fixture", **POLICY})
            assert "error" in denied

        if b"bubblewrap command" in error:
            # The outer runner's nested sandbox cannot initialize. Keep this
            # isolated fallback limited to generating disposable native history.
            (home / "config.toml").write_text(config.replace(
                'default_permissions = "fixture"', 'sandbox_mode = "danger-full-access"').replace(
                f'[permissions.fixture.filesystem]\n":root" = "read"\n{json.dumps(str(db))} = "deny"\n', ''))
        with Server(cli, work, home) as server:
            commands = Commands(server, work)
            # The namespace assertion runs inside the same native command as
            # the bundled reader. It is fixture code, separate from production.
            namespace = os.readlink(f"/proc/{server.native.pid}/ns/mnt")
            checked = f"import os; assert os.readlink('/proc/self/ns/mnt') == {namespace!r}\n" + script
            paged = server.result("thread/start", cwd=str(work), historyMode="paginated")["thread"]["id"]
            first = send_turn(server, paged, "gpt-5.4", "low")
            second = send_turn(server, paged, "gpt-5.2", "high")
            native, history = recover(server, commands, checked, home, db, paged)
            assert native["indexUsed"], native
            for turn, expected in zip(history, (first, second)):
                assert turn["id"] == expected
                assert all(item.get("startedAtMs", 0) > 0 and item.get("completedAtMs", 0) > 0
                           for item in turn["items"] if item["type"] in ("agentMessage", "userMessage"))
            assert_turn(native, first, paged, "gpt-5.4", "low")
            assert_turn(native, second, paged, "gpt-5.2", "high")

            plan_thread = server.result("thread/start", cwd=str(work), historyMode="paginated")["thread"]["id"]
            plan_turn, plan_id, plan_started, plan_completed = proposed_plan_times(server, plan_thread)
            with Server(cli, work, home, url=server.url) as fresh:
                evidence, history = recover(fresh, Commands(fresh, work), checked, home, db, plan_thread)
                saved = next(item for turn in history if turn["id"] == plan_turn
                             for item in turn["items"] if item["id"] == plan_id)
                assert saved["startedAtMs"] == plan_started and saved["completedAtMs"] == plan_completed, saved
                attribution = next(turn["attribution"] for turn in evidence["turns"] if turn["id"] == plan_turn)
                assert attribution == {
                    "model": {"status": "recorded", "value": "gpt-5.4"},
                    "effort": {"status": "recorded", "value": "low"},
                }, attribution
                print("Native Proposed plan start and completion match persisted history after reopening.")

            stopped_thread = server.result("thread/start", cwd=str(work), historyMode="paginated")["thread"]["id"]
            stopped_turn = interrupt_turn(server, stopped_thread)
            evidence, _ = recover(server, commands, checked, home, db, stopped_thread)
            attribution = next(turn["attribution"] for turn in evidence["turns"] if turn["id"] == stopped_turn)
            assert attribution == {
                "model": {"status": "recorded", "value": "gpt-5.4"},
                "effort": {"status": "recorded", "value": "low"},
            }, attribution

            historic = fork(server, paged, first)
            full = fork(server, paged)
            newer = send_turn(server, historic, "gpt-5.2", "medium")
            nested = fork(server, historic)
            for thread, expected in ((full, {first, second}), (nested, {first, newer})):
                native, _ = recover(server, commands, checked, home, db, thread)
                assert {turn["id"] for turn in native["turns"]} == expected, native
                assert_turn(native, first, paged, "gpt-5.4", "low")
                if thread == nested:
                    assert_turn(native, newer, historic, "gpt-5.2", "medium")

            server.result("thread/archive", threadId=paged)
            native, _ = recover(server, commands, checked, home, db, full)
            assert_turn(native, first, paged, "gpt-5.4", "low")
            server.result("thread/unarchive", threadId=paged)
            server.result("thread/resume", threadId=paged, excludeTurns=True)

            agent_parent = server.result("thread/start", cwd=str(work), historyMode="paginated")["thread"]["id"]
            parent_turn = send_turn(server, agent_parent, "gpt-5.4", "low", "Parent history fixture")
            spawn = server.result("turn/start", threadId=agent_parent, input=[
                {"type": "text", "text": "Spawn history fixture", "text_elements": []}
            ])["turn"]["id"]
            server.until(lambda frame: frame.get("method") == "turn/completed" and
                         frame["params"]["turn"]["id"] == spawn)
            children = server.result("thread/list", parentThreadId=agent_parent, modelProviders=[])["data"]
            assert len(children) == 1, children
            subagent = children[0]["id"]
            deadline = time.monotonic() + 8
            while True:
                args, history = request_for(server, home, db, subagent)
                if history and all(turn["status"] == "completed" for turn in history):
                    break
                assert time.monotonic() < deadline, history
                time.sleep(0.1)
            assert all(turn["id"] not in (parent_turn, spawn) for turn in history)
            assert Model.requests.qsize() == 3
            requests = [Model.requests.get_nowait() for _ in range(3)]
            child_request = next(request for request in requests if request["model"] == "gpt-5.5")
            child_inputs = {part.get("text") for record in child_request["input"]
                            for part in record.get("content", []) if isinstance(part, dict)}
            assert "Parent history fixture" in child_inputs
            evidence, _ = recover(server, commands, checked, home, db, subagent)
            assert_turn(evidence, history[-1]["id"], subagent, "gpt-5.5", "high")
            parent_args, _ = request_for(server, home, db, agent_parent)
            args["turns"].extend(parent_args["turns"])
            _, stdout, stderr, caps = commands.finish(commands.start(checked, json.dumps(args), overrides=POLICY))
            assert not stderr and not caps
            evidence = json.loads(stdout)
            assert evidence["status"] == "ok"
            assert {turn["id"] for turn in evidence["turns"]} == {turn["id"] for turn in history}

            attach_parent = server.result("thread/start", cwd=str(work), historyMode="paginated")["thread"]["id"]
            parent_turn = send_turn(server, attach_parent, "gpt-5.4", "low")
            destination = server.result("thread/fork", threadId=attach_parent, attachToSource=True,
                                        excludeTurns=True)["thread"]
            assert destination["attachedToThreadId"] == attach_parent
            attached = destination["id"]
            child_turn = send_turn(server, attached, "gpt-5.2", "high")
            native, history = recover(server, commands, checked, home, db, attached)
            assert [turn["id"] for turn in history] == [child_turn]
            assert_turn(native, child_turn, attached, "gpt-5.2", "high")
            args, _ = request_for(server, home, db, attached)
            parent_args, _ = request_for(server, home, db, attach_parent)
            assert parent_args["turns"][0]["id"] == parent_turn
            args["turns"].extend(parent_args["turns"])
            _, stdout, stderr, caps = commands.finish(commands.start(checked, json.dumps(args), overrides=POLICY))
            assert not stderr and not caps
            native = json.loads(stdout)
            assert native["status"] == "ok" and [turn["id"] for turn in native["turns"]] == [child_turn]

            steered = server.result("thread/start", cwd=str(work), historyMode="paginated")["thread"]["id"]
            steer_id = steer_turn(server, commands, checked, home, db, steered)
            native, history = recover(server, commands, checked, home, db, steered)
            assert_turn(native, steer_id, steered, "gpt-5.4", "low")
            items = history[0]["items"]
            users = [item for item in items if item["type"] == "userMessage"]
            replies = [item for item in items if item["type"] == "agentMessage"]
            assert len(users) == 2 and replies, [item["type"] for item in items]
            assert users[0]["startedAtMs"] < users[1]["startedAtMs"]
            expected = {item["id"]: item["startedAtMs"] for item in users}
            expected.update({item["id"]: item["completedAtMs"] for item in replies})
            assert {item["id"]: item["timestamp"] for item in native["turns"][0]["items"]} == expected

            multiple = server.result("thread/start", cwd=str(work), historyMode="paginated")["thread"]["id"]
            multiple_turn = send_turn(server, multiple, "gpt-5.4", "low", "Two replies history fixture")
            native, history = recover(server, commands, checked, home, db, multiple)
            assert_turn(native, multiple_turn, multiple, "gpt-5.4", "low")
            replies = {item["id"]: item["completedAtMs"] for item in history[0]["items"]
                       if item["type"] == "agentMessage"}
            assert replies.keys() == {"fixture-intermediate", "fixture-final"}, replies
            assert {item["id"]: item["timestamp"] for item in native["turns"][0]["items"] if "model" in item} == replies

            legacy = server.result("thread/start", cwd=str(work), historyMode="legacy")["thread"]["id"]
            legacy_turn = send_turn(server, legacy, "gpt-5.4", "low")
            copied = fork(server, legacy)
            native, history = recover(server, commands, checked, home, db, copied)
            assert_turn(native, legacy_turn, legacy, "gpt-5.4", "low")
            assert not next(item for item in history[0]["items"] if item["type"] == "agentMessage").get("startedAtMs")
            reverted = server.result("thread/revert", threadId=paged, beforeTurnId=second)["thread"]
            assert reverted["id"] == paged and "_" in Path(reverted["path"]).name
            native, _ = recover(server, commands, checked, home, db, paged)
            assert {turn["id"] for turn in native["turns"]} == {first}
            assert_turn(native, first, paged, "gpt-5.4", "low")
            server.result("thread/archive", threadId=paged)
            native, _ = recover(server, commands, checked, home, db, nested)
            assert_turn(native, first, paged, "gpt-5.4", "low")

        env = {"PATH": os.environ["PATH"], "CODEX_HOME": str(home), "HOME": str(home)}
        migration = subprocess.run([cli, "migrate-rollouts", "--apply", "--thread", legacy],
                                   cwd=work, env=env, capture_output=True, text=True, timeout=30)
        assert migration.returncode == 0, migration.stdout + migration.stderr

        # Age the disposable rollouts, then let the native maintenance worker
        # publish its actual compressed files and leave the SQLite index intact.
        aged = time.time() - 8 * 24 * 60 * 60
        expected_compressed = (legacy, paged, historic)
        for thread in expected_compressed:
            for path in rollout_files(home, f"*{thread}.jsonl"):
                os.utime(path, (aged, aged))
        with Server(cli, work, home) as server:
            assert server.result("rollout/compress") == {}
            end = time.monotonic() + 15
            while time.monotonic() < end:
                if all(list(rollout_files(home, f"*{thread}.jsonl.zst")) for thread in expected_compressed):
                    break
                time.sleep(0.1)
            assert all(list(rollout_files(home, f"*{thread}.jsonl.zst")) for thread in expected_compressed), (
                "Native compression did not publish the migrated rollout and its separate lineage fixtures."
            )
            commands = Commands(server, work)
            native, history = recover(server, commands, script, home, db, legacy)
            assert read(server, legacy)["historyMode"] == "paginated"
            assert_turn(native, legacy_turn, legacy, "gpt-5.4", "low")
            migrated_agent = next(item for item in history[0]["items"] if item["type"] == "agentMessage")
            assert migrated_agent["startedAtMs"] is None and migrated_agent["completedAtMs"] is not None
            assert next(item for item in native["turns"][0]["items"] if "model" in item)["timestamp"] is None
            native, _ = recover(server, commands, script, home, db, nested)
            assert_turn(native, first, paged, "gpt-5.4", "low")
            assert_turn(native, newer, historic, "gpt-5.2", "medium")
        # Reopen actual generated history under the restricted default
        # profile. The metadata command must still run in the executor mount
        # namespace. Discover the alternate SQLite home through the inherited
        # environment on both sides, without an explicit directory override.
        (home / "config.toml").write_text(config.replace(f"sqlite_home = {json.dumps(str(db))}\n", ""))
        with Server(cli, work, home, sqlite_home=db) as server:
            commands = Commands(server, work)
            namespace = os.readlink(f"/proc/{server.native.pid}/ns/mnt")
            checked = f"import os; assert os.readlink('/proc/self/ns/mnt') == {namespace!r}\n" + script
            native, _ = recover(server, commands, checked, home, db, nested)
            assert_turn(native, first, paged, "gpt-5.4", "low")
            evidence, _ = recover(server, commands, checked, home, db, multiple, use_directory_override=False)
            assert evidence["indexUsed"], evidence
            assert_turn(evidence, multiple_turn, multiple, "gpt-5.4", "low")
            if browser:
                subprocess.run(["node", str(Path(__file__).with_name("phase8a-browser.mjs")), server.url, nested,
                                plan_thread, plan_turn, str(plan_completed)],
                               check=True, timeout=55)
                assert Model.requests.empty(), "Native browser history recovery must not call the model."
            stuck = commands.start("import time; print('R', flush=True); time.sleep(20)\n" + script,
                                   overrides=POLICY)
            commands.ready(stuck)
            assert server.result("command/exec/terminate", processId=stuck[1]) == {}
            assert commands.finish(stuck)[0]["exitCode"] != 0
        print("Phase 8A native history, migration, compression, and execution checks passed.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("codex")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--browser", action="store_true", help="Also test the production build in Chrome")
    modes.add_argument("--managed-policy", action="store_true", help="Only test an existing system sandbox requirement")
    parser.add_argument("--require-sandbox-control", action="store_true", help="Fail if the default-policy control cannot run")
    args = parser.parse_args()
    if args.managed_policy and args.require_sandbox_control:
        parser.error("--require-sandbox-control applies to the ordinary native fixture")
    main(args.codex, args.browser, args.require_sandbox_control, args.managed_policy)
