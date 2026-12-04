"""Extract only exact historical metadata from a bounded native history snapshot."""

UUID_RE = re.compile(UUID)
EFFORTS = {"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"}
MODES = {"default", "plan"}
MISSING = object()
MAX_TURNS = 25
MAX_ITEMS = 160
MAX_DEPTH = 8


def bounded_id(value, size=256):
    return isinstance(value, str) and 0 < len(value.encode()) <= size and all(ord(c) >= 32 and ord(c) != 127 for c in value)


def positive(value):
    return type(value) is int and 0 < value <= 2**53 - 1


def unique_object(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise Unavailable("invalid")
        obj[key] = value
    return obj


def invalid_constant(_value):
    raise Unavailable("invalid")


class Reader:
    def __init__(self, request, deadline=None):
        self.deadline = time.monotonic() + 8 if deadline is None else deadline
        self.home = path_parts(request["codexHome"])
        self.path = path_parts(request["rolloutPath"])
        self.thread = request["threadId"]
        self.mode = request["mode"]
        self.fork = request["forkedFromId"]
        if (self.mode not in ("legacy", "paginated") or not UUID_RE.fullmatch(self.thread)
                or (self.fork is not None and not UUID_RE.fullmatch(self.fork))):
            raise Unavailable("source")
        self.live_turn = request.get("inProgressTurnId")
        self.sqlite_home = None
        if self.mode == "paginated" and self.live_turn is None:
            try:
                self.sqlite_home = sqlite_home(request["codexHome"], request.get("sqliteHome"))
            except (OSError, Unavailable):
                pass
        self.requested = {}
        self.live = None
        turns = request["turns"]
        if not isinstance(turns, list):
            raise Unavailable("invalid")
        if self.live_turn is not None:
            if not bounded_id(self.live_turn) or turns:
                raise Unavailable("invalid")
        elif not 0 < len(turns) <= MAX_TURNS:
            raise Unavailable("limit")
        count = 0
        for entry in turns:
            turn, items = entry["id"], entry["items"]
            if not bounded_id(turn) or turn in self.requested or not isinstance(items, dict):
                raise Unavailable("invalid")
            if any(not bounded_id(i) or t not in ("userMessage", "agentMessage") for i, t in items.items()):
                raise Unavailable("invalid")
            count += len(items)
            self.requested[turn] = items
        if count > MAX_ITEMS:
            raise Unavailable("limit")
        self.remaining = MAX_BYTES
        self.snapshots = []
        self.projections = []
        self.seen = set()
        self.results = {}
        self.blocked = set()
        self.used_index = False
        self.incomplete_lineage = False

    def line(self, stream, decode=True):
        check_deadline(self.deadline)
        limit = min(self.remaining, MAX_LINE)
        raw = stream.readline(limit + 1)
        if not raw:
            return 0, None
        if len(raw) > limit:
            raise Unavailable("limit")
        self.remaining -= len(raw)
        if not raw.endswith(b"\n"):
            raise Unavailable("invalid")
        record = (json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object, parse_constant=invalid_constant)
                  if decode else None)
        if decode and (not isinstance(record, dict) or not isinstance(record.get("payload"), dict)
                       or not isinstance(record.get("type"), str)):
            raise Unavailable("invalid")
        return len(raw), record

    def read(self):
        rollout_ids(self.home, self.path, self.mode)
        try:
            source_stat(self.path)
        except FileNotFoundError:
            plain, compressed = representations(self.path)
            self.path = plain if self.path == compressed else compressed
        if self.live_turn is not None:
            try:
                snapshot = source_stat(self.path)
            except FileNotFoundError:
                raise Unavailable("changed")
            try:
                self.segment(self.path, None)
            finally:
                # A partial line can be an append in flight. Classify it as
                # a changed snapshot if the source changed while parsing.
                try:
                    unchanged = source_stat(self.path) == snapshot
                except FileNotFoundError:
                    unchanged = False
                if not unchanged:
                    raise Unavailable("changed")
        else:
            self.segment(self.path, None)
        for parts, snapshot in self.snapshots:
            try:
                if source_stat(parts) != snapshot:
                    raise Unavailable("changed")
            except FileNotFoundError:
                raise Unavailable("changed")
        check_deadline(self.deadline)
        digest = hashlib.sha256(repr((self.snapshots, self.projections, self.incomplete_lineage)).encode()).hexdigest()
        result = {"source": digest, "indexUsed": self.used_index, "incompleteLineage": self.incomplete_lineage,
                  "turns": list(self.results.values())}
        if self.live_turn is not None:
            result["inProgress"] = self.live
        return result

    def segment(self, parts, cutoff, floor=0):
        name_owner, physical = rollout_ids(self.home, parts, self.mode)
        physical = physical or self.thread
        if physical in self.seen or len(self.seen) >= MAX_DEPTH:
            raise Unavailable("lineage")
        self.seen.add(physical)
        snapshot = source_stat(parts)
        with rollout_stream(parts, snapshot, self.deadline) as stream:
            offset, head = self.line(stream)
            if not head or head["type"] != "session_meta":
                raise Unavailable("source")
            meta = head["payload"]
            owner = meta.get("id")
            if (owner != (name_owner or self.thread) or (cutoff is None and owner != self.thread)
                    or meta.get("history_mode", "legacy") != self.mode
                    or (cutoff is None and meta.get("forked_from_id") != self.fork)):
                raise Unavailable("source")
            if cutoff and (cutoff[0] != physical or self.mode != "paginated"):
                raise Unavailable("lineage")

            base = meta.get("history_base")
            expected = 0
            hide_before = floor
            if self.mode == "paginated":
                if base is not None:
                    if (not isinstance(base, dict) or not isinstance(base.get("thread_id"), str)
                            or not UUID_RE.fullmatch(base["thread_id"])
                            or not positive(base.get("end_ordinal_exclusive"))
                            or not positive(base.get("end_byte_offset"))):
                        raise Unavailable("lineage")
                    base = (base["thread_id"], base["end_ordinal_exclusive"], base["end_byte_offset"])
                    expected = base[1]
                    if physical == owner and not meta.get("forked_from_id"):
                        raise Unavailable("lineage")
                if type(head.get("ordinal")) is not int or head["ordinal"] != expected:
                    raise Unavailable("lineage")
                if cutoff and (cutoff[1] <= expected or cutoff[2] < offset):
                    raise Unavailable("lineage")
                # Projected history on these threads starts after inherited
                # model context. Never attribute a parent item across this boundary.
                subagent_start = meta.get("subagent_history_start_ordinal")
                if subagent_start is not None:
                    if not positive(subagent_start):
                        raise Unavailable("lineage")
                    hide_before = max(hide_before, subagent_start)
                if meta.get("attached_thread"):
                    boundary = meta.get("forked_from_ordinal_exclusive")
                    if boundary is None and base and (physical == owner or base[0] == meta.get("forked_from_id")):
                        boundary = base[1]
                    if not positive(boundary):
                        raise Unavailable("lineage")
                    hide_before = max(hide_before, boundary + 1)
            elif base is not None or meta.get("attached_thread") or meta.get("parent_thread_id"):
                raise Unavailable("lineage")

            if self.live_turn is not None:
                self.scan_live(stream, expected + 1, hide_before, owner)
                self.snapshots.append((parts, snapshot))
                return

            rows = {}
            index = None
            if self.mode == "paginated" and self.sqlite_home is not None:
                index = optional_db(history_index, self.sqlite_home, physical, self.requested)
                self.projections.append((physical, index[0] if index else None))
            # Native turns are bounded by lifecycle records. For a fresh pinned
            # plain projection, verify the exact byte/ordinal range before using
            # it. A missing, migrated or stale row falls back to scanning.
            indexed = (index and not cutoff and not parts[-1].endswith(".zst")
                       and meta.get("cli_version") == "0.171.0" and not hide_before)
            if indexed:
                rows = self.index_ranges(stream, index, offset, expected + 1, snapshot[2], owner)
            if rows is not None and indexed:
                self.used_index = True
            else:
                if indexed:
                    stream.seek(offset)
                rows = self.scan(stream, offset, expected + 1, cutoff, hide_before, index, parts[-1].endswith(".zst"), owner)
        self.snapshots.append((parts, snapshot))
        for turn, evidence in rows.items():
            result = evidence.finish(turn, self.requested[turn], owner, self.thread, self.mode, meta.get("forked_from_id"))
            if turn in self.results or turn in self.blocked:
                self.results.pop(turn, None)
                self.blocked.add(turn)
            elif result is not None:
                self.results[turn] = result
            else:
                self.blocked.add(turn)
        if base and base[1] > hide_before:
            indexed_path = (optional_db(state_path, self.sqlite_home, base[0])
                            if self.sqlite_home is not None else None)
            try:
                self.segment(ancestor_path(self.home, base[0], indexed_path, self.deadline), base, hide_before)
            except (FileNotFoundError, PermissionError):
                # Native paginated history gives completed newer segments
                # precedence over older ones. Preserve their exact evidence.
                self.incomplete_lineage = True
            except Unavailable as error:
                if error.args != ("zstd",):
                    raise
                self.incomplete_lineage = True

    def scan_live(self, stream, ordinal, hide_before, owner):
        turn = self.live_turn
        evidence = Evidence()
        active = False
        while True:
            _, record = self.line(stream)
            if record is None:
                break
            if self.mode == "paginated":
                if type(record.get("ordinal")) is not int or record["ordinal"] != ordinal:
                    raise Unavailable("lineage")
                ordinal += 1
                if ordinal <= hide_before:
                    continue
            payload = record["payload"]
            kind = record["type"]
            event = payload.get("type") if kind == "event_msg" else None
            exact = payload.get("turn_id") == turn
            if event == "thread_rolled_back":
                raise Unavailable("invalid")
            if kind == "session_meta":
                if self.mode != "legacy" or not isinstance(payload.get("id"), str) or not UUID_RE.fullmatch(payload["id"]):
                    raise Unavailable("source")
                evidence.copied = True
                active = False
            if event == "task_started":
                if not bounded_id(payload.get("turn_id")):
                    raise Unavailable("invalid")
                active = exact
                if exact:
                    evidence.observe(record, turn, {}, owner)
            elif event in ("task_complete", "turn_aborted") and (exact or (active and payload.get("turn_id") is None)):
                evidence.complete = True
                active = False
            elif active and (exact or (event == "model_reroute" and "turn_id" not in payload)):
                evidence.observe(record, turn, {}, owner)
        mode = evidence.mode_field()
        if (active and (evidence.context or mode) and not evidence.complete and not evidence.ambiguous
                and evidence.owners in (set(), {owner})
                and (self.mode != "legacy" or not (self.fork or evidence.copied) or evidence.owners == {owner})):
            self.live = {"id": turn, "model": evidence.model_field(), "effort": field(evidence.effort, effort=True)}
            if mode:
                self.live["mode"] = mode

    def index_ranges(self, stream, index, header_end, first, size, owner):
        projection, positions, previous = index
        if (not projection or projection[0] != size or not positive(projection[1])
                or set(positions) != self.requested.keys()):
            return None
        rows = {}
        for turn, (start, ordinal, end, terminal) in positions.items():
            if not (header_end <= start < end <= size and first <= ordinal <= terminal < projection[1]
                    and terminal - ordinal < end - start):
                return None
            gap_start, gap_ordinal = previous.get(turn, (header_end, first))
            if not (header_end <= gap_start <= start and first <= gap_ordinal <= ordinal
                    and ordinal - gap_ordinal <= start - gap_start):
                return None
            stream.seek(gap_start - 1)
            if stream.read(1) != b"\n":
                return None
            position = gap_start
            evidence = Evidence()
            for number in range(gap_ordinal, terminal + 1):
                length, record = self.line(stream)
                position += length
                if not record or type(record.get("ordinal")) is not int or record["ordinal"] != number or position > end:
                    return None
                payload = record["payload"]
                if number == ordinal and (position - length != start or not lifecycle(record, "task_started", turn)):
                    return None
                if number < ordinal and position > start:
                    return None
                if number == terminal and not terminal_lifecycle(record, turn):
                    return None
                if number >= ordinal and record["type"] == "turn_context" and payload.get("turn_id") != turn:
                    return None
                if number >= ordinal or payload.get("turn_id") == turn:
                    evidence.observe(record, turn, self.requested[turn], owner)
            if position != end or not evidence.complete or not evidence.context or evidence.migrated:
                # The migration canonicalizer can place execution context
                # before a synthesized task start. Inspect the entire stream.
                return None
            rows[turn] = evidence
        return rows

    def scan(self, stream, offset, ordinal, cutoff, hide_before, index, compressed, owner):
        rows = {}
        active = None
        legacy_owner = None
        enough_bytes = bool(cutoff and offset == cutoff[2])
        while True:
            inside = cutoff is None or offset < cutoff[2]
            if not inside and not compressed:
                break
            length, record = self.line(stream, decode=inside)
            if not length:
                break
            start = offset
            offset += length
            if not inside:
                continue
            if cutoff and offset == cutoff[2]:
                enough_bytes = True
            if self.mode == "paginated":
                if type(record.get("ordinal")) is not int or record["ordinal"] != ordinal:
                    raise Unavailable("lineage")
                if cutoff and (offset > cutoff[2] or ordinal >= cutoff[1]):
                    raise Unavailable("lineage")
                ordinal += 1
                if ordinal <= hide_before:
                    continue
            payload = record["payload"]
            event = payload.get("type") if record["type"] == "event_msg" else None
            if event == "thread_rolled_back":
                # Legacy rollback can change the visible projection. Its old
                # synthetic item identities cannot be proven after replay.
                raise Unavailable("invalid")
            if record["type"] == "session_meta":
                if self.mode != "legacy" or not isinstance(payload.get("id"), str) or not UUID_RE.fullmatch(payload["id"]):
                    raise Unavailable("source")
                legacy_owner = payload["id"]
            if event == "task_started":
                active = payload.get("turn_id")
                if not bounded_id(active):
                    raise Unavailable("invalid")
            exact = payload.get("turn_id")
            turn = exact if bounded_id(exact) else active
            if turn in self.requested:
                evidence = rows.setdefault(turn, Evidence())
                evidence.observe(record, turn, self.requested[turn], owner)
                if self.mode == "paginated" and lifecycle(record, "task_started", turn):
                    evidence.start_position = (start, record["ordinal"])
                elif self.mode == "paginated" and evidence.start_position and terminal_lifecycle(record, turn):
                    evidence.span = (*evidence.start_position, offset, record["ordinal"])
                if legacy_owner:
                    evidence.copied = True
            if event in ("task_complete", "turn_aborted"):
                active = None
        if cutoff and (not enough_bytes or ordinal != cutoff[1]):
            raise Unavailable("lineage")
        if index and not cutoff and index[0] == (offset, ordinal):
            # Compressed offsets refer to the logical JSONL stream. Check the
            # selected index rows against positions actually observed there.
            for turn, positions in index[1].items():
                if turn in rows and rows[turn].span != positions and rows[turn].span is not None:
                    rows[turn].index_mismatch = True
        return rows


