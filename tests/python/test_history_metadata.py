"""Exercise the same concatenated Python source run by the browser."""
import copy
import json
import os
import signal
import sys
import time
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[2] / "src/history/scripts"
SOURCE = "\n".join((SCRIPTS / name).read_text(encoding="utf-8") for name in ("macos.py", "windows.py", "storage.py", "extract.py"))
MODULE = {"__name__": "history_metadata"}
exec(compile(SOURCE, "history_metadata.py", "exec"), MODULE)
OWNER = "00000000-0000-4000-a000-000000000001"
CHILD = "00000000-0000-4000-a000-000000000002"
TURN = "turn-1"
MS = 1795916535492


def event(kind, **data):
    return ("event_msg", {"type": kind, **data})


def lifecycle_records(model="model1", effort="none"):
    return [
        event("task_started", turn_id=TURN),
        ("turn_context", {"turn_id": TURN, "model": model, "effort": effort}),
        event("item_completed", thread_id=OWNER, turn_id=TURN, item={"type": "UserMessage", "id": "u"},
              started_at_ms=MS, completed_at_ms=MS),
        event("item_completed", thread_id=OWNER, turn_id=TURN, item={"type": "AgentMessage", "id": "a"},
              started_at_ms=MS + 1, completed_at_ms=MS + 2),
        event("task_complete", turn_id=TURN),
    ]


def rollout(home, owner=OWNER, archive=False):
    directory = home / ("archived_sessions" if archive else "sessions/2026/11/29")
    directory.mkdir(parents=True, exist_ok=True)
    return directory / f"rollout-2026-11-29T00-00-00-{owner}.jsonl"


def write(path, records, mode="paginated", owner=OWNER, fork=None, base=None, first=0):
    header = {"id": owner, "history_mode": mode, "cli_version": "0.171.0"}
    if fork:
        header["forked_from_id"] = fork
    if base:
        header["history_base"] = base
    encoded = []
    for ordinal, (kind, payload) in enumerate([("session_meta", header), *records], first):
        value = {"type": kind, "payload": payload}
        if mode == "paginated":
            value["ordinal"] = ordinal
        encoded.append(json.dumps(value).encode() + b"\n")
    path.write_bytes(b"".join(encoded))
    return [len(line) for line in encoded]


