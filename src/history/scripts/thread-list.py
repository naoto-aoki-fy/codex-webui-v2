"""Read sidebar metadata from the Codex 0.171.0 local state index."""

PAGE_SIZE = 40
DIRECTORY_PAGE_SIZE = 5
NULL_ORDER = -9223372036854775808
PINNED_SECTION_ID = "01984de2-8f74-7c91-a3b2-5c5e937cf318"
# Literal values also let SQLite use the native interactive partial indexes.
INTERACTIVE = """source IN ('cli', 'vscode', '{"custom":"atlas"}', '{"custom":"chatgpt"}')"""
THREAD_COLUMNS = {"id", "name", "title", "preview", "cwd", "updated_at_ms", "created_at_ms",
                  "source", "archived", "attached_thread_parent_id"}
PROJECT_COLUMNS = {"id", "name", "metadata", "position", "created_at_ms", "updated_at_ms"}
DISPLAY_NAME = "COALESCE(NULLIF(name, ''), NULLIF(title, ''))"
SORT_COLUMNS = {
    "updated_at": "updated_at_ms",
    "created_at": "created_at_ms",
    "section_position": "section_position",
    "title": f"COALESCE({DISPLAY_NAME}, 'New thread')",
}


class UnsupportedListSchema(Exception):
    pass


def columns(conn, table):
    if conn.execute("SELECT type FROM sqlite_master WHERE name = ?", (table,)).fetchone() != ("table",):
        return set()
    return {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}


def require(conn, table, required):
    if not required <= columns(conn, table):
        raise UnsupportedListSchema


def projects_page(conn, request):
    sort = request["sortKey"]
    required = PROJECT_COLUMNS if sort == "position" else PROJECT_COLUMNS - {"position"}
    require(conn, "projects", required)
    require(conn, "project_roots", {"project_id", "position", "path"})
    recency = {"project_id", "archived", "recency_at_ms"} <= columns(conn, "threads")
    if sort == "recencyAt" and not recency:
        raise UnsupportedListSchema
    recent = """(SELECT MAX(recency_at_ms) FROM threads
                  WHERE project_id = projects.id AND archived = 0)""" if recency else "NULL"
    if sort == "position":
        key, direction, operator = "position", "ASC", ">"
    elif sort == "recencyAt":
        key, direction, operator = f"COALESCE(recency, {NULL_ORDER})", "DESC", "<"
    else:
        raise Unavailable("invalid")
    where, params = "", []
    if request["cursor"] is not None:
        anchor, id = request["cursor"]
        where = f"WHERE ({key}, id) {operator} (?, ?)"
        params = [NULL_ORDER if anchor is None else anchor, id]
    rows = conn.execute(f"""
        WITH records AS (SELECT *, {recent} AS recency FROM projects)
        SELECT id, name, metadata, created_at_ms, updated_at_ms, recency, {key}
        FROM records {where} ORDER BY {key} {direction}, id {direction} LIMIT ?
    """, (*params, PAGE_SIZE + 1)).fetchall()
    data = []
    for id, name, metadata, created, updated, recency_at, _ in rows[:PAGE_SIZE]:
        roots = conn.execute("SELECT path FROM project_roots WHERE project_id = ? ORDER BY position",
                             (id,)).fetchall()
        data.append({"id": id, "name": name, "metadata": json.loads(metadata),
                     "createdAt": created // 1000, "updatedAt": updated // 1000,
                     "recencyAt": recency_at // 1000 if recency_at is not None else None,
                     "roots": [{"path": path} for path, in roots]})
    return {"rows": data, "cursor": page_cursor(rows)}


def thread_visibility(archived, section, providers, directory=False):
    where = ["archived = ?", INTERACTIVE, "attached_thread_parent_id IS NULL"]
    params = [int(archived)]
    if not archived and section is None:
        where.append("preview <> ''")
    if providers:
        if len(providers) != 1 or not isinstance(providers[0], str):
            raise Unavailable("invalid")
        where.append("model_provider = ?")
        params.append(providers[0])
    if directory:
        # Include unsectioned threads, excluding only the built-in Pinned section.
        where.append("thread_section_id IS NOT ?")
        params.append(PINNED_SECTION_ID)
    return where, params


def directory_paths(conn, request):
    providers = request.get("modelProviders")
    required = {"cwd", "updated_at_ms", "archived", "source", "attached_thread_parent_id", "preview", "thread_section_id"}
    if providers:
        required.add("model_provider")
    require(conn, "threads", required)
    eligible, params = thread_visibility(False, None, providers, directory=True)
    cursor = request["cursor"]
    where = "WHERE cwd COLLATE BINARY > ?" if cursor is not None else ""
    if cursor is not None:
        params.append(cursor)
    rows = conn.execute(f"""
        SELECT cwd COLLATE BINARY, MAX(CASE WHEN {' AND '.join(eligible)} THEN updated_at_ms END)
        FROM threads {where} GROUP BY cwd COLLATE BINARY ORDER BY cwd COLLATE BINARY LIMIT ?
    """, (*params, PAGE_SIZE + 1)).fetchall()
    return {"rows": rows[:PAGE_SIZE], "cursor": rows[PAGE_SIZE - 1][0] if len(rows) > PAGE_SIZE else None}


