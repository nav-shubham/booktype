"""SQLite persistence layer for BookType."""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DATA_DIR = Path(__file__).resolve().parent / "data"
DB_PATH = DATA_DIR / "booktype.db"

DEFAULT_SETTINGS: dict[str, Any] = {
    "case_sensitive": True,
    "normalize_punctuation": True,
    "show_caret": True,
    "smooth_caret": True,
    "caret_style": "bar",
    "font_family": "serif",
    "font_size": 22,
    "line_spacing": 1.75,
    "theme": "sepia",
}


def utc_now() -> str:
    """Return an ISO-8601 UTC timestamp string."""
    return datetime.now(timezone.utc).isoformat()


def get_connection(db_path: Path | None = None) -> sqlite3.Connection:
    """Open a SQLite connection configured with row factory and foreign keys."""
    target = db_path or DB_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(target), timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    return conn


def init_db(db_path: Path | None = None) -> None:
    """Create all required tables and seed default settings if missing."""
    conn = get_connection(db_path)
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS books (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                gutenberg_id INTEGER UNIQUE,
                title TEXT NOT NULL,
                author TEXT NOT NULL DEFAULT 'Unknown Author',
                source TEXT NOT NULL DEFAULT 'gutenberg',
                cache_path TEXT,
                total_chars INTEGER NOT NULL DEFAULT 0,
                total_chapters INTEGER NOT NULL DEFAULT 0,
                current_chapter_index INTEGER NOT NULL DEFAULT 0,
                current_char_offset INTEGER NOT NULL DEFAULT 0,
                last_read_at TEXT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS chapters (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                book_id INTEGER NOT NULL,
                chapter_index INTEGER NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                char_count INTEGER NOT NULL DEFAULT 0,
                char_offset INTEGER NOT NULL DEFAULT 0,
                last_typed_at TEXT,
                completed INTEGER NOT NULL DEFAULT 0,
                completed_at TEXT,
                FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
                UNIQUE (book_id, chapter_index)
            );

            CREATE TABLE IF NOT EXISTS recent_positions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                book_id INTEGER NOT NULL,
                chapter_index INTEGER NOT NULL,
                char_offset INTEGER NOT NULL DEFAULT 0,
                snippet TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL,
                FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
                UNIQUE (book_id, chapter_index)
            );

            CREATE TABLE IF NOT EXISTS sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                book_id INTEGER NOT NULL,
                chapter_id INTEGER,
                started_at TEXT NOT NULL,
                ended_at TEXT NOT NULL,
                active_seconds REAL NOT NULL DEFAULT 0,
                chars_typed INTEGER NOT NULL DEFAULT 0,
                correct_chars INTEGER NOT NULL DEFAULT 0,
                errors INTEGER NOT NULL DEFAULT 0,
                wpm REAL NOT NULL DEFAULT 0,
                raw_wpm REAL NOT NULL DEFAULT 0,
                accuracy REAL NOT NULL DEFAULT 100,
                missed_keys_json TEXT NOT NULL DEFAULT '{}',
                missed_words_json TEXT NOT NULL DEFAULT '{}',
                FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
                FOREIGN KEY (chapter_id) REFERENCES chapters(id) ON DELETE SET NULL
            );

            CREATE TABLE IF NOT EXISTS key_stats (
                key_char TEXT PRIMARY KEY,
                attempts INTEGER NOT NULL DEFAULT 0,
                errors INTEGER NOT NULL DEFAULT 0,
                wrong_keys_json TEXT NOT NULL DEFAULT '{}',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_chapters_book ON chapters(book_id, chapter_index);
            CREATE INDEX IF NOT EXISTS idx_sessions_book ON sessions(book_id, ended_at);
            CREATE INDEX IF NOT EXISTS idx_sessions_ended ON sessions(ended_at);
            """
        )

        # Migrate existing key_stats and chapters columns safely
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(key_stats)").fetchall()}
        if "wrong_keys_json" not in cols:
            conn.execute("ALTER TABLE key_stats ADD COLUMN wrong_keys_json TEXT NOT NULL DEFAULT '{}'")

        ch_cols = {row["name"] for row in conn.execute("PRAGMA table_info(chapters)").fetchall()}
        if "char_offset" not in ch_cols:
            conn.execute("ALTER TABLE chapters ADD COLUMN char_offset INTEGER NOT NULL DEFAULT 0")
        if "last_typed_at" not in ch_cols:
            conn.execute("ALTER TABLE chapters ADD COLUMN last_typed_at TEXT")
            # Backfill legacy per-book offset onto the matching chapter
            conn.execute(
                """
                UPDATE chapters
                SET char_offset = (
                    SELECT b.current_char_offset FROM books b WHERE b.id = chapters.book_id
                ),
                last_typed_at = (
                    SELECT b.last_read_at FROM books b WHERE b.id = chapters.book_id
                )
                WHERE EXISTS (
                    SELECT 1 FROM books b
                    WHERE b.id = chapters.book_id
                      AND b.current_chapter_index = chapters.chapter_index
                      AND b.current_char_offset > 0
                ) AND chapters.char_offset = 0
                """
            )

        conn.execute("DELETE FROM settings WHERE key = 'stop_on_error'")
        for key, value in DEFAULT_SETTINGS.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value_json) VALUES (?, ?)",
                (key, json.dumps(value)),
            )
        conn.commit()
    finally:
        conn.close()


def get_settings(db_path: Path | None = None) -> dict[str, Any]:
    """Return merged user settings dictionary."""
    conn = get_connection(db_path)
    try:
        rows = conn.execute("SELECT key, value_json FROM settings").fetchall()
        result = dict(DEFAULT_SETTINGS)
        for row in rows:
            if row["key"] not in DEFAULT_SETTINGS:
                continue
            try:
                result[row["key"]] = json.loads(row["value_json"])
            except json.JSONDecodeError:
                pass
        return result
    finally:
        conn.close()


def update_settings(updates: dict[str, Any], db_path: Path | None = None) -> dict[str, Any]:
    """Persist partial or full settings updates and return updated settings."""
    allowed_keys = set(DEFAULT_SETTINGS.keys())
    conn = get_connection(db_path)
    try:
        for key, value in updates.items():
            if key in allowed_keys:
                conn.execute(
                    """
                    INSERT INTO settings (key, value_json) VALUES (?, ?)
                    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
                    """,
                    (key, json.dumps(value)),
                )
        conn.commit()
    finally:
        conn.close()
    return get_settings(db_path)


def list_books(db_path: Path | None = None) -> list[dict[str, Any]]:
    """Return all books with computed completion stats, ordered by last read / created."""
    conn = get_connection(db_path)
    try:
        rows = conn.execute(
            """
            SELECT
                b.*,
                COALESCE((
                    SELECT SUM(
                        CASE
                            WHEN c.completed = 1 THEN c.char_count
                            ELSE MIN(c.char_offset, c.char_count)
                        END
                    )
                    FROM chapters c
                    WHERE c.book_id = b.id
                ), 0) AS typed_chars_estimate,
                COALESCE((
                    SELECT COUNT(*) FROM chapters c WHERE c.book_id = b.id AND c.completed = 1
                ), 0) AS completed_chapters
            FROM books b
            ORDER BY
                CASE WHEN b.last_read_at IS NULL THEN 1 ELSE 0 END,
                b.last_read_at DESC,
                b.created_at DESC
            """
        ).fetchall()

        books: list[dict[str, Any]] = []
        for row in rows:
            item = dict(row)
            total_chars = max(item.get("total_chars") or 0, 1)
            typed_est = min(item.get("typed_chars_estimate") or 0, total_chars)
            item["percent_complete"] = round((typed_est / total_chars) * 100.0, 1)
            books.append(item)
        return books
    finally:
        conn.close()


def get_book_with_chapters(book_id: int, db_path: Path | None = None) -> dict[str, Any] | None:
    """Return a single book and its chapter summaries (without full text)."""
    conn = get_connection(db_path)
    try:
        book_row = conn.execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
        if not book_row:
            return None
        chapters = conn.execute(
            """
            SELECT id, book_id, chapter_index, title, char_count, char_offset, last_typed_at, completed, completed_at
            FROM chapters
            WHERE book_id = ?
            ORDER BY chapter_index ASC
            """,
            (book_id,),
        ).fetchall()
        book = dict(book_row)
        book["chapters"] = [dict(ch) for ch in chapters]
        return book
    finally:
        conn.close()


def get_book_by_gutenberg_id(gutenberg_id: int, db_path: Path | None = None) -> dict[str, Any] | None:
    """Find an existing book by Project Gutenberg ID."""
    conn = get_connection(db_path)
    try:
        row = conn.execute(
            "SELECT * FROM books WHERE gutenberg_id = ?", (gutenberg_id,)
        ).fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


def save_book_and_chapters(
    *,
    title: str,
    author: str,
    source: str,
    chapters: list[dict[str, str]],
    gutenberg_id: int | None = None,
    cache_path: str | None = None,
    db_path: Path | None = None,
) -> int:
    """Insert or replace a book and its chapters, returning book_id."""
    now = utc_now()
    total_chars = sum(len(ch["content"]) for ch in chapters)
    total_chapters = len(chapters)

    conn = get_connection(db_path)
    try:
        existing_id: int | None = None
        if gutenberg_id is not None:
            row = conn.execute(
                "SELECT id FROM books WHERE gutenberg_id = ?", (gutenberg_id,)
            ).fetchone()
            if row:
                existing_id = int(row["id"])

        if existing_id is not None:
            conn.execute(
                """
                UPDATE books
                SET title = ?, author = ?, source = ?, cache_path = ?,
                    total_chars = ?, total_chapters = ?,
                    current_chapter_index = 0, current_char_offset = 0
                WHERE id = ?
                """,
                (title, author, source, cache_path, total_chars, total_chapters, existing_id),
            )
            conn.execute("DELETE FROM chapters WHERE book_id = ?", (existing_id,))
            book_id = existing_id
        else:
            cur = conn.execute(
                """
                INSERT INTO books (
                    gutenberg_id, title, author, source, cache_path,
                    total_chars, total_chapters, current_chapter_index,
                    current_char_offset, last_read_at, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?)
                """,
                (gutenberg_id, title, author, source, cache_path, total_chars, total_chapters, now),
            )
            book_id = int(cur.lastrowid)

        for idx, ch in enumerate(chapters):
            content = ch["content"]
            conn.execute(
                """
                INSERT INTO chapters (book_id, chapter_index, title, content, char_count, completed)
                VALUES (?, ?, ?, ?, ?, 0)
                """,
                (book_id, idx, ch["title"], content, len(content)),
            )

        conn.commit()
        return book_id
    finally:
        conn.close()


def delete_book(book_id: int, db_path: Path | None = None) -> bool:
    """Delete a book and cascade its chapters/sessions."""
    conn = get_connection(db_path)
    try:
        cur = conn.execute("DELETE FROM books WHERE id = ?", (book_id,))
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def get_chapter(book_id: int, chapter_index: int, db_path: Path | None = None) -> dict[str, Any] | None:
    """Return full chapter payload including content."""
    conn = get_connection(db_path)
    try:
        row = conn.execute(
            """
            SELECT * FROM chapters
            WHERE book_id = ? AND chapter_index = ?
            """,
            (book_id, chapter_index),
        ).fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


def _build_snippet(content: str, offset: int) -> str:
    """Build a short readable text snippet surrounding a character offset."""
    if not content:
        return ""
    start = max(0, offset - 32)
    end = min(len(content), offset + 48)
    raw = " ".join(content[start:end].split())
    if start > 0:
        raw = "…" + raw
    if end < len(content):
        raw = raw + "…"
    return raw


def save_progress(
    *,
    book_id: int,
    chapter_index: int,
    char_offset: int,
    completed: bool = False,
    db_path: Path | None = None,
) -> dict[str, Any] | None:
    """Save the user's exact per-chapter character offset and recent position."""
    now = utc_now()
    conn = get_connection(db_path)
    try:
        book_row = conn.execute("SELECT id FROM books WHERE id = ?", (book_id,)).fetchone()
        if not book_row:
            return None

        ch_row = conn.execute(
            "SELECT id, char_count, content FROM chapters WHERE book_id = ? AND chapter_index = ?",
            (book_id, chapter_index),
        ).fetchone()
        if not ch_row:
            return None

        clamped_offset = max(0, min(int(char_offset), int(ch_row["char_count"])))
        conn.execute(
            """
            UPDATE chapters
            SET char_offset = ?, last_typed_at = ?
            WHERE id = ?
            """,
            (clamped_offset, now, ch_row["id"]),
        )
        conn.execute(
            """
            UPDATE books
            SET current_chapter_index = ?, current_char_offset = ?, last_read_at = ?
            WHERE id = ?
            """,
            (chapter_index, clamped_offset, now, book_id),
        )

        if completed:
            conn.execute(
                """
                UPDATE chapters
                SET completed = 1, completed_at = COALESCE(completed_at, ?)
                WHERE id = ?
                """,
                (now, ch_row["id"]),
            )

        snippet = _build_snippet(ch_row["content"] or "", clamped_offset)
        conn.execute(
            """
            INSERT INTO recent_positions (book_id, chapter_index, char_offset, snippet, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(book_id, chapter_index) DO UPDATE SET
                char_offset = excluded.char_offset,
                snippet = excluded.snippet,
                updated_at = excluded.updated_at
            """,
            (book_id, chapter_index, clamped_offset, snippet, now),
        )
        conn.execute(
            """
            DELETE FROM recent_positions
            WHERE id NOT IN (
                SELECT id FROM recent_positions ORDER BY updated_at DESC LIMIT 20
            )
            """
        )

        conn.commit()
        return {
            "book_id": book_id,
            "chapter_index": chapter_index,
            "char_offset": clamped_offset,
            "completed": completed,
            "last_read_at": now,
        }
    finally:
        conn.close()


def list_recent_positions(limit: int = 20, db_path: Path | None = None) -> list[dict[str, Any]]:
    """Return the most recent per-chapter typing positions across all books."""
    conn = get_connection(db_path)
    try:
        rows = conn.execute(
            """
            SELECT
                rp.id,
                rp.book_id,
                rp.chapter_index,
                rp.char_offset,
                rp.snippet,
                rp.updated_at,
                b.title AS book_title,
                b.author AS book_author,
                c.title AS chapter_title,
                c.char_count AS chapter_char_count,
                c.completed AS chapter_completed
            FROM recent_positions rp
            JOIN books b ON b.id = rp.book_id
            JOIN chapters c ON c.book_id = rp.book_id AND c.chapter_index = rp.chapter_index
            ORDER BY rp.updated_at DESC
            LIMIT ?
            """,
            (int(limit),),
        ).fetchall()
        results: list[dict[str, Any]] = []
        for row in rows:
            item = dict(row)
            total = max(int(item.get("chapter_char_count") or 0), 1)
            item["percent_complete"] = round((min(int(item.get("char_offset") or 0), total) / total) * 100.0, 1)
            results.append(item)
        return results
    finally:
        conn.close()


def record_session(
    *,
    book_id: int,
    chapter_id: int | None,
    started_at: str,
    ended_at: str,
    active_seconds: float,
    chars_typed: int,
    correct_chars: int,
    errors: int,
    wpm: float,
    raw_wpm: float,
    accuracy: float,
    missed_keys: dict[str, int] | None = None,
    missed_words: dict[str, int] | None = None,
    key_attempts: dict[str, dict[str, int]] | None = None,
    db_path: Path | None = None,
) -> int:
    """Persist a typing session and update cumulative per-key statistics."""
    now = utc_now()
    conn = get_connection(db_path)
    try:
        cur = conn.execute(
            """
            INSERT INTO sessions (
                book_id, chapter_id, started_at, ended_at, active_seconds,
                chars_typed, correct_chars, errors, wpm, raw_wpm, accuracy,
                missed_keys_json, missed_words_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                book_id,
                chapter_id,
                started_at,
                ended_at,
                float(active_seconds),
                int(chars_typed),
                int(correct_chars),
                int(errors),
                float(wpm),
                float(raw_wpm),
                float(accuracy),
                json.dumps(missed_keys or {}),
                json.dumps(missed_words or {}),
            ),
        )
        session_id = int(cur.lastrowid)

        if key_attempts:
            for key_char, counts in key_attempts.items():
                if not key_char:
                    continue
                attempts = int(counts.get("attempts", 0))
                key_errors = int(counts.get("errors", 0))
                incoming_wrong = counts.get("wrong_keys") or {}
                if attempts <= 0 and key_errors <= 0:
                    continue

                existing_row = conn.execute(
                    "SELECT wrong_keys_json FROM key_stats WHERE key_char = ?",
                    (key_char,),
                ).fetchone()
                merged_wrong: dict[str, int] = {}
                if existing_row and existing_row["wrong_keys_json"]:
                    try:
                        merged_wrong = json.loads(existing_row["wrong_keys_json"])
                    except json.JSONDecodeError:
                        merged_wrong = {}
                for wrong_ch, cnt in incoming_wrong.items():
                    if wrong_ch:
                        merged_wrong[wrong_ch] = int(merged_wrong.get(wrong_ch, 0)) + int(cnt)

                conn.execute(
                    """
                    INSERT INTO key_stats (key_char, attempts, errors, wrong_keys_json, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(key_char) DO UPDATE SET
                        attempts = key_stats.attempts + excluded.attempts,
                        errors = key_stats.errors + excluded.errors,
                        wrong_keys_json = excluded.wrong_keys_json,
                        updated_at = excluded.updated_at
                    """,
                    (key_char, attempts, key_errors, json.dumps(merged_wrong), now),
                )

        conn.commit()
        return session_id
    finally:
        conn.close()


def get_history_stats(db_path: Path | None = None) -> dict[str, Any]:
    """Return sessions, daily practice aggregation, streak, per-book totals, and key stats."""
    conn = get_connection(db_path)
    try:
        session_rows = conn.execute(
            """
            SELECT
                s.*,
                b.title AS book_title,
                b.author AS book_author,
                c.title AS chapter_title,
                c.chapter_index AS chapter_index
            FROM sessions s
            JOIN books b ON b.id = s.book_id
            LEFT JOIN chapters c ON c.id = s.chapter_id
            ORDER BY s.ended_at ASC
            """
        ).fetchall()
        sessions = [dict(row) for row in session_rows]

        # Daily practice summary (by local/UTC date prefix YYYY-MM-DD)
        daily_map: dict[str, dict[str, Any]] = {}
        for s in sessions:
            day = (s["ended_at"] or "")[:10]
            if not day:
                continue
            bucket = daily_map.setdefault(
                day,
                {
                    "date": day,
                    "active_seconds": 0.0,
                    "chars_typed": 0,
                    "sessions_count": 0,
                    "avg_wpm": 0.0,
                    "avg_accuracy": 0.0,
                    "_wpm_sum": 0.0,
                    "_acc_sum": 0.0,
                },
            )
            bucket["active_seconds"] += float(s["active_seconds"] or 0)
            bucket["chars_typed"] += int(s["chars_typed"] or 0)
            bucket["sessions_count"] += 1
            bucket["_wpm_sum"] += float(s["wpm"] or 0)
            bucket["_acc_sum"] += float(s["accuracy"] or 0)

        daily: list[dict[str, Any]] = []
        for day in sorted(daily_map.keys()):
            b = daily_map[day]
            n = max(b["sessions_count"], 1)
            daily.append(
                {
                    "date": b["date"],
                    "active_seconds": round(b["active_seconds"], 1),
                    "chars_typed": b["chars_typed"],
                    "sessions_count": b["sessions_count"],
                    "avg_wpm": round(b["_wpm_sum"] / n, 1),
                    "avg_accuracy": round(b["_acc_sum"] / n, 1),
                }
            )

        # Calculate current & longest daily streak
        streak = 0
        longest_streak = 0
        if daily:
            dates = sorted({d["date"] for d in daily})
            parsed = [datetime.strptime(d, "%Y-%m-%d").date() for d in dates]
            run = 1
            longest_streak = 1
            for i in range(1, len(parsed)):
                diff = (parsed[i] - parsed[i - 1]).days
                if diff == 1:
                    run += 1
                else:
                    run = 1
                longest_streak = max(longest_streak, run)

            today = datetime.now(timezone.utc).date()
            if (today - parsed[-1]).days <= 1:
                streak = 1
                for i in range(len(parsed) - 1, 0, -1):
                    if (parsed[i] - parsed[i - 1]).days == 1:
                        streak += 1
                    else:
                        break

        book_totals_rows = conn.execute(
            """
            SELECT
                b.id AS book_id,
                b.title,
                b.author,
                b.total_chars,
                b.total_chapters,
                COALESCE(SUM(s.active_seconds), 0) AS total_seconds,
                COALESCE(SUM(s.chars_typed), 0) AS total_chars_typed,
                COALESCE(SUM(s.errors), 0) AS total_errors,
                COUNT(s.id) AS session_count,
                COALESCE(AVG(s.wpm), 0) AS avg_wpm,
                COALESCE(AVG(s.accuracy), 0) AS avg_accuracy
            FROM books b
            LEFT JOIN sessions s ON s.book_id = b.id
            GROUP BY b.id
            HAVING session_count > 0
            ORDER BY total_seconds DESC
            """
        ).fetchall()

        key_rows = conn.execute(
            """
            SELECT key_char, attempts, errors, wrong_keys_json, updated_at
            FROM key_stats
            ORDER BY
                CASE WHEN attempts > 0 THEN CAST(errors AS REAL) / attempts ELSE 0 END DESC,
                errors DESC
            """
        ).fetchall()

        key_stats = []
        for row in key_rows:
            item = dict(row)
            attempts = max(item["attempts"], 1)
            item["error_rate"] = round((item["errors"] / attempts) * 100.0, 2)
            try:
                wrong_map = json.loads(item.pop("wrong_keys_json", "{}") or "{}")
            except json.JSONDecodeError:
                wrong_map = {}
            item["wrong_keys"] = wrong_map
            item["top_wrong_keys"] = sorted(wrong_map.items(), key=lambda kv: kv[1], reverse=True)
            key_stats.append(item)

        return {
            "sessions": sessions,
            "daily": daily,
            "streak": streak,
            "longest_streak": longest_streak,
            "book_totals": [dict(r) for r in book_totals_rows],
            "key_stats": key_stats,
        }
    finally:
        conn.close()


def export_all_data(db_path: Path | None = None) -> dict[str, Any]:
    """Export all database tables as a JSON-serializable dictionary."""
    conn = get_connection(db_path)
    try:
        return {
            "version": 1,
            "exported_at": utc_now(),
            "books": [dict(r) for r in conn.execute("SELECT * FROM books ORDER BY id").fetchall()],
            "chapters": [dict(r) for r in conn.execute("SELECT * FROM chapters ORDER BY id").fetchall()],
            "sessions": [dict(r) for r in conn.execute("SELECT * FROM sessions ORDER BY id").fetchall()],
            "key_stats": [dict(r) for r in conn.execute("SELECT * FROM key_stats ORDER BY key_char").fetchall()],
            "recent_positions": [dict(r) for r in conn.execute("SELECT * FROM recent_positions ORDER BY updated_at DESC").fetchall()],
            "settings": [dict(r) for r in conn.execute("SELECT * FROM settings ORDER BY key").fetchall()],
        }
    finally:
        conn.close()


def import_all_data(payload: dict[str, Any], db_path: Path | None = None) -> dict[str, int]:
    """Restore books, chapters, sessions, key_stats, and settings from exported JSON."""
    if not isinstance(payload, dict) or "books" not in payload or "chapters" not in payload:
        raise ValueError("Invalid BookType export file: missing books or chapters.")

    conn = get_connection(db_path)
    try:
        conn.execute("PRAGMA foreign_keys = OFF;")
        conn.execute("DELETE FROM sessions;")
        conn.execute("DELETE FROM recent_positions;")
        conn.execute("DELETE FROM chapters;")
        conn.execute("DELETE FROM books;")
        conn.execute("DELETE FROM key_stats;")
        conn.execute("DELETE FROM settings;")

        for b in payload.get("books", []):
            conn.execute(
                """
                INSERT INTO books (
                    id, gutenberg_id, title, author, source, cache_path,
                    total_chars, total_chapters, current_chapter_index,
                    current_char_offset, last_read_at, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    b["id"],
                    b.get("gutenberg_id"),
                    b["title"],
                    b.get("author", "Unknown Author"),
                    b.get("source", "import"),
                    b.get("cache_path"),
                    b.get("total_chars", 0),
                    b.get("total_chapters", 0),
                    b.get("current_chapter_index", 0),
                    b.get("current_char_offset", 0),
                    b.get("last_read_at"),
                    b.get("created_at") or utc_now(),
                ),
            )

        for c in payload.get("chapters", []):
            conn.execute(
                """
                INSERT INTO chapters (
                    id, book_id, chapter_index, title, content, char_count, char_offset, last_typed_at, completed, completed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    c["id"],
                    c["book_id"],
                    c["chapter_index"],
                    c["title"],
                    c["content"],
                    c.get("char_count", len(c["content"])),
                    c.get("char_offset", 0),
                    c.get("last_typed_at"),
                    c.get("completed", 0),
                    c.get("completed_at"),
                ),
            )

        for rp in payload.get("recent_positions", []):
            conn.execute(
                """
                INSERT INTO recent_positions (book_id, chapter_index, char_offset, snippet, updated_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (
                    rp["book_id"],
                    rp["chapter_index"],
                    rp.get("char_offset", 0),
                    rp.get("snippet", ""),
                    rp.get("updated_at") or utc_now(),
                ),
            )

        for s in payload.get("sessions", []):
            conn.execute(
                """
                INSERT INTO sessions (
                    id, book_id, chapter_id, started_at, ended_at, active_seconds,
                    chars_typed, correct_chars, errors, wpm, raw_wpm, accuracy,
                    missed_keys_json, missed_words_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    s["id"],
                    s["book_id"],
                    s.get("chapter_id"),
                    s["started_at"],
                    s["ended_at"],
                    s.get("active_seconds", 0),
                    s.get("chars_typed", 0),
                    s.get("correct_chars", 0),
                    s.get("errors", 0),
                    s.get("wpm", 0),
                    s.get("raw_wpm", 0),
                    s.get("accuracy", 100),
                    s.get("missed_keys_json", "{}"),
                    s.get("missed_words_json", "{}"),
                ),
            )

        for k in payload.get("key_stats", []):
            conn.execute(
                """
                INSERT INTO key_stats (key_char, attempts, errors, wrong_keys_json, updated_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (
                    k["key_char"],
                    k.get("attempts", 0),
                    k.get("errors", 0),
                    k.get("wrong_keys_json") or json.dumps(k.get("wrong_keys") or {}),
                    k.get("updated_at") or utc_now(),
                ),
            )

        for st in payload.get("settings", []):
            if st["key"] in DEFAULT_SETTINGS:
                conn.execute(
                    "INSERT INTO settings (key, value_json) VALUES (?, ?)",
                    (st["key"], st["value_json"]),
                )
        # Ensure any newly introduced default keys exist
        for key, value in DEFAULT_SETTINGS.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value_json) VALUES (?, ?)",
                (key, json.dumps(value)),
            )

        conn.execute("PRAGMA foreign_keys = ON;")
        conn.commit()
        return {
            "books": len(payload.get("books", [])),
            "chapters": len(payload.get("chapters", [])),
            "sessions": len(payload.get("sessions", [])),
            "key_stats": len(payload.get("key_stats", [])),
        }
    finally:
        conn.close()