def lifecycle(record, kind, turn):
    return (record["type"] == "event_msg" and record["payload"].get("type") == kind
            and record["payload"].get("turn_id") == turn)


def terminal_lifecycle(record, turn):
    return lifecycle(record, "task_complete", turn) or lifecycle(record, "turn_aborted", turn)


def field(values, effort=False):
    known = values - {MISSING}
    if len(known) > 1:
        return {"status": "conflict"}
    value = MISSING if MISSING in values else next(iter(known), MISSING)
    if value is None and effort:
        return {"status": "unspecified"}
    if isinstance(value, str):
        return {"status": "recorded", "value": value}
    return {"status": "unavailable"}


class Evidence:
    def __init__(self):
        self.model = set()
        self.effort = set()
        self.modes = set()
        self.current_context = None
        self.response_contexts = set()
        self.items = {}
        self.owners = set()
        self.started = self.complete = self.context = self.copied = False
        self.responses = 0
        self.rerouted = self.migrated = self.ambiguous = False
        self.start_position = self.span = None
        self.index_mismatch = False

    def observe(self, record, turn, requested, source_owner):
        kind, payload = record["type"], record["payload"]
        exact = payload.get("turn_id") == turn
        if kind == "turn_context":
            self.context |= exact
            collaboration = payload.get("collaboration_mode")
            if exact and collaboration is not None:
                self.observe_mode(collaboration.get("mode") if isinstance(collaboration, dict) else MISSING)
            model = payload.get("model")
            effort = payload.get("effort", MISSING)
            valid_effort = effort is None or (isinstance(effort, str) and effort in EFFORTS)
            model = model if exact and bounded_id(model, 128) else MISSING
            effort = effort if exact and valid_effort else MISSING
            self.model.add(model)
            self.effort.add(effort)
            self.current_context = (model, effort) if exact else None
            self.response_contexts.add(self.current_context)
        elif kind == "token_usage_record" and exact:
            owner = payload.get("thread_id")
            if isinstance(owner, str) and UUID_RE.fullmatch(owner):
                self.owners.add(owner)
        elif kind == "event_msg":
            event = payload.get("type")
            if event == "task_started" and exact:
                self.ambiguous |= self.started or self.complete
                self.started = True
                self.observe_mode(payload.get("collaboration_mode_kind"))
            elif event in ("task_complete", "turn_aborted") and exact:
                self.ambiguous |= not self.started or self.complete
                self.complete = True
            elif event == "model_reroute":
                self.rerouted = True
            elif event == "agent_message":
                self.responses += 1
            elif event == "item_completed" and exact:
                if payload.get("thread_id") != source_owner:
                    self.ambiguous = True
                    return
                item = payload.get("item")
                if not isinstance(item, dict) or not bounded_id(item.get("id")):
                    return
                response_contexts = None
                if item.get("type") == "AgentMessage":
                    response_contexts = self.response_contexts or {self.current_context}
                    self.response_contexts = set()
                item_id = item["id"]
                item_type = requested.get(item_id)
                if {"UserMessage": "userMessage", "AgentMessage": "agentMessage"}.get(item.get("type")) != item_type or not item_type:
                    return
                # 0.171.0 migration synthesizes completion from the old
                # rollout line timestamp and leaves started_at_ms unset.
                started = positive(payload.get("started_at_ms"))
                self.migrated |= not started
                value = payload.get("started_at_ms" if item_type == "userMessage" else "completed_at_ms") if started else None
                times, contexts = self.items.setdefault(item_id, (set(), set()))
                times.add(value if positive(value) and value <= 8640000000000000 else None)
                if item_type == "agentMessage":
                    contexts.update(response_contexts if self.started and not self.complete else {None})

    def observe_mode(self, value):
        if value is not None:
            self.modes.add(value if isinstance(value, str) and value in MODES else MISSING)

    def mode_field(self):
        if MISSING in self.modes or len(self.modes) > 1:
            return {"status": "conflict"}
        if self.modes:
            return {"status": "recorded", "value": next(iter(self.modes))}

    def model_field(self):
        return {"status": "conflict"} if self.rerouted else field(self.model)

    def finish(self, turn, requested, owner, thread, mode, fork):
        if self.index_mismatch or self.ambiguous or not self.started or not self.complete:
            return None
        if mode == "legacy":
            if len(self.owners) > 1 or ((fork or self.copied) and not self.owners):
                return None
            evidence_owner = next(iter(self.owners), owner)
            if not (fork or self.copied) and evidence_owner != owner:
                return None
            owner = evidence_owner
        elif self.owners and self.owners != {owner}:
            # Migrated copied legacy history can retain original token usage.
            # A unique original owner can establish the provenance of that turn.
            if len(self.owners) != 1 or not fork:
                return None
            owner = next(iter(self.owners))
        model = self.model_field()
        effort = field(self.effort, effort=True)
        items = []
        for item_id, kind in requested.items():
            times, contexts = self.items.get(item_id, (set(), set()))
            timestamp = next(iter(times)) if len(times) == 1 else None
            attributed = kind == "agentMessage" and bool(contexts) and None not in contexts
            if timestamp is not None or attributed:
                item = {"id": item_id, "timestamp": timestamp}
                if attributed:
                    item_model = model if self.rerouted else field({entry[0] for entry in contexts})
                    item_effort = field({entry[1] for entry in contexts}, effort=True)
                    item.update(model=item_model, effort=item_effort)
                items.append(item)
        result = {"id": turn, "ownerId": owner, "inherited": owner != thread, "items": items}
        collaboration = self.mode_field()
        if collaboration:
            result["mode"] = collaboration
        if self.context:
            result["attribution"] = {"model": model, "effort": effort}
        if mode == "legacy" and self.responses == 1 and self.context:
            result["singleResponse"] = result["attribution"]
        return result


def stop(_signum, _frame):
    global cancelled
    cancelled = True


def main():
    if sys.version_info < (3, 8) or not SUPPORTED:
        return
    if not WINDOWS:
        signal.signal(signal.SIGTERM, stop)
    status = "invalid"
    request = {}
    reply = {}
    try:
        if len(sys.argv) != 2 or len(sys.argv[1].encode()) > 60 * 1024:
            raise Unavailable("limit")
        request = json.loads(sys.argv[1])
        reply = Reader(request).read()
        status = "ok"
    except Unavailable as error:
        status = error.args[0]
    except (OSError, ValueError, KeyError, TypeError, OverflowError, RecursionError, subprocess.SubprocessError):
        pass
    thread = request.get("threadId") if isinstance(request, dict) else None
    if isinstance(thread, str) and UUID_RE.fullmatch(thread):
        print(json.dumps({"version": 1, "threadId": thread, "status": status, **reply}, separators=(",", ":")))


if __name__ == "__main__":
    main()
