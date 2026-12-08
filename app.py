"""BookType Flask server and JSON API."""

from __future__ import annotations

import json
import os
import time
from typing import Any

from flask import Flask, Response, jsonify, render_template, request

import db
import library

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 50 * 1024 * 1024  # 50 MB upload cap
app.config["TEMPLATES_AUTO_RELOAD"] = True
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0
ASSET_VERSION = str(int(time.time()))
db.init_db()


@app.after_request
def _disable_static_cache(response: Response) -> Response:
    if response.mimetype in ("text/html", "text/css", "application/javascript", "text/javascript"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    return response


def _parse_json_body() -> dict[str, Any]:
    """Parse JSON even when sent via navigator.sendBeacon (text/plain)."""
    data = request.get_json(silent=True)
    if isinstance(data, dict):
        return data
    raw = request.get_data(as_text=True) or ""
    if raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            pass
    return {}


@app.route("/")
def index() -> str:
    return render_template("index.html", asset_v=ASSET_VERSION)


@app.route("/api/health")
def api_health() -> Response:
    return jsonify({"status": "ok"})


@app.route("/api/books", methods=["GET"])
def api_list_books() -> Response:
    books = db.list_books()
    settings = db.get_settings()
    recent_positions = db.list_recent_positions(20)
    return jsonify({"books": books, "settings": settings, "recent_positions": recent_positions})


@app.route("/api/recent-positions", methods=["GET"])
def api_recent_positions() -> Response:
    return jsonify({"recent_positions": db.list_recent_positions(20)})


@app.route("/api/books/seed", methods=["POST"])
def api_seed_books() -> tuple[Response, int]:
    seeded = 0
    errors: list[str] = []
    for item in library.SEED_CLASSICS:
        if db.get_book_by_gutenberg_id(item["gutenberg_id"]):
            continue
        try:
            library.import_gutenberg_book(
                item["gutenberg_id"],
                title=item["title"],
                author=item["author"],
            )
            seeded += 1
        except library.LibraryError as exc:
            errors.append(f"{item['title']}: {exc}")

    status = 200 if not errors or seeded > 0 else 502
    return jsonify({"seeded": seeded, "errors": errors, "books": db.list_books()}), status


@app.route("/api/books/<int:book_id>", methods=["GET"])
def api_get_book(book_id: int) -> tuple[Response, int]:
    book = db.get_book_with_chapters(book_id)
    if not book:
        return jsonify({"error": "Book not found."}), 404
    return jsonify({"book": book}), 200


@app.route("/api/books/<int:book_id>", methods=["DELETE"])
def api_delete_book(book_id: int) -> tuple[Response, int]:
    deleted = db.delete_book(book_id)
    if not deleted:
        return jsonify({"error": "Book not found."}), 404
    return jsonify({"deleted": True}), 200


@app.route("/api/books/<int:book_id>/chapters/<int:chapter_index>", methods=["GET"])
def api_get_chapter(book_id: int, chapter_index: int) -> tuple[Response, int]:
    book = db.get_book_with_chapters(book_id)
    if not book:
        return jsonify({"error": "Book not found."}), 404
    chapter = db.get_chapter(book_id, chapter_index)
    if not chapter:
        return jsonify({"error": "Chapter not found."}), 404
    return jsonify({"chapter": chapter, "book": book}), 200


@app.route("/api/books/<int:book_id>/progress", methods=["POST"])
def api_save_progress(book_id: int) -> tuple[Response, int]:
    data = _parse_json_body()
    if "chapter_index" not in data or "char_offset" not in data:
        return jsonify({"error": "chapter_index and char_offset are required."}), 400
    try:
        chapter_index = int(data["chapter_index"])
        char_offset = int(data["char_offset"])
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid chapter_index or char_offset."}), 400

    completed = bool(data.get("completed", False))
    saved = db.save_progress(
        book_id=book_id,
        chapter_index=chapter_index,
        char_offset=char_offset,
        completed=completed,
    )
    if not saved:
        return jsonify({"error": "Book or chapter not found."}), 404
    return jsonify({"progress": saved, "recent_positions": db.list_recent_positions(20)}), 200


@app.route("/api/gutendex", methods=["GET"])
def api_gutendex_search() -> tuple[Response, int]:
    query = request.args.get("q", "")
    try:
        page = int(request.args.get("page", 1))
    except ValueError:
        page = 1

    try:
        data = library.search_gutendex(query=query, page=page)
        return jsonify(data), 200
    except library.LibraryError as exc:
        return jsonify({"error": str(exc)}), 502


@app.route("/api/gutendex/import", methods=["POST"])
def api_gutendex_import() -> tuple[Response, int]:
    data = _parse_json_body()
    if "gutenberg_id" not in data:
        return jsonify({"error": "gutenberg_id is required."}), 400
    try:
        gutenberg_id = int(data["gutenberg_id"])
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid gutenberg_id."}), 400

    try:
        book = library.import_gutenberg_book(
            gutenberg_id=gutenberg_id,
            title=data.get("title"),
            author=data.get("author"),
        )
        return jsonify({"book": book}), 200
    except library.LibraryError as exc:
        return jsonify({"error": str(exc)}), 502


@app.route("/api/upload", methods=["POST"])
def api_upload_book() -> tuple[Response, int]:
    uploaded = request.files.get("file")
    if not uploaded or not uploaded.filename:
        return jsonify({"error": "Please select a .txt or .epub file."}), 400

    title = request.form.get("title")
    author = request.form.get("author")
    try:
        book = library.import_uploaded_file(
            filename=uploaded.filename,
            raw_bytes=uploaded.read(),
            title_override=title,
            author_override=author,
        )
        return jsonify({"book": book}), 201
    except library.LibraryError as exc:
        return jsonify({"error": str(exc)}), 400


@app.route("/api/sessions", methods=["POST"])
def api_record_session() -> tuple[Response, int]:
    data = _parse_json_body()
    required = ("book_id", "started_at", "ended_at", "active_seconds", "chars_typed", "correct_chars", "errors", "wpm", "raw_wpm", "accuracy")
    if any(k not in data for k in required):
        return jsonify({"error": "Missing required session fields."}), 400

    try:
        session_id = db.record_session(
            book_id=int(data["book_id"]),
            chapter_id=int(data["chapter_id"]) if data.get("chapter_id") is not None else None,
            started_at=str(data["started_at"]),
            ended_at=str(data["ended_at"]),
            active_seconds=float(data["active_seconds"]),
            chars_typed=int(data["chars_typed"]),
            correct_chars=int(data["correct_chars"]),
            errors=int(data["errors"]),
            wpm=float(data["wpm"]),
            raw_wpm=float(data["raw_wpm"]),
            accuracy=float(data["accuracy"]),
            missed_keys=data.get("missed_keys") or {},
            missed_words=data.get("missed_words") or {},
            key_attempts=data.get("key_attempts") or {},
        )
        return jsonify({"session_id": session_id}), 201
    except (TypeError, ValueError) as exc:
        return jsonify({"error": f"Invalid session data: {exc}"}), 400


@app.route("/api/stats", methods=["GET"])
def api_stats() -> Response:
    return jsonify(db.get_history_stats())


@app.route("/api/settings", methods=["GET", "POST"])
def api_settings() -> tuple[Response, int]:
    if request.method == "GET":
        return jsonify({"settings": db.get_settings()}), 200
    data = _parse_json_body()
    updated = db.update_settings(data)
    return jsonify({"settings": updated}), 200


@app.route("/api/export", methods=["GET"])
def api_export() -> Response:
    payload = db.export_all_data()
    body = json.dumps(payload, indent=2, ensure_ascii=False)
    return Response(
        body,
        mimetype="application/json",
        headers={"Content-Disposition": 'attachment; filename="booktype-backup.json"'},
    )


@app.route("/api/import", methods=["POST"])
def api_import() -> tuple[Response, int]:
    payload: dict[str, Any] | None = None
    if "file" in request.files and request.files["file"].filename:
        try:
            payload = json.loads(request.files["file"].read().decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            return jsonify({"error": f"Invalid JSON file: {exc}"}), 400
    else:
        parsed = _parse_json_body()
        if parsed:
            payload = parsed

    if not payload:
        return jsonify({"error": "No JSON backup data provided."}), 400

    try:
        summary = db.import_all_data(payload)
        return jsonify({"imported": summary, "settings": db.get_settings()}), 200
    except (ValueError, KeyError, TypeError) as exc:
        return jsonify({"error": str(exc)}), 400


def bootstrap() -> None:
    """Initialize SQLite schema and seed starter classics if library is empty."""
    db.init_db()
    library.seed_default_books()


if __name__ == "__main__":
    bootstrap()
    port = int(os.environ.get("BOOKTYPE_PORT", "5000"))
    print(f"BookType running at http://127.0.0.1:{port}")
    app.run(host="127.0.0.1", port=port, debug=False)