class HistoricalMetadata(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name).resolve() / "History 日本語"
        self.db = self.home / "alternate"
        self.db.mkdir(parents=True)
        self.path = rollout(self.home)
        self.request = {
            "threadId": OWNER, "rolloutPath": str(self.path), "codexHome": str(self.home),
            "mode": "paginated", "sqliteHome": str(self.db), "forkedFromId": None,
            "turns": [{"id": TURN, "items": {"a": "agentMessage", "u": "userMessage", "other": "agentMessage"}}],
        }

    def recover(self, *, source=SOURCE, **overrides):
        bootstrap = "import sys; exec(compile(sys.stdin.buffer.read(), '<fixture>', 'exec'))"
        result = subprocess.run([sys.executable, "-I", "-c", bootstrap, json.dumps(dict(self.request, **overrides))],
                                input=source.encode(), capture_output=True, check=True, timeout=12)
        self.assertEqual(result.stderr, b"")
        return json.loads(result.stdout)

    def recover_live(self, **overrides):
        result = self.recover(turns=[], inProgressTurnId=TURN, **overrides)
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["turns"], [])
        return result["inProgress"]

    def test_turn_attribution_without_text_responses_or_item_targets(self):
        records = lifecycle_records("plan-model", None)
        write(self.path, [*records[:2], records[-1]])
        turn = self.recover(turns=[{"id": TURN, "items": {}}])["turns"][0]
        self.assertEqual(turn["items"], [])
        self.assertEqual(turn["attribution"], {
            "model": {"status": "recorded", "value": "plan-model"},
            "effort": {"status": "unspecified"},
        })

    def test_interrupted_history_requires_the_matching_terminal_record(self):
        records = lifecycle_records("interrupted-model", "low")[:3]
        for event_turn in (TURN, "other-turn", None):
            write(self.path, [*records, event("turn_aborted", turn_id=event_turn)])
            turns = self.recover()["turns"]
            if event_turn == TURN:
                self.assertEqual(turns[0]["attribution"]["model"], {
                    "status": "recorded", "value": "interrupted-model",
                })
            else:
                self.assertEqual(turns, [])

    def test_model_switch_between_responses_keeps_independent_effort_and_response_evidence(self):
        records = lifecycle_records("first", "none")
        second = event("item_completed", thread_id=OWNER, turn_id=TURN, item={"type": "AgentMessage", "id": "other"},
                       started_at_ms=MS + 3, completed_at_ms=MS + 4)
        write(self.path, [*records[:-1], ("turn_context", {"turn_id": TURN, "model": "second", "effort": "none"}),
                          second, records[-1]])
        turn = self.recover()["turns"][0]
        self.assertEqual(turn["attribution"], {
            "model": {"status": "conflict"}, "effort": {"status": "recorded", "value": "none"},
        })
        responses = {item["id"]: item for item in turn["items"]}
        self.assertEqual(responses["a"]["model"], {"status": "recorded", "value": "first"})
        self.assertEqual(responses["other"]["model"], {"status": "recorded", "value": "second"})

    def test_live_turn_context_precedes_completion(self):
        for mode in ("paginated", "legacy"):
            write(self.path, lifecycle_records("gpt-6.2-astra", "high")[:2], mode=mode)
            self.assertEqual(self.recover_live(mode=mode), {
                "id": TURN, "model": {"status": "recorded", "value": "gpt-6.2-astra"},
                "effort": {"status": "recorded", "value": "high"},
            })

    def test_live_turn_requires_context_after_matching_start_and_no_terminal_record(self):
        start, context = lifecycle_records()[:2]
        wrong_context = ("turn_context", {**context[1], "turn_id": "other-turn"})
        other_start = event("task_started", turn_id="other-turn")
        for records in (
            [], [start], [context, start], [start, wrong_context],
            [other_start, context], [start, other_start, context],
            [start, context, event("task_complete", turn_id=TURN)],
            [start, context, event("turn_aborted", turn_id=TURN)],
            [start, context, event("turn_aborted")],
        ):
            write(self.path, records)
            self.assertIsNone(self.recover_live(), records)

    def test_live_turn_no_longer_returns_evidence_after_an_ambiguous_start_or_foreign_owner(self):
        start, context = lifecycle_records()[:2]
        start[1]["collaboration_mode_kind"] = "plan"
        foreign = ("token_usage_record", {"turn_id": TURN, "thread_id": CHILD})
        for later in (start, foreign):
            with self.subTest(later=later):
                write(self.path, [start, context])
                self.assertEqual(self.recover_live()["mode"]["value"], "plan")
                write(self.path, [start, context, later])
                self.assertIsNone(self.recover_live())

    def test_live_turn_validates_each_field_independently(self):
        for effort, expected in ((None, {"status": "unspecified"}),
                                 ("none", {"status": "recorded", "value": "none"}),
                                 ("invalid", {"status": "unavailable"})):
            records = lifecycle_records(effort=effort)[:2]
            records += [event("model_reroute", turn_id=TURN)]
            write(self.path, records)
            live = self.recover_live()
            self.assertEqual(live["model"], {"status": "conflict"})
            self.assertEqual(live["effort"], expected)
        start, context = lifecycle_records()[:2]
        write(self.path, [start, context, ("turn_context", {**context[1], "model": "second"})])
        self.assertEqual(self.recover_live()["model"], {"status": "conflict"})
        write(self.path, [start, ("turn_context", {"turn_id": TURN, "model": "valid"}),
                          event("model_reroute", turn_id="other-turn")])
        self.assertEqual(self.recover_live(), {
            "id": TURN, "model": {"status": "recorded", "value": "valid"}, "effort": {"status": "unavailable"},
        })

    def test_turn_mode_combines_only_explicit_same_turn_records(self):
        for start_mode, context_mode, expected in (
            ("plan", None, {"status": "recorded", "value": "plan"}),
            (None, "plan", {"status": "recorded", "value": "plan"}),
            ("default", "default", {"status": "recorded", "value": "default"}),
            ("plan", "default", {"status": "conflict"}),
            ("default", "plan", {"status": "conflict"}),
            ("unknown", "plan", {"status": "conflict"}),
            (None, None, None),
        ):
            with self.subTest(start=start_mode, context=context_mode):
                start = event("task_started", turn_id=TURN, collaboration_mode_kind=start_mode)
                context = ("turn_context", {"turn_id": TURN, "model": "model1", "effort": "low",
                                            "collaboration_mode": {"mode": context_mode}})
                other = ("turn_context", {"turn_id": "another-turn", "collaboration_mode": {"mode": "default"}})
                write(self.path, [start, other, context])
                live = self.recover_live()
                self.assertEqual(live.get("mode"), expected)
                self.assertEqual(live["model"]["value"], "model1")
                self.assertEqual(live["effort"]["value"], "low")
                write(self.path, [start, other, context, event("task_complete", turn_id=TURN)])
                self.assertEqual(self.recover()["turns"][0].get("mode"), expected)

    def test_start_only_mode_keeps_other_fields_unavailable_and_checks_owner(self):
        start = event("task_started", turn_id=TURN, collaboration_mode_kind="plan")
        for mode in ("paginated", "legacy"):
            write(self.path, [start], mode=mode)
            self.assertEqual(self.recover_live(mode=mode), {
                "id": TURN, "mode": {"status": "recorded", "value": "plan"},
                "model": {"status": "unavailable"}, "effort": {"status": "unavailable"},
            })
        write(self.path, [start, event("task_complete", turn_id=TURN)])
        saved = self.recover()["turns"][0]
        self.assertEqual(saved["mode"], {"status": "recorded", "value": "plan"})
        self.assertNotIn("attribution", saved)
        child = rollout(self.home, CHILD)
        write(child, [start], mode="legacy", owner=CHILD, fork=OWNER)
        self.assertIsNone(self.recover_live(mode="legacy", threadId=CHILD, forkedFromId=OWNER, rolloutPath=str(child)))

    def test_live_turn_never_reads_from_fork_sources(self):
        records = lifecycle_records()[:2]
        lengths = write(self.path, records)
        child = rollout(self.home, CHILD)
        base = dict(thread_id=OWNER, end_ordinal_exclusive=3, end_byte_offset=sum(lengths))
        args = dict(threadId=CHILD, forkedFromId=OWNER, rolloutPath=str(child))
        write(child, [], owner=CHILD, fork=OWNER, base=base, first=3)
        self.assertIsNone(self.recover_live(**args))
        self.path.unlink()
        write(child, records, owner=CHILD, fork=OWNER, base=base, first=3)
        self.assertEqual(self.recover_live(**args)["model"]["value"], "model1")
        write(child, records, mode="legacy", owner=CHILD, fork=OWNER)
        self.assertIsNone(self.recover_live(mode="legacy", **args))
        for owner in (OWNER, CHILD):
            owned = [*records, ("token_usage_record", {"turn_id": TURN, "thread_id": owner})]
            write(child, owned, mode="legacy", owner=CHILD, fork=OWNER)
            self.assertEqual(self.recover_live(mode="legacy", **args) is not None, owner == CHILD)

    def test_live_reader_reports_a_rollout_append_during_parsing(self):
        write(self.path, lifecycle_records()[:2])
        reader = MODULE["Reader"](dict(self.request, turns=[], inProgressTurnId=TURN))
        read_line = reader.line

        def append_after_context(*args):
            length, record = read_line(*args)
            if record and record["type"] == "turn_context":
                with self.path.open("ab") as stream:
                    stream.write(b"{")
            return length, record

        with patch.object(reader, "line", append_after_context):
            with self.assertRaisesRegex(MODULE["Unavailable"], "^changed$"):
                reader.read()

    def test_persisted_item_times_and_independent_fields(self):
        records = lifecycle_records()
        records.insert(3, ("turn_context", {"turn_id": TURN, "model": "other", "effort": "none"}))
        write(self.path, records)
        result = self.recover()
        items = {item["id"]: item for item in result["turns"][0]["items"]}
        self.assertEqual(items["u"]["timestamp"], MS)
        self.assertEqual(items["a"]["timestamp"], MS + 2)
        self.assertEqual(items["a"]["model"], {"status": "conflict"})
        self.assertEqual(items["a"]["effort"], {"status": "recorded", "value": "none"})
        self.assertNotIn("other", items)

    def test_missing_null_and_migrated_storage_time(self):
        for effort, status in ((None, "unspecified"), ("invalid", "unavailable")):
            records = lifecycle_records(effort=effort)
            records[3][1]["started_at_ms"] = None
            write(self.path, records)
            result = self.recover()
            message = next(item for item in result["turns"][0]["items"] if item["id"] == "a")
            self.assertIsNone(message["timestamp"])
            self.assertEqual(message["effort"], {"status": status})

    def test_legacy_turn_evidence_does_not_assert_synthetic_item_identity(self):
        records = [*lifecycle_records()[:2], event("agent_message"), event("task_complete", turn_id=TURN)]
        write(self.path, records, mode="legacy")
        row = self.recover(mode="legacy")["turns"][0]
        self.assertEqual(row["items"], [])
        self.assertEqual(row["singleResponse"]["effort"]["value"], "none")
        records.insert(-1, event("agent_message"))
        write(self.path, records, mode="legacy")
        self.assertNotIn("singleResponse", self.recover(mode="legacy")["turns"][0])

    def test_invalid_and_incomplete_records_fail_closed(self):
        for tail in (b"{", b"\xff\n", b"[]\n", b"x" * (MODULE["MAX_LINE"] + 1)):
            write(self.path, lifecycle_records())
            with self.path.open("ab") as stream:
                stream.write(tail)
            self.assertIn(self.recover()["status"], ("invalid", "limit"))

    def test_rejects_duplicate_evidence_and_nonstandard_json(self):
        for before, after in (
            (b'"model": "model1"', b'"model": "other", "model": "model1"'),
            (b'"ordinal": 2', b'"ordinal": 99, "ordinal": 2'),
            (b'"model": "model1"', b'"model": "model1", "unrecognized": NaN'),
        ):
            write(self.path, lifecycle_records())
            contents = self.path.read_bytes()
            self.assertIn(before, contents)
            self.path.write_bytes(contents.replace(before, after, 1))
            result = self.recover()
            self.assertEqual(result["status"], "invalid")
            self.assertNotIn("turns", result)

    def test_unsafe_files_and_wrong_owners(self):
        archive = rollout(self.home, archive=True)
        write(archive, lifecycle_records())
        if sys.platform != "win32":
            self.path.symlink_to(archive)
            self.assertNotEqual(self.recover()["status"], "ok")
            self.path.unlink()
        self.assertNotEqual(self.recover(rolloutPath=str(self.db / self.path.name))["status"], "ok")
        write(self.path, lifecycle_records(), owner=CHILD)
        self.assertEqual(self.recover()["status"], "source")
        records = lifecycle_records()
        records[3][1]["thread_id"] = CHILD
        write(self.path, records)
        self.assertEqual(self.recover()["turns"], [])

    def test_readonly_sqlite_wal_and_stale_projection(self):
        parts = MODULE["path_parts"](str(self.db))
        lengths = write(self.path, lifecycle_records())
        path = self.db / "thread_history_1.sqlite"
        with sqlite3.connect(path) as conn:
            self.addCleanup(conn.close)
            conn.executescript("""
                PRAGMA journal_mode=WAL;
                PRAGMA wal_autocheckpoint=0;
                CREATE TABLE thread_turns(thread_id, turn_id, status, rollout_ordinal,
                    rollout_byte_offset, rollout_end_ordinal, rollout_end_byte_offset);
                CREATE TABLE thread_history_projection_state(thread_id, next_rollout_byte_offset, next_rollout_ordinal);
            """)
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            main_before = path.read_bytes()
            total = sum(lengths)
            conn.execute("INSERT INTO thread_turns VALUES (?, ?, 'completed', 1, ?, 5, ?)", (OWNER, TURN, lengths[0], total))
            conn.execute("INSERT INTO thread_history_projection_state VALUES (?, ?, 6)", (OWNER, total))
            conn.commit()
            self.assertEqual(path.read_bytes(), main_before)
            self.assertGreater(path.with_name(path.name + "-wal").stat().st_size, 0)
            baseline = {p.name: p.read_bytes() for p in self.db.iterdir() if not p.name.endswith("-shm")}
            direct = self.recover()
            self.assertTrue(direct["indexUsed"])
            link = self.home / "SQLite link"
            if sys.platform == "win32":
                subprocess.run([os.environ["ComSpec"], "/d", "/c", "mklink", "/j", str(link), str(self.db)],
                               check=True, capture_output=True)
                self.addCleanup(link.rmdir)
            else:
                link.symlink_to(self.db, target_is_directory=True)
            self.assertEqual(self.recover(sqliteHome=str(link)), direct)
            fallback = self.recover(sqliteHome=str(path / "missing"))
            self.assertFalse(fallback["indexUsed"])
            self.assertEqual(fallback["turns"], direct["turns"])
            self.assertEqual(self.recover(turns=[{"id": "' OR 1=1", "items": {"a": "agentMessage"}}])["turns"], [])
            self.assertEqual({p.name: p.read_bytes() for p in self.db.iterdir() if not p.name.endswith("-shm")}, baseline)
            linked_parts = MODULE["sqlite_home"](str(self.home), str(link))
            with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
                with MODULE["database"](linked_parts, path.name, MODULE["HISTORY_SCHEMA"]) as reader:
                    with self.assertRaises(sqlite3.OperationalError):
                        reader.execute("DELETE FROM thread_turns")
                connect.assert_called_once_with(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.2)
            conn.execute("UPDATE thread_history_projection_state SET next_rollout_byte_offset = 1")
            conn.commit()
            result = self.recover()
            self.assertFalse(result["indexUsed"])
            self.assertTrue(result["turns"])
            conn.execute("DROP TABLE thread_turns")
            conn.commit()
            self.assertIsNone(MODULE["optional_db"](MODULE["history_index"], parts, OWNER, [TURN]))

    def test_locked_sqlite_falls_back_to_durable_rollout(self):
        write(self.path, lifecycle_records())
        with sqlite3.connect(self.db / "thread_history_1.sqlite") as conn:
            self.addCleanup(conn.close)
            conn.execute("BEGIN EXCLUSIVE")
            self.assertFalse(self.recover()["indexUsed"])
            self.assertTrue(self.recover()["turns"])
            conn.rollback()

    def test_archived_lineage_exact_cutoffs_and_cycles(self):
        archive = rollout(self.home, archive=True)
        records = lifecycle_records()
        records[0][1]["collaboration_mode_kind"] = "plan"
        lengths = write(archive, records)
        child = rollout(self.home, CHILD)
        bookmark = {"thread_id": OWNER, "end_ordinal_exclusive": 6, "end_byte_offset": sum(lengths)}
        args = {"threadId": CHILD, "forkedFromId": OWNER, "rolloutPath": str(child)}
        write(child, [], owner=CHILD, fork=OWNER, base=bookmark, first=6)
        item = self.recover(**args)["turns"][0]
        self.assertTrue(item["inherited"])
        self.assertEqual(item["ownerId"], OWNER)
        self.assertEqual(item["mode"], {"status": "recorded", "value": "plan"})
        write(child, [], owner=CHILD, fork=OWNER, base=dict(bookmark, end_byte_offset=sum(lengths) - 1), first=6)
        self.assertEqual(self.recover(**args)["status"], "lineage")
        write(child, [], owner=CHILD, fork=OWNER, base=dict(bookmark, thread_id=CHILD), first=6)
        self.assertEqual(self.recover(**args)["status"], "lineage")
        archive.unlink()
        own_records = lifecycle_records()
        for _, payload in own_records:
            payload["turn_id"] = "child-turn"
            if "thread_id" in payload:
                payload["thread_id"] = CHILD
        write(child, own_records, owner=CHILD, fork=OWNER, base=bookmark, first=6)
        result = self.recover(**args, turns=[
            *self.request["turns"], {"id": "child-turn", "items": {"a": "agentMessage"}}
        ])
        self.assertEqual(result["status"], "ok")
        self.assertTrue(result["incompleteLineage"])
        self.assertEqual([turn["id"] for turn in result["turns"]], ["child-turn"])
        self.assertEqual(result["turns"][0]["ownerId"], CHILD)
        self.assertEqual(result["turns"][0]["items"][0]["model"]["value"], "model1")

    @unittest.skipUnless(shutil.which("zstd"), "zstd is unavailable")
    def test_compression_preserves_logical_offsets_and_rejects_corruption(self):
        records = lifecycle_records()
        records[1][1]["collaboration_mode"] = {"mode": "plan"}
        write(self.path, records)
        compressed = self.path.with_suffix(".jsonl.zst")
        compressed.write_bytes(subprocess.check_output(["zstd", "-qc", str(self.path)]))
        self.path.unlink()
        good = compressed.read_bytes()
        self.assertEqual(self.recover()["turns"][0]["mode"], {"status": "recorded", "value": "plan"})
        self.assertEqual(next(item for item in self.recover()["turns"][0]["items"] if item["id"] == "a")["effort"]["value"], "none")
        request = copy.deepcopy(self.request)
        with patch.dict(MODULE, {"find_zstd": lambda: None}):
            with self.assertRaisesRegex(MODULE["Unavailable"], "zstd"):
                MODULE["Reader"](request).read()
        compressed.write_bytes(good[:-1])
        self.assertNotEqual(self.recover()["status"], "ok")
        compressed.write_bytes(good)
        self.assertEqual(compressed.read_bytes(), good)

    @unittest.skipUnless(shutil.which("zstd"), "zstd is unavailable")
    def test_compressed_ancestor_cutoff_can_end_after_its_header(self):
        root = write(self.path, lifecycle_records())
        middle = rollout(self.home, CHILD)
        end = {"thread_id": OWNER, "end_ordinal_exclusive": 6, "end_byte_offset": sum(root)}
        middle_span = write(middle, [], owner=CHILD, fork=OWNER, base=end, first=6)
        middle.with_suffix(".jsonl.zst").write_bytes(subprocess.check_output(["zstd", "-qc", str(middle)]))
        middle.unlink()
        leaf_id = "00000000-0000-4000-a000-000000000003"
        leaf = rollout(self.home, leaf_id)
        end = {"thread_id": CHILD, "end_ordinal_exclusive": 7, "end_byte_offset": sum(middle_span)}
        write(leaf, [], owner=leaf_id, fork=CHILD, base=end, first=7)
        result = self.recover(threadId=leaf_id, forkedFromId=CHILD, rolloutPath=str(leaf))
        self.assertEqual(result["turns"][0]["ownerId"], OWNER)
        request = dict(self.request, threadId=leaf_id, forkedFromId=CHILD, rolloutPath=str(leaf))
        with patch.dict(MODULE, {"find_zstd": lambda: None}):
            partial = MODULE["Reader"](request).read()
        self.assertTrue(partial["incompleteLineage"])
        self.assertEqual(partial["turns"], [])

    def test_read_budget(self):
        write(self.path, lifecycle_records())
        with patch.dict(MODULE, {"MAX_BYTES": 128}):
            with self.assertRaisesRegex(MODULE["Unavailable"], "limit"):
                MODULE["Reader"](self.request).read()

    @unittest.skipUnless(shutil.which("zstd"), "zstd is unavailable")
    def test_compressed_rollout_respects_the_logical_read_budget(self):
        records = [*lifecycle_records(), event("note", text="x" * 8192)]
        write(self.path, records)
        compressed = self.path.with_suffix(".jsonl.zst")
        compressed.write_bytes(subprocess.check_output(["zstd", "-qc", str(self.path)]))
        self.path.unlink()
        small_budget = SOURCE.replace('if __name__ == "__main__":', 'MAX_BYTES = 2048\nif __name__ == "__main__":')
        self.assertEqual(self.recover(source=small_budget)["status"], "limit")


    def test_rollout_uses_plain_history_without_sqlite_or_zstd(self):
        write(self.path, lifecycle_records("plain", "high"))
        with patch.dict(MODULE, {"sqlite3": None, "find_zstd": lambda: None}):
            result = MODULE["Reader"](self.request).read()
        self.assertFalse(result["indexUsed"])
        self.assertEqual(result["turns"][0]["attribution"]["model"]["value"], "plain")

    def test_rollout_deadline_discards_metadata(self):
        write(self.path, lifecycle_records())
        with self.assertRaisesRegex(MODULE["Unavailable"], "limit"):
            MODULE["Reader"](self.request, time.monotonic() - 1).read()

    def test_rollout_replacement_discards_already_read_metadata(self):
        write(self.path, lifecycle_records())
        reader = MODULE["Reader"](self.request)
        read_segment = reader.segment

        def replace_after_read(*args):
            read_segment(*args)
            self.path.rename(self.path.with_suffix(".retired"))
            write(self.path, lifecycle_records("replacement"))

        with patch.object(reader, "segment", replace_after_read):
            with self.assertRaisesRegex(MODULE["Unavailable"], "changed"):
                reader.read()

    def test_decoder_is_reaped_on_timeout_and_cancellation(self):
        compressed = self.path.with_suffix(".jsonl.zst")
        compressed.write_bytes(bytes.fromhex("28b52ffd"))
        request = json.dumps(dict(self.request, rolloutPath=str(compressed)))
        fixture = """
real_popen = subprocess.Popen
def slow_decoder(command, **options):
    process = real_popen([sys.executable, "-c", "import time; time.sleep(30)"], **options)
    print(process.pid, flush=True)
    return process
subprocess.Popen = slow_decoder
find_zstd = lambda: "mock"
"""
        for cancel in (True, False):
            with self.subTest(cancel=cancel):
                deadline = "" if cancel else "Reader = lambda req, real=Reader: real(req, time.monotonic() + 0.5)"
                bootstrap = "import sys; exec(compile(sys.stdin.buffer.read(), '<fixture>', 'exec'))"
                script = SOURCE.replace('if __name__ == "__main__":\n    main()', fixture + deadline + "\nmain()")
                with subprocess.Popen([sys.executable, "-I", "-c", bootstrap, request], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8") as helper:
                    helper.stdin.write(script)
                    helper.stdin.close()
                    helper.stdin = None
                    pid = int(helper.stdout.readline())
                    if sys.platform == "win32":
                        api = MODULE["windows_api"]
                        kernel, handle, dword, win = (MODULE[key] for key in ("kernel", "handle", "dword", "win"))
                        open_process = api(kernel, "OpenProcess", handle, dword, win.BOOL, dword)
                        wait = api(kernel, "WaitForSingleObject", dword, handle, dword)
                        child = open_process(0x00100000, False, pid)  # SYNCHRONIZE
                        self.assertTrue(child)
                        self.addCleanup(MODULE["close_handle"], child)
                        if cancel:
                            helper.kill()
                    elif cancel:
                        helper.send_signal(signal.SIGTERM)
                    output, stderr = helper.communicate(timeout=5)
                    self.assertEqual(stderr, "")
                    if not (cancel and sys.platform == "win32"):
                        self.assertEqual(json.loads(output)["status"], "limit")
                    if sys.platform == "win32":
                        self.assertEqual(wait(child, 1000), 0)  # WAIT_OBJECT_0
                    else:
                        with self.assertRaises(ProcessLookupError):
                            MODULE["os"].kill(pid, 0)
