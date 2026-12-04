"""Credential-free Phase 7 probe. Run with the absolute path to Codex CLI 0.171.0."""
import argparse
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import struct
import subprocess
import sys
import tempfile
import threading
import zlib

PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQMgkDAAD4AJ3MaiF4AAAAAElFTkSuQmCC"
IMAGE = "data:image/png;base64," + PNG
# A one-pixel JPEG encoded by Chrome, with its optional ICC segment removed.
JPEG = ("data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD"
        "/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDASIAAhEBAxEB"
        "/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABwj/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCYAY0NP//Z")


class Model(BaseHTTPRequestHandler):
    requests = queue.Queue()
    respond = threading.Event()

    def events_for(self, _body):
        return [
            ("response.output_item.done", {"item": {
                "id": "fixture-item", "type": "message", "role": "assistant",
                "content": [{"type": "output_text", "text": "Fixture response", "annotations": []}],
            }}),
        ]

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.requests.put(body)
        self.respond.wait(20)
        events = [
            ("response.created", {"response": {"id": "fixture-response"}}),
            *self.events_for(body),
            ("response.completed", {"response": {"id": "fixture-response", "output": [], "usage": {
                "input_tokens": 1, "output_tokens": 1, "total_tokens": 2,
            }}}),
        ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for kind, event in events:
            self.wfile.write(f"event: {kind}\ndata: {json.dumps(dict(event, type=kind))}\n\n".encode())

    def log_message(self, *_):
        pass


# The installed Node runtime supplies a native WebSocket client. Newline JSON is
# used only between the test driver and this short-lived fixture client.
WEBSOCKET_CLIENT = """
import { createInterface } from 'node:readline'
const socket = new WebSocket(process.argv[1])
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true })
  socket.addEventListener('error', reject, { once: true })
})
const input = createInterface({ input: process.stdin })
socket.addEventListener('message', event => process.stdout.write(event.data + '\\n'))
socket.addEventListener('close', () => input.close())
try {
  for await (const frame of input) socket.send(frame)
} finally {
  socket.close()
}
"""


class Server:
    def __init__(self, cli, workspace, home, *, url=None, sqlite_home=None, config_overrides=()):
        self.native = None
        if url is None:
            env = {"PATH": os.environ["PATH"], "CODEX_HOME": str(home),
                   "HOME": str(home), "XDG_CACHE_HOME": str(home / "cache")}
            if sys.platform == "win32":
                for key in ("SystemRoot", "ComSpec", "PATHEXT"):
                    if key in os.environ:
                        env[key] = os.environ[key]
                env.update(USERPROFILE=str(home), APPDATA=str(home), LOCALAPPDATA=str(home),
                           TEMP=str(workspace), TMP=str(workspace))
            if sqlite_home is not None:
                env["CODEX_SQLITE_HOME"] = str(sqlite_home)
            self.native = subprocess.Popen([cli, *config_overrides, "app-server", "--listen", "ws://127.0.0.1:0"], cwd=workspace,
                                           env=env, encoding="utf-8", errors="replace",
                                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            announcements = queue.Queue()

            def endpoint():
                for line in self.native.stderr:
                    if line.strip().startswith("listening on: "):
                        announcements.put(line.strip().removeprefix("listening on: "))
                    else:
                        sys.stderr.write(line)

            threading.Thread(target=endpoint, daemon=True).start()
        try:
            self.url = url or announcements.get(timeout=10)
            self.process = subprocess.Popen(["node", "--input-type=module", "-e", WEBSOCKET_CLIENT, self.url],
                                            encoding="utf-8", stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        except BaseException:
            self.stop_native()
            raise
        self.frames = queue.Queue()
        self.serial = 0
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.process.stdout:
            self.frames.put(json.loads(line))

    def send(self, frame):
        self.process.stdin.write(json.dumps(frame) + "\n")
        self.process.stdin.flush()

    def call(self, method, params):
        self.serial += 1
        self.send(dict(method=method, params=params, id=self.serial))
        return self.until(lambda frame: frame.get("id") == self.serial)

    def until(self, matches):
        while True:
            frame = self.frames.get(timeout=20)
            if matches(frame):
                return frame

    def result(self, method, **params):
        frame = self.call(method, params)
        assert "result" in frame, frame
        return frame["result"]

    def __enter__(self):
        try:
            self.result("initialize", clientInfo={"name": "phase7-fixture", "version": "1"},
                        capabilities={"experimentalApi": True})
            self.send({"method": "initialized"})
            return self
        except BaseException:
            self.__exit__()
            raise

    def __exit__(self, *_):
        try:
            self.process.stdin.close()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        finally:
            self.stop_native()

    def stop_native(self):
        if self.native is None:
            return
        self.native.terminate()
        try:
            self.native.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.native.kill()
            self.native.wait()


def user_inputs(history):
    return [entry for turn in history["data"] for item in turn["items"]
            if item["type"] == "userMessage" for entry in item["content"]]


def model_images(body):
    return [part["image_url"] for item in body["input"] for part in item.get("content", [])
            if part.get("type") == "input_image"]


def large_image():
    png = base64.b64decode(PNG)
    text = b"Fixture\0"
    data = b"tEXt" + text + b"x" * (2 * 1024 * 1024 - len(png) - len(text) - 12)
    chunk = struct.pack(">I", len(data) - 4) + data + struct.pack(">I", zlib.crc32(data))
    padded = png[:-12] + chunk + png[-12:]
    assert len(padded) == 2 * 1024 * 1024
    return "data:image/png;base64," + base64.b64encode(padded).decode()


def main(cli, browser):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        threading.Thread(target=model.serve_forever, daemon=True).start()
        home = Path(directory, "home")
        home.mkdir()
        workspace = Path(directory, "workspace")
        workspace.mkdir()
        (home / "config.toml").write_text(f'''
model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "read-only"
check_for_update_on_startup = false
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
[projects."{workspace}"]
trust_level = "trusted"
''')
        sample = workspace / "space é.txt"
        sample.write_text("hello\n")
        link = workspace / "link"
        link.symlink_to(sample)
        image = workspace / "pixel.png"
        image.write_bytes(base64.b64decode(PNG))
        with Server(cli, workspace, home) as server:
            listed = server.result("fs/readDirectory", path=str(workspace))
            assert any(row["fileName"] == sample.name and row["isFile"] for row in listed["entries"])
            metadata = server.result("fs/getMetadata", path=str(link))
            assert metadata["isSymlink"] and metadata["isFile"] and "size" not in metadata
            for path in (sample, image):
                result = server.result("fs/readFile", path=str(path))
                assert base64.b64decode(result["dataBase64"]) == path.read_bytes()
            assert "error" in server.call("fs/getMetadata", {"path": str(workspace / "missing")})
            denied = workspace / "denied"
            denied.mkdir(mode=0)
            if os.geteuid() != 0:
                err = server.call("fs/readDirectory", {"path": str(denied)})["error"]
                assert "permission denied" in err["message"].lower(), err
            denied.chmod(0o700)
            search = server.result("fuzzyFileSearch", query="space", roots=[str(workspace)], cancellationToken="fixture")
            match = next(row for row in search["files"] if row["path"] == sample.name)
            assert match["root"] == str(workspace) and match["match_type"] == "file"
            assert match["file_name"] == sample.name and isinstance(match["score"], int)
            scratch = workspace / "overwrite-probe"
            scratch.write_bytes(b"original")
            target = workspace / "write-link"
            target.symlink_to(scratch)
            server.result("fs/writeFile", path=str(target), dataBase64="bmV3")
            assert scratch.read_bytes() == b"new", "Expected native write to follow symlinks and overwrite"
            thread = server.result("thread/start", cwd=str(workspace), historyMode="paginated")["thread"]["id"]
            turn = server.result("turn/start", threadId=thread, input=[{"type": "image", "url": IMAGE}])["turn"]["id"]
            first_images = model_images(Model.requests.get(timeout=20))
            assert len(first_images) == 1 and first_images[0].startswith("data:image/")
            steering = server.result("turn/steer", threadId=thread, expectedTurnId=turn,
                                     input=[{"type": "text", "text": "Steering fixture", "text_elements": []},
                                            {"type": "image", "url": JPEG}])
            assert steering["turnId"] == turn
            Model.respond.set()
            second = Model.requests.get(timeout=20)
            images = model_images(second)
            assert len(images) == 2 and images[0] == first_images[0] and images[1] != first_images[0], images
            assert any(part.get("text") == "Steering fixture"
                       for item in second["input"] for part in item.get("content", []))
            completed = server.until(lambda frame: frame.get("method") == "turn/completed")
            assert completed["params"]["turn"]["status"] == "completed", completed
        with Server(cli, workspace, home) as server:
            server.result("thread/resume", threadId=thread, excludeTurns=True)
            persisted = user_inputs(server.result("thread/turns/list", threadId=thread, itemsView="full"))
            assert [entry["url"] for entry in persisted if entry["type"] == "image"] == [IMAGE, JPEG]
            fork = server.result("thread/fork", threadId=thread, excludeTurns=True)["thread"]["id"]
            copied = user_inputs(server.result("thread/turns/list", threadId=fork, itemsView="full"))
            assert copied == persisted
            padded = large_image()
            server.result("turn/start", threadId=fork,
                          input=[{"type": "image", "url": padded}, {"type": "image", "url": padded}])
            assert len(model_images(Model.requests.get(timeout=20))) == 4
            completed = server.until(lambda frame: frame.get("method") == "turn/completed")
            assert completed["params"]["turn"]["status"] == "completed", completed
            historical = server.result("thread/fork", threadId=fork, lastTurnId=turn, excludeTurns=True)["thread"]["id"]
            cutoff = user_inputs(server.result("thread/turns/list", threadId=historical, itemsView="full"))
            assert cutoff == persisted
            if browser:
                subprocess.run(["node", str(Path(__file__).with_name("phase7-browser.mjs")), server.url,
                                historical, str(workspace), str(image)], check=True, timeout=45)
                browser_request = Model.requests.get(timeout=20)
                assert len(model_images(browser_request)) == 3
                assert any(part.get("text") == f'Inspect "{sample}" '
                           for item in browser_request["input"] for part in item.get("content", []))
                print("Production Chrome verified Workspace files search and insertion, inline send and reload.")
        assert sample.read_text() == "hello\n" and image.read_bytes() == base64.b64decode(PNG)
    print("Phase 7 native filesystem, search, model input, reconnect and fork probe passed.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", help="Path to Codex CLI 0.171.0")
    parser.add_argument("--browser", action="store_true", help="Also test the built application in Chrome")
    args = parser.parse_args()
    main(args.cli, args.browser)
