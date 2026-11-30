"""Verify pinned native provider discovery, history and actual fixture routing."""
import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import queue
import subprocess
import tempfile
import threading

from phase7 import Model, Server


def catalog_model(slug, label, effort, priority):
    return {
        "slug": slug, "display_name": label, "description": label,
        "default_reasoning_level": effort,
        "supported_reasoning_levels": [{"effort": effort, "description": effort}],
        "shell_type": "shell_command", "visibility": "list",
        "minimal_client_version": [0, 1, 0], "supported_in_api": True,
        "priority": priority, "support_verbosity": False,
        "truncation_policy": {"mode": "bytes", "limit": 10000},
        "supports_image_detail_original": False, "context_window": 32000,
        "experimental_supported_tools": [], "base_instructions": "Fixture instructions.",
    }


def fixture(provider, effort):
    class Handler(Model):
        requests = queue.Queue()
        respond = threading.Event()

        def do_GET(self):
            assert self.path.startswith("/v1/models"), self.path
            assert self.headers.get("Authorization") == f"Bearer test-{provider}"
            body = json.dumps({"models": [
                catalog_model("shared", f"Shared on {provider}", effort, 0),
                catalog_model(f"only-{provider}", provider, effort, 1),
            ]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            assert self.path.startswith("/v1/responses"), self.path
            assert self.headers.get("Authorization") == f"Bearer test-{provider}"
            super().do_POST()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    config = f"""
[model_providers.{provider}]
name = "Fixture gateway"
base_url = "http://127.0.0.1:{server.server_port}/v1"
model_catalog_url = "http://127.0.0.1:{server.server_port}/v1/models"
experimental_bearer_token = "test-{provider}"
"""
    return server, Handler, config


def list_models(server, provider):
    models = []
    cursor = None
    while True:
        page = server.result("model/list", modelProvider=provider, cursor=cursor, limit=1)
        models.extend(page["data"])
        cursor = page["nextCursor"]
        if cursor is None:
            return models


def start(server, work, provider, effort):
    result = server.result("thread/start", cwd=str(work), modelProvider=provider,
                           model="shared", config={"model_reasoning_effort": effort},
                           historyMode="paginated")
    assert result["model"] == "shared", result
    assert result["reasoningEffort"] == effort, result
    assert result["modelProvider"] == result["thread"]["modelProvider"] == provider, result
    return result["thread"]["id"]


def send(server, thread_id, text, **settings):
    server.result("turn/start", threadId=thread_id, input=[{"type": "text", "text": text}], **settings)


def expect_route(requests, effort, text):
    body = requests.get(timeout=20)
    assert body["model"] == "shared", body["model"]
    assert body["reasoning"]["effort"] == effort, body.get("reasoning")
    assert any(part.get("text") == text for item in body["input"] if item.get("role") == "user"
               for part in item.get("content", [])), text


def completed(server, thread_ids):
    remaining = set(thread_ids)
    while remaining:
        event = server.until(lambda frame: frame.get("method") == "turn/completed"
                             and frame["params"]["threadId"] in remaining)
        assert event["params"]["turn"]["status"] == "completed", event
        remaining.remove(event["params"]["threadId"])


def main(cli, browser):
    assert subprocess.check_output([cli, "--version"], text=True).strip() == "codex-cli 0.171.0"
    alpha, alpha_model, alpha_config = fixture("alpha", "low")
    beta, beta_model, beta_config = fixture("beta", "high")
    try:
        with tempfile.TemporaryDirectory(prefix="webui-multi-provider-") as path:
            home = Path(path) / "home"
            work = Path(path) / "work"
            home.mkdir()
            work.mkdir()
            config = home / "config.toml"
            common = 'model = "shared"\napproval_policy = "never"\nsandbox_mode = "read-only"\n'
            config.write_text(common + 'model_provider = "alpha"\n' + alpha_config + beta_config)
            with Server(cli, work, home) as server:
                listing = server.result("modelProvider/list")
                assert listing["defaultProviderId"] == "alpha" and listing["canChangeDefault"], listing
                assert {"alpha", "beta"} <= {entry["id"] for entry in listing["data"]}, listing
                assert "test-alpha" not in json.dumps(listing) and "test-beta" not in json.dumps(listing)
                for provider, effort in (("alpha", "low"), ("beta", "high")):
                    models = list_models(server, provider)
                    assert [model["model"] for model in models] == ["shared", f"only-{provider}"], models
                    assert models[0]["defaultReasoningEffort"] == effort, models
                a = start(server, work, "alpha", "low")
                b = start(server, work, "beta", "high")
                assert server.result("modelProvider/list")["defaultProviderId"] == "alpha"
                send(server, a, "alpha first")
                send(server, b, "beta first")
                expect_route(alpha_model.requests, "low", "alpha first")
                expect_route(beta_model.requests, "high", "beta first")
                write = server.result("modelProvider/default/set", providerId="beta")
                assert write["status"] == "ok", write
                assert server.result("modelProvider/list")["defaultProviderId"] == "beta"
                assert server.result("model/list", limit=1)["data"][0]["displayName"] == "Shared on beta"
                default_thread = server.result("thread/start", cwd=str(work))
                assert default_thread["modelProvider"] == default_thread["thread"]["modelProvider"] == "beta"
                alpha_model.respond.set()
                beta_model.respond.set()
                completed(server, [a, b])
                send(server, a, "alpha after default", model="shared", effort="low")
                expect_route(alpha_model.requests, "low", "alpha after default")
                completed(server, [a])
                fork = server.result("thread/fork", threadId=a, modelProvider="alpha", excludeTurns=True)
                assert fork["modelProvider"] == fork["thread"]["modelProvider"] == "alpha", fork
            with Server(cli, work, home) as server:
                for id_, provider in ((a, "alpha"), (b, "beta")):
                    resumed = server.result("thread/resume", threadId=id_, excludeTurns=True)
                    assert resumed["modelProvider"] == resumed["thread"]["modelProvider"] == provider
                send(server, a, "alpha after restart")
                expect_route(alpha_model.requests, "low", "alpha after restart")
                completed(server, [a])
                if browser:
                    subprocess.run(["node", str(Path(__file__).with_name("multi-provider-browser.mjs")),
                                    server.url, str(work), str(alpha.server_port), str(beta.server_port)],
                                   check=True, timeout=60)
                    expect_route(alpha_model.requests, "low", "Chrome alpha")
                    expect_route(beta_model.requests, "high", "Chrome beta")
                    print("Production Chrome verified provider details, default changes and actual routing.")
            with Server(cli, work, home, config_overrides=("-c", 'model_provider="beta"')) as server:
                providers = server.result("modelProvider/list")
                assert providers["defaultProviderId"] == "beta" and not providers["canChangeDefault"], providers
                write = server.result("modelProvider/default/set", providerId="alpha")
                assert write["status"] == "okOverridden", write
                assert server.result("modelProvider/list")["defaultProviderId"] == "beta"
            config.write_text(common + 'model_provider = "beta"\n' + beta_config)
            with Server(cli, work, home) as server:
                failure = server.call("thread/resume", {"threadId": a})
                assert failure["error"]["data"]["type"] == "modelProviderNotConfigured", failure
                thread = server.result("thread/read", threadId=a)["thread"]
                assert thread["modelProvider"] == "alpha", thread
                turns = server.result("thread/turns/list", threadId=a, itemsView="summary")
                assert len(turns["data"]) == 3, turns
                assert alpha_model.requests.empty() and beta_model.requests.empty()
    finally:
        for server in (alpha, beta):
            server.shutdown()
            server.server_close()
    print("Native routing, isolated catalogs, default changes, forks, restart, and read-only admission verified.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("codex", help="absolute path to Codex CLI 0.171.0")
    parser.add_argument("--browser", action="store_true", help="Also verify the production build in Chrome")
    args = parser.parse_args()
    main(args.codex, args.browser)
