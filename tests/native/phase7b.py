"""Exercise Phase 7B through pinned native loopback WebSockets and a local model fixture."""
import argparse
import base64
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import threading
import time
import zlib

from phase7 import Model, Server, user_inputs

SCRIPTS = Path(__file__).resolve().parents[2] / "src/workspace/scripts"
LIMIT = 10 * 1024**2
CHUNK = 64 * 1024


class AttachmentModel(Model):
    attachment_path = None
    call_sent = False

    def events_for(self, body):
        if self.attachment_path is None or self.call_sent:
            return super().events_for(body)
        type(self).call_sent = True
        names = {tool.get("name") for tool in body["tools"]}
        name = "exec_command" if "exec_command" in names else "shell_command"
        assert name in names, names
        code = "import sys; print(open(sys.argv[1], 'rb').read(4).hex())"
        command = f"python3 -I -c {shlex.quote(code)} {shlex.quote(str(self.attachment_path))}"
        args = {"cmd": command} if name == "exec_command" else {"command": command}
        return [("response.output_item.done", {"item": {"id": "fixture-file-read", "type": "function_call",
                 "call_id": "fixture-file-read", "name": name, "arguments": json.dumps(args)}})]


class Commands:
    def __init__(self, server, cwd):
        self.server = server
        self.cwd = cwd
        self.serial = 0

    def start(self, source, *args, cap=4096, timeout=20_000, input_stream=False,
              stream_output=True, overrides=None, identity=None):
        self.serial += 1
        request_id = 100_000 + self.serial
        process = identity or f"phase7b-{self.serial}"
        policy = overrides or {}
        self.server.send(dict(id=request_id, method="command/exec", params=dict(
            command=["python3", "-I", "-c", source, *map(str, args)], processId=process, cwd=str(self.cwd),
            streamStdoutStderr=stream_output, streamStdin=input_stream, outputBytesCap=cap, timeoutMs=timeout, **policy)))
        return request_id, process

    def script(self, name, *args, **options):
        return self.start((SCRIPTS / (name + ".py")).read_text(), *args, **options)

    def output(self, process):
        frame = self.server.until(lambda f: f.get("method") == "command/exec/outputDelta"
                                  and f["params"]["processId"] == process)
        value = frame["params"]
        return value["stream"], base64.b64decode(value["deltaBase64"]), value["capReached"]

    def finish(self, request):
        request_id, process = request
        streams = {"stdout": bytearray(), "stderr": bytearray()}
        truncated = set()
        while True:
            frame = self.server.until(lambda f: f.get("id") == request_id
                                      or (f.get("method") == "command/exec/outputDelta"
                                          and f["params"]["processId"] == process))
            if "id" in frame:
                assert "result" in frame, frame
                return frame["result"], bytes(streams["stdout"]), bytes(streams["stderr"]), truncated
            value = frame["params"]
            streams[value["stream"]].extend(base64.b64decode(value["deltaBase64"]))
            if value["capReached"]:
                truncated.add(value["stream"])

    def write(self, process, data=None, close=False):
        params = dict(processId=process, closeStdin=close)
        if data is not None:
            params["deltaBase64"] = base64.b64encode(data).decode()
        assert self.server.result("command/exec/write", **params) == {}

    def ready(self, request):
        assert self.output(request[1]) == ("stdout", b"R\n", False)


def publications(directory):
    # Codex may materialize mount points for its protected names in writable roots.
    protected = {".aws", ".codex", ".agents", ".git"}
    return {path for path in directory.iterdir() if path.name not in protected or not path.is_dir()}