def thread_page(conn, request):
    directory = request["feature"] == "directoryThreads"
    page_size = DIRECTORY_PAGE_SIZE if directory else PAGE_SIZE
    available = columns(conn, "threads")
    section = request.get("sectionId")
    key = request["sortKey"]
    required = set(THREAD_COLUMNS)
    if section is not None or directory:
        required.add("thread_section_id")
    if key == "section_position":
        required.add("section_position")
    if "projectId" in request:
        required.add("project_id")
    providers = request.get("modelProviders")
    if providers:
        required.add("model_provider")
    if not required <= available:
        raise UnsupportedListSchema
    direction = request["sortDirection"]
    if key not in SORT_COLUMNS or direction not in ("asc", "desc"):
        raise Unavailable("invalid")
    sort = SORT_COLUMNS[key]
    if key == "section_position":
        sort = f"COALESCE(section_position, {NULL_ORDER})"
    where, params = thread_visibility(request["archived"], section, providers, directory)
    if section is not None:
        where.append("thread_section_id = ?")
        params.append(section)
    if "projectId" in request:
        where.append("project_id IS ?")
        params.append(request["projectId"])
    if "cwd" in request:
        where.append("cwd COLLATE BINARY = ?")
        params.append(request["cwd"])
    if term := request.get("searchTerm"):
        where.append("(instr(COALESCE(name, ''), ?) > 0 OR instr(title, ?) > 0 OR instr(preview, ?) > 0)")
        params.extend([term] * 3)
    ids = request.get("includedThreadIds")
    if ids is not None:
        if not ids:
            where.append("0")
        if len(ids) > PAGE_SIZE:
            raise Unavailable("invalid")
        where.append("id IN (" + ",".join("?" for _ in ids) + ")")
        params.extend(ids)
    recency = {}
    if directory:
        if "cwd" not in request or not isinstance(request["cwd"], str):
            raise Unavailable("invalid")
        if request["cursor"] is None:
            recency["latestUpdate"] = conn.execute(
                f"SELECT MAX(updated_at_ms) FROM threads WHERE {' AND '.join(where)}", params
            ).fetchone()[0]
    if request["cursor"] is not None:
        anchor, id = request["cursor"]
        if anchor is None:
            anchor = NULL_ORDER
        op = ">" if direction == "asc" else "<"
        where.append(f"({sort}, id) {op} (?, ?)")
        params.extend([anchor, id])
    project = "project_id" if "project_id" in available else "NULL"
    section_id = "thread_section_id" if "thread_section_id" in available else "NULL"
    has_receipts = "thread_source" in available and (
        {"thread_id", "first_unread_turn", "revision"} <= columns(conn, "thread_read_receipts"))
    receipt_target = "(thread_source IS NULL OR thread_source = 'user')" if has_receipts else "0"
    provider = ", model_provider" if "model_provider" in available else ""
    rows = conn.execute(f"""
        SELECT id, {DISPLAY_NAME}, cwd,
               updated_at_ms, created_at_ms, {project}, {section_id}{provider}, {receipt_target}, {sort}
        FROM threads WHERE {" AND ".join(where)}
        ORDER BY {sort} {direction}, id {direction} LIMIT ?
    """, (*params, page_size + 1)).fetchall()
    page = rows[:page_size]
    receipts = None
    if has_receipts:
        receipts = {row[0]: [None, f"initial:{row[0]}"] for row in page if row[-2]}
        if receipts:
            placeholders = ",".join("?" for _ in receipts)
            for id, position, revision in conn.execute(
                f"SELECT thread_id, first_unread_turn, revision FROM thread_read_receipts "
                f"WHERE thread_id IN ({placeholders})", tuple(receipts),
            ):
                receipts[id] = [position, revision]
    return {"rows": [row[:-2] for row in page], "cursor": page_cursor(rows, page_size), "receipts": receipts,
            **recency,
            "projects": "project_id" in available, "sections": "thread_section_id" in available}


def page_cursor(rows, page_size=PAGE_SIZE):
    if len(rows) <= page_size:
        return None
    last = rows[page_size - 1]
    return [None if last[-1] == NULL_ORDER else last[-1], last[0]]


def sidebar_list(request):
    parts = sqlite_home(request["codexHome"], request.get("sqliteHome"))
    feature = request["feature"]
    with database(parts, STATE_DB, {}, query_timeout=None) as conn:
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").fetchone():
            if feature == "pinned":
                return {"available": False}
            if feature == "directoryPaths":
                return {"rows": [], "cursor": None}
            page = {"rows": [], "cursor": None, "receipts": None, "projects": True, "sections": True}
            if feature == "directoryThreads" and request["cursor"] is None:
                page["latestUpdate"] = None
            return page
        if feature == "directoryPaths":
            return directory_paths(conn, request)
        if feature == "projects":
            return projects_page(conn, request)
        if feature == "pinned":
            require(conn, "thread_sections", {"id"})
            available = conn.execute("SELECT 1 FROM thread_sections WHERE id = ?",
                                     (PINNED_SECTION_ID,)).fetchone()
            return {"available": available is not None}
        return thread_page(conn, request)


if __name__ == "__main__":
    try:
        print(json.dumps(sidebar_list(json.loads(sys.argv[1]))))
    except UnsupportedListSchema:
        print('{"status":"unsupported"}')
    except Unavailable as error:
        status = error.args[0] if error.args[0] in ("unsupported", "changed") else "unavailable"
        print(json.dumps({"status": status}))
    except (OSError, ValueError) + ((sqlite3.Error,) if sqlite3 else ()):
        print('{"status":"unavailable"}')
