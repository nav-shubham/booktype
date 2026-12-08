"""Unit and integration checks for BookType."""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import db
import library
from app import app


class BookTypeUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp_dir.name) / "test.db"
        db.init_db(self.db_path)

    def tearDown(self) -> None:
        self.tmp_dir.cleanup()

    def test_clean_and_chapter_detection_skips_toc(self) -> None:
        sample = (
            "Project Gutenberg Header\n"
            "*** START OF THE PROJECT GUTENBERG EBOOK SAMPLE BOOK ***\n\n"
            "CONTENTS\n\n"
            "CHAPTER I. The Beginning\n"
            "CHAPTER II. The Middle\n\n"
            "CHAPTER I. The Beginning\n\n"
            "It was a bright cold day in April, and the clocks were striking thirteen.\n"
            "This line was hard wrapped in the original text file and should collapse\n"
            "cleanly into a single paragraph without extra line breaks inside.\n\n"
            "Second paragraph here with plenty of words so that the chapter exceeds\n"
            "the minimum body threshold and is recognized as a real chapter rather\n"
            "than a table of contents entry.\n\n"
            "CHAPTER II. The Middle\n\n"
            "Another substantial chapter paragraph with enough text to ensure that\n"
            "chapter detection keeps both chapters intact and cleanly separated.\n\n"
            "*** END OF THE PROJECT GUTENBERG EBOOK SAMPLE BOOK ***\n"
            "License text that must be stripped.\n"
        )
        chapters = library.process_plain_text(sample, strip_gutenberg=True)
        self.assertEqual(len(chapters), 2)
        self.assertEqual(chapters[0]["title"], "CHAPTER I. The Beginning")
        self.assertIn("should collapse cleanly into a single paragraph", chapters[0]["content"])
        self.assertNotIn("License text", chapters[1]["content"])

    def test_fixed_size_section_fallback(self) -> None:
        para = "Word " * 500  # ~2500 chars
        raw = "\n\n".join([para.strip() for _ in range(12)])  # ~30,000 chars, no headings
        chapters = library.process_plain_text(raw, strip_gutenberg=False)
        self.assertGreaterEqual(len(chapters), 2)
        self.assertTrue(chapters[0]["title"].startswith("Section "))

    def test_epub_parsing(self) -> None:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr(
                "META-INF/container.xml",
                '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
                '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
            )
            zf.writestr(
                "OEBPS/content.opf",
                '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0">'
                '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Test EPUB</dc:title><dc:creator>Ada Lovelace</dc:creator></metadata>'
                "<manifest>"
                '<item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>'
                '<item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>'
                "</manifest>"
                "<spine><itemref idref=\"ch1\"/><itemref idref=\"ch2\"/></spine></package>",
            )
            zf.writestr(
                "OEBPS/ch1.xhtml",
                "<html><body><h1>Chapter 1</h1><p>First chapter paragraph with enough words to pass the minimum length filter easily.</p></body></html>",
            )
            zf.writestr(
                "OEBPS/ch2.xhtml",
                "<html><body><h1>Chapter 2</h1><p>Second chapter paragraph with enough words to pass the minimum length filter easily.</p></body></html>",
            )

        title, author, chapters = library.parse_epub_bytes(buf.getvalue(), "fallback")
        self.assertEqual(title, "Test EPUB")
        self.assertEqual(author, "Ada Lovelace")
        self.assertEqual(len(chapters), 2)

    def test_cache_validation_rejects_html_error(self) -> None:
        bad = Path(self.tmp_dir.name) / "bad.txt"
        bad.write_text("<!DOCTYPE html><html><head><title>404 Not Found</title></head></html>" + " " * 600, encoding="utf-8")
        self.assertFalse(library.is_valid_cached_text(bad))

        good = Path(self.tmp_dir.name) / "good.txt"
        good.write_text("This is a real plain text book content. " * 30, encoding="utf-8")
        self.assertTrue(library.is_valid_cached_text(good))

    def test_progress_session_and_export_import(self) -> None:
        book_id = db.save_book_and_chapters(
            title="Test Book",
            author="Author",
            source="upload_txt",
            chapters=[
                {"title": "Chapter 1", "content": "Hello world.\nSecond paragraph."},
                {"title": "Chapter 2", "content": "Next chapter content."},
            ],
            db_path=self.db_path,
        )
        book = db.get_book_with_chapters(book_id, db_path=self.db_path)
        self.assertIsNotNone(book)
        ch_id = book["chapters"][0]["id"]

        db.save_progress(book_id=book_id, chapter_index=0, char_offset=12, completed=False, db_path=self.db_path)
        db.save_progress(book_id=book_id, chapter_index=1, char_offset=5, completed=False, db_path=self.db_path)

        # Per-chapter progress: Chapter 0 must retain offset 12 even after Chapter 1 is saved
        book_after = db.get_book_with_chapters(book_id, db_path=self.db_path)
        self.assertEqual(book_after["chapters"][0]["char_offset"], 12)
        self.assertEqual(book_after["chapters"][1]["char_offset"], 5)

        recent = db.list_recent_positions(20, db_path=self.db_path)
        self.assertEqual(len(recent), 2)
        self.assertEqual(recent[0]["chapter_index"], 1)
        self.assertEqual(recent[1]["chapter_index"], 0)
        self.assertEqual(recent[1]["char_offset"], 12)
        self.assertTrue(len(recent[1]["snippet"]) > 0)

        db.record_session(
            book_id=book_id,
            chapter_id=ch_id,
            started_at="2026-12-07T06:00:00+00:00",
            ended_at="2026-12-07T06:01:00+00:00",
            active_seconds=30.0,
            chars_typed=150,
            correct_chars=145,
            errors=5,
            wpm=58.0,
            raw_wpm=60.0,
            accuracy=96.7,
            missed_keys={"e → r": 2},
            missed_words={"Hello": 1},
            key_attempts={"e": {"attempts": 20, "errors": 2, "wrong_keys": {"r": 2}}},
            db_path=self.db_path,
        )

        stats = db.get_history_stats(db_path=self.db_path)
        self.assertEqual(stats["key_stats"][0]["wrong_keys"], {"r": 2})
        self.assertNotIn("stop_on_error", db.get_settings(db_path=self.db_path))

        exported = db.export_all_data(db_path=self.db_path)
        self.assertEqual(len(exported["books"]), 1)
        self.assertEqual(len(exported["sessions"]), 1)
        self.assertEqual(len(exported["recent_positions"]), 2)

        # Import into fresh DB
        db2_path = Path(self.tmp_dir.name) / "test2.db"
        db.init_db(db2_path)
        summary = db.import_all_data(exported, db_path=db2_path)
        self.assertEqual(summary["books"], 1)
        self.assertEqual(summary["sessions"], 1)
        restored_book = db.get_book_with_chapters(book_id, db_path=db2_path)
        self.assertEqual(restored_book["chapters"][0]["char_offset"], 12)
        self.assertEqual(restored_book["chapters"][1]["char_offset"], 5)
        self.assertEqual(len(db.list_recent_positions(20, db_path=db2_path)), 2)
        restored_stats = db.get_history_stats(db_path=db2_path)
        self.assertEqual(restored_stats["key_stats"][0]["wrong_keys"], {"r": 2})


if __name__ == "__main__":
    unittest.main()