def run(cli, fixture_parent, browser):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    with tempfile.TemporaryDirectory(dir=fixture_parent) as temporary, ThreadingHTTPServer(("127.0.0.1", 0), AttachmentModel) as model:
        root = Path(temporary).resolve()
        workspace, home, attachments = [root / name for name in ("workspace", "home", "attachments")]
        for path in (workspace, home, attachments):
            path.mkdir(mode=0o700)
        (home / "config.toml").write_text(f"""
model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "workspace-write"
sandbox_workspace_write.writable_roots = [{json.dumps(str(attachments))}]
sandbox_workspace_write.exclude_slash_tmp = true
sandbox_workspace_write.exclude_tmpdir_env_var = true
check_for_update_on_startup = false
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
[projects.{json.dumps(str(workspace))}]
trust_level = "trusted"
""")
        threading.Thread(target=model.serve_forever, daemon=True).start()
        with Server(cli, workspace, home) as server:
            command = Commands(server, workspace)
            req = command.script("probe", input_stream=True)
            stream, info, truncated = command.output(req[1])
            assert stream == "stdout" and not truncated and json.loads(info)["upload"], (stream, info)
            command.write(req[1], b"\x00\xff")
            command.write(req[1], close=True)
            assert command.finish(req)[0] == {"exitCode": 0, "stdout": "", "stderr": ""}
            req = command.start("import sys; sys.stdout.buffer.write(b'x'*16); sys.stderr.write('ok')", cap=16)
            result, out, err, caps = command.finish(req)
            assert result["exitCode"] == 0 and out == b"x" * 16 and err == b"ok"
            # Some servers mark equality as potentially capped because no EOF has been observed yet.
            print("Native stream cap at exact equality:", sorted(caps))
            result, out, err, caps = command.finish(command.start("print('x'*20)", cap=16))
            assert result["exitCode"] == 0 and len(out) == 16 and caps == {"stdout"}
            result, _, _, _ = command.finish(command.start("print('x'*20)", cap=16, stream_output=False))
            assert result["stdout"] == "x" * 16
            result, _, _, _ = command.finish(command.start("import time; time.sleep(10)", timeout=100))
            assert result["exitCode"] == 124, result
            req = command.start("import time; print('R', flush=True); time.sleep(10)")
            command.ready(req)
            assert server.result("command/exec/terminate", processId=req[1]) == {}
            assert command.finish(req)[0]["exitCode"] != 0

            payload = bytes(range(256)) * (LIMIT // 256)
            checksum = zlib.crc32(payload)
            req = command.script("upload", attachments, len(payload), "fixture.zip", input_stream=True, timeout=25_000)
            command.ready(req)
            for offset in range(0, len(payload), CHUNK):
                command.write(req[1], payload[offset:offset + CHUNK])
            command.write(req[1], checksum.to_bytes(4, "big"))
            command.write(req[1], close=True)
            result, receipt, _, caps = command.finish(req)
            assert result["exitCode"] == 0 and not caps
            info = json.loads(receipt)
            uploaded = attachments / info["name"]
            assert info["crc32"] == checksum and info["size"] == len(payload)
            assert uploaded.read_bytes() == payload
            result, _, stat, _ = command.finish(command.script("read", uploaded, "stat", 0, 0))
            assert result["exitCode"] == 0 and json.loads(stat)["size"] == len(payload)
            result, out, metadata, caps = command.finish(command.script("read", uploaded, "range", 7, 16))
            assert result["exitCode"] == 0 and not caps and out == payload[7:23] and not json.loads(metadata)["eof"]
            result, out, metadata, caps = command.finish(command.script("read", uploaded, "complete", 0, LIMIT, cap=LIMIT + 1))
            assert result["exitCode"] == 0 and not caps and out == payload and json.loads(metadata)["crc32"] == checksum
            link = root / "link"
            link.symlink_to(attachments)
            result, _, err, _ = command.finish(command.script("upload", link, 0, "bad", input_stream=True))
            assert result["exitCode"] == 1 and json.loads(err)["errno"] in (20, 40)
            denied = workspace / "owner-unreadable"
            denied.touch(mode=0)
            if os.getuid() != 0:
                result, _, err, _ = command.finish(command.script("read", denied, "range", 0, 8))
                assert result["exitCode"] == 1 and json.loads(err)["errno"] == 13

            blocked = root / "sandbox-write-probe"
            result, _, err, _ = command.finish(command.start(
                "import sys; open(sys.argv[1], 'xb').close()", blocked,
                overrides={"sandboxPolicy": {"type": "readOnly", "networkAccess": False}}))
            assert result["exitCode"] != 0 and not blocked.exists()
            assert b"Permission" in err or b"Read-only" in err, err

            assert Model.requests.empty(), "Standalone file operations must not call the model."
            thread = server.result("thread/start", cwd=str(workspace), historyMode="paginated")["thread"]["id"]
            reference = "Uploaded server file (path reference): " + json.dumps(str(uploaded))
            input_item = {"type": "text", "text": reference, "text_elements": []}
            AttachmentModel.attachment_path = uploaded
            Model.respond.set()
            server.result("turn/start", threadId=thread, input=[input_item])
            request = Model.requests.get(timeout=20)
            assert any(part.get("text") == reference for item in request["input"] for part in item.get("content", []))
            continuation = Model.requests.get(timeout=20)
            tool_output = next(item for item in continuation["input"] if item.get("type") == "function_call_output")
            assert "00010203" in json.dumps(tool_output), tool_output
            completed = server.until(lambda f: f.get("method") == "turn/completed")
            assert completed["params"]["turn"]["status"] == "completed"

            cancelled = command.script("upload", attachments, 100, "cancel.bin", input_stream=True)
            command.ready(cancelled)
            command.write(cancelled[1], b"partial")
            assert server.result("command/exec/terminate", processId=cancelled[1]) == {}
            assert command.finish(cancelled)[0]["exitCode"] != 0
            assert publications(attachments) == {uploaded}

            pending = command.script("upload", attachments, 100, "disconnect.bin", input_stream=True, timeout=20_000)
            command.ready(pending)
            command.write(pending[1], b"partial")
            marker = workspace / "disconnect-monitor"
            monitor = command.start(
                "import sys,time,pathlib; p=pathlib.Path(sys.argv[1]); p.write_text('started'); "
                "print('R', flush=True); time.sleep(2); p.write_text('ended')", marker)
            command.ready(monitor)
            with Server(cli, workspace, home, url=server.url) as other:
                assert "error" in other.call("command/exec/write", dict(processId=pending[1], closeStdin=True))
                peer = Commands(other, workspace)
                reused = peer.start("print('independent')", identity=pending[1])
                assert peer.finish(reused)[1] == b"independent\n"
                server.process.stdin.close()
                server.process.wait(timeout=5)
                deadline = time.monotonic() + 2.5
                while time.monotonic() < deadline:
                    assert marker.read_text() == "started"
                    time.sleep(0.05)
                assert server.native.poll() is None
                assert publications(attachments) == {uploaded}

        with Server(cli, workspace, home) as server:
            server.result("thread/resume", threadId=thread, excludeTurns=True)
            history = server.result("thread/turns/list", threadId=thread, itemsView="full")
            assert user_inputs(history) == [input_item]
            fork = server.result("thread/fork", threadId=thread, excludeTurns=True)["thread"]["id"]
            forked = server.result("thread/turns/list", threadId=fork, itemsView="full")
            assert user_inputs(forked) == [input_item]
            assert publications(attachments) == {uploaded} and uploaded.read_bytes() == payload
            if browser:
                (workspace / "space é.txt").write_text("hello from app server\n")
                subprocess.run(["node", str(Path(__file__).with_name("phase7-browser.mjs")), server.url,
                                thread, str(workspace), "", str(attachments)], check=True, timeout=45)
                browser_upload, = publications(attachments) - {uploaded}
                assert browser_upload.name.endswith("-browser-fixture.zip")
                assert browser_upload.read_bytes() == bytes([255, 0, 128, 123])
                print("Production Chrome verified native Phase 7B preview, download, upload and reload verification.")
        assert Model.requests.empty()
    print("Phase 7B native command, 10 MiB binary transfer, model reference, persistence and fork checks passed.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli")
    parser.add_argument("--fixture-parent", default=(tempfile.gettempdir()
                        if not Path(tempfile.gettempdir()).stat().st_mode & 0o022 else os.getcwd()),
                        help="Writable parent with trusted ancestors for disposable fixture files")
    parser.add_argument("--browser", action="store_true", help="Also verify the production build in Chrome")
    args = parser.parse_args()
    run(args.cli, args.fixture_parent, args.browser)
