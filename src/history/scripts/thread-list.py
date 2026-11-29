"""Read a keyset page of thread metadata from the local Codex state database."""

THREAD_LIST_SCHEMA = {"threads": {"id", "title", "cwd", "updated_at", "created_at", "archived"}}
THREAD_LIST_PAGE_SIZE = 40


def thread_candidates(request):
    parts = sqlite_home(path_parts(request["codexHome"]), request.get("sqliteHome"))
    column, direction = request["sortKey"], request["sortDirection"]
    if column not in ("updated_at", "created_at") or direction not in ("asc", "desc"):
        raise Unavailable("invalid")
    operator = ">" if direction == "asc" else "<"
    archived = int(request["archived"])
    after = f"AND ({column}, id) {operator} (?, ?)"
    where, parameters = "archived = ?", (archived,)
    cursor = request["cursor"]
    if cursor is not None:
        where += " " + after
        parameters += tuple(cursor)
    with database(parts, "state_5.sqlite", THREAD_LIST_SCHEMA) as conn:
        rows = conn.execute(f"""
            SELECT id, title, cwd, updated_at, created_at
            FROM threads WHERE {where}
            ORDER BY {column} {direction}, id {direction} LIMIT ?
        """, (*parameters, THREAD_LIST_PAGE_SIZE)).fetchall()
        more = False
        if len(rows) == THREAD_LIST_PAGE_SIZE:
            last = rows[-1]
            more = conn.execute(f"SELECT 1 FROM threads WHERE archived = ? {after} LIMIT 1",
                                (archived, last[3 if column == "updated_at" else 4], last[0])).fetchone() is not None
    return {"rows": rows, "more": more}


if __name__ == "__main__":
    try:
        print(json.dumps(thread_candidates(json.loads(sys.argv[1]))))
    except (OSError, Unavailable) + ((sqlite3.Error,) if sqlite3 else ()):
        print('{"status":"unavailable"}')
