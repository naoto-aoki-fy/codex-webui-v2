"""Verify reconnect history boundaries across native App Server 0.171.0 WebSockets."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import tempfile
import threading

from historical_fork import completed, start_turn
from phase7 import Model, Server


class ReconnectModel(Model):
    streaming = threading.Event()

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        item = self.events_for(None)[0][1]["item"]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def send(kind, **event):
            self.wfile.write(f"event: {kind}\ndata: {json.dumps(dict(event, type=kind))}\n\n".encode())
            self.wfile.flush()

        send("response.created", response={"id": "fixture-response"})
        send("response.output_item.added", output_index=0, item={**item, "content": []})
        send("response.output_text.delta", item_id=item["id"], output_index=0, content_index=0, delta="Fixture")
        self.streaming.set()
        self.respond.wait(20)
        send("response.output_item.done", item=item)
        send("response.completed", response={"id": "fixture-response", "output": [], "usage": {
            "input_tokens": 1, "output_tokens": 1, "total_tokens": 2,
        }})


def resume(server, thread_id, limit=1):
    response = server.result("thread/resume", threadId=thread_id, excludeTurns=True, initialTurnsPage={
        "limit": limit, "sortDirection": "desc", "itemsView": "summary",
    })
    assert not response["thread"]["turns"]
    return response["initialTurnsPage"]


def verify_turn_cursor(writer, connection, work, mode):
    thread_id = writer.result("thread/start", cwd=str(work), historyMode=mode)["thread"]["id"]
    first = start_turn(writer, thread_id, "First saved turn")
    completed(writer, thread_id, first)
    boundary = start_turn(writer, thread_id, "Latest saved turn")
    completed(writer, thread_id, boundary)
    with connection() as old:
        page = resume(old, thread_id, 25)
        assert [turn["id"] for turn in page["data"]] == [boundary, first]
    additional = start_turn(writer, thread_id, "Turn saved while disconnected")
    completed(writer, thread_id, additional)
    with connection() as new:
        assert [turn["id"] for turn in resume(new, thread_id)["data"]] == [additional]
        prefix = new.result("thread/turns/list", threadId=thread_id, cursor=page["backwardsCursor"],
                            limit=1, sortDirection="asc", itemsView="summary")
        assert [turn["id"] for turn in prefix["data"]] == [boundary]
        suffix = new.result("thread/turns/list", threadId=thread_id, cursor=prefix["nextCursor"],
                            sortDirection="asc", itemsView="summary")
        assert [turn["id"] for turn in suffix["data"]] == [additional]
        if mode == "legacy":
            error = new.call("thread/items/list", {"threadId": thread_id, "turnId": additional})["error"]
            assert error["code"] == -32601
            target = resume(new, thread_id)
            full = new.result("thread/turns/list", threadId=thread_id, cursor=target["backwardsCursor"],
                              limit=1, sortDirection="asc", itemsView="full")
            assert [(turn["id"], turn["itemsView"]) for turn in full["data"]] == [(additional, "full")]
    print(f"{mode}: reverse Turn cursor included the same latest boundary across sockets")


def verify_item_anchor(writer, connection, work):
    thread_id = writer.result("thread/start", cwd=str(work), historyMode="paginated")["thread"]["id"]
    first = start_turn(writer, thread_id, "Saved before streaming")
    completed(writer, thread_id, first)
    ReconnectModel.respond.clear()
    ReconnectModel.streaming.clear()
    try:
        with connection() as old:
            resume(old, thread_id)
            turn_id = start_turn(writer, thread_id, "Answer while disconnected")
            assert ReconnectModel.streaming.wait(10)
            delta = old.until(lambda frame: frame.get("method") == "item/agentMessage/delta")
            assert delta["params"]["delta"] == "Fixture", delta
            items = old.result("thread/items/list", threadId=thread_id, turnId=turn_id)["data"]
            assert [entry["item"]["type"] for entry in items] == ["userMessage"], items
            anchor = {"type": "item", "itemId": items[0]["item"]["id"]}
        with connection() as new:
            active = resume(new, thread_id)
            assert [(turn["id"], turn["status"]) for turn in active["data"]] == [(turn_id, "inProgress")]
            assert new.result("thread/items/list", threadId=thread_id, turnId=turn_id, cursor=anchor)["data"] == []
            ReconnectModel.respond.set()
            completed(new, thread_id, turn_id)
            answer = new.result("thread/items/list", threadId=thread_id, turnId=turn_id, cursor=anchor)["data"]
            assert [(entry["item"]["id"], entry["item"]["text"]) for entry in answer] == [
                (delta["params"]["itemId"], "Fixture response"),
            ]
            boundary = resume(new, thread_id)["backwardsCursor"]
        with connection() as rewind:
            rewind.result("thread/revert", threadId=thread_id, beforeTurnId=turn_id)
        with connection() as recovered:
            removed_turn = recovered.call("thread/turns/list", {
                "threadId": thread_id, "cursor": boundary, "sortDirection": "asc",
            })["error"]
            assert removed_turn["code"] == -32600 and removed_turn["message"].startswith("invalid cursor")
            removed_item = recovered.call("thread/items/list", {
                "threadId": thread_id, "turnId": turn_id, "cursor": anchor,
            })["error"]
            assert removed_item["code"] == -32602 and removed_item["message"].startswith("cursor.itemId")
            assert [turn["id"] for turn in resume(recovered, thread_id)["data"]] == [first]
    finally:
        ReconnectModel.respond.set()
    print("paginated: exclusive Item anchor survived reconnect, final body matched the live ID, rewind rejected both boundaries")


def verify(cli):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory() as scratch, ThreadingHTTPServer(("127.0.0.1", 0), ReconnectModel) as model:
        home, work = Path(scratch, "home"), Path(scratch, "work")
        home.mkdir()
        work.mkdir()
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
        ReconnectModel.respond.set()
        with Server(cli, work, home) as writer:
            def connection():
                return Server(cli, work, home, url=writer.url)

            for mode in ("paginated", "legacy"):
                verify_turn_cursor(writer, connection, work, mode)
            verify_item_anchor(writer, connection, work)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("codex", help="Absolute path to the installed Codex CLI 0.171.0")
    verify(parser.parse_args().codex)
