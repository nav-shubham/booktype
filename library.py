"""Book discovery, downloading, caching, EPUB/TXT parsing, and text cleaning for BookType."""

from __future__ import annotations

import io
import re
import zipfile
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

import requests
from bs4 import BeautifulSoup

import db

CACHE_DIR = Path(__file__).resolve().parent / "data" / "cache"
GUTENDEX_BASE = "https://gutendex.com/books/"
USER_AGENT = "BookType/1.0 (local-first typing practice app)"
REQUEST_HEADERS = {"User-Agent": USER_AGENT, "Accept": "application/json, text/plain;q=0.9, */*;q=0.8"}

SEED_CLASSICS: list[dict[str, Any]] = [
    {"gutenberg_id": 1342, "title": "Pride and Prejudice", "author": "Jane Austen"},
    {"gutenberg_id": 1661, "title": "The Adventures of Sherlock Holmes", "author": "Arthur Conan Doyle"},
    {"gutenberg_id": 11, "title": "Alice's Adventures in Wonderland", "author": "Lewis Carroll"},
    {"gutenberg_id": 84, "title": "Frankenstein; Or, The Modern Prometheus", "author": "Mary Wollstonecraft Shelley"},
    {"gutenberg_id": 345, "title": "Dracula", "author": "Bram Stoker"},
]

_CHAPTER_HEADING_RE = re.compile(
    r"^(?:"
    r"(?:CHAPTER|Chapter)\s+(?:[IVXLCDM]+|\d+|ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE|TEN|"
    r"ELEVEN|TWELVE|THIRTEEN|FOURTEEN|FIFTEEN|SIXTEEN|SEVENTEEN|EIGHTEEN|NINETEEN|TWENTY|[A-Z][a-z]+)\b.*"
    r"|"
    r"(?:PART|Part|BOOK|Book|VOLUME|Volume|STAVE|Stave|LETTER|Letter|ACT|Act|CANTO|Canto|SECTION|Section)\s+"
    r"(?:[IVXLCDM]+|\d+|ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE|TEN)\b.*"
    r")$"
)

_ROMAN_PREFIX_RE = re.compile(r"^([IVXLCDM]{1,7})\.\s+([A-Z][A-Za-z0-9 ,;:'\"?!\-]{1,80})$")


class LibraryError(Exception):
    """Raised when fetching, caching, or parsing a book fails."""


def decode_text_bytes(raw: bytes) -> str:
    """Decode bytes with common text encodings without raising on minor encoding quirks."""
    for encoding in ("utf-8-sig", "utf-8", "cp1252", "latin-1"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def is_valid_cached_text(path: Path) -> bool:
    """Verify a cached text file exists, is non-empty, and is not an HTML error page."""
    if not path.is_file():
        return False
    try:
        size = path.stat().st_size
        if size < 512:
            return False
        raw = path.read_bytes()
        sample = decode_text_bytes(raw[:2048]).lstrip().lower()
        if sample.startswith("<!doctype html") or sample.startswith("<html"):
            return False
        if "<head>" in sample and "<title>" in sample and ("404" in sample or "403" in sample or "error" in sample):
            return False
        return True
    except OSError:
        return False


def strip_gutenberg_boilerplate(text: str) -> str:
    """Remove Project Gutenberg header, license, and footer blocks."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")

    start_patterns = [
        re.compile(r"\*\*\*\s*START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*", re.IGNORECASE),
        re.compile(r"\*END\*THE SMALL PRINT![^\n]*", re.IGNORECASE),
    ]
    start_pos = 0
    for pattern in start_patterns:
        match = pattern.search(normalized)
        if match:
            # Start after the marker line
            newline_after = normalized.find("\n", match.end())
            start_pos = newline_after + 1 if newline_after != -1 else match.end()
            break

    trimmed = normalized[start_pos:]

    end_patterns = [
        re.compile(r"\*\*\*\s*END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*", re.IGNORECASE),
        re.compile(r"^\s*End of (?:the )?Project Gutenberg(?:'s)? E(?:Book|Text)\b", re.IGNORECASE | re.MULTILINE),
    ]
    end_pos = len(trimmed)
    for pattern in end_patterns:
        match = pattern.search(trimmed)
        if match and match.start() > len(trimmed) * 0.1:
            end_pos = min(end_pos, match.start())

    return trimmed[:end_pos].strip()


def _is_heading_line(line: str) -> bool:
    s = line.strip()
    if not s or len(s) > 110:
        return False
    if _CHAPTER_HEADING_RE.match(s):
        return True
    if _ROMAN_PREFIX_RE.match(s):
        return True
    return False


def normalize_paragraphs(text: str) -> list[str]:
    """Collapse hard-wrapped lines into clean paragraphs while keeping headings distinct."""
    cleaned = (
        text.replace("\r\n", "\n")
        .replace("\r", "\n")
        .replace("\ufeff", "")
        .replace("\u200b", "")
        .replace("\u00a0", " ")
        .replace("\t", " ")
    )

    # Split into blank-line-delimited blocks
    raw_blocks = re.split(r"\n\s*\n+", cleaned)
    paragraphs: list[str] = []

    for block in raw_blocks:
        lines = [re.sub(r" {2,}", " ", ln.strip()) for ln in block.splitlines()]
        lines = [ln for ln in lines if ln]
        if not lines:
            continue

        # Skip pure decorative dividers like "* * * * *" or "---"
        joined_check = " ".join(lines)
        if re.fullmatch(r"[\*\-_~=.\s]{3,}", joined_check):
            continue

        # If a block has multiple heading lines (e.g., a single-newline Table of Contents),
        # keep each line separate so chapter detection can filter the TOC cluster cleanly.
        heading_count = sum(1 for ln in lines if _is_heading_line(ln))
        if heading_count >= 2:
            for ln in lines:
                paragraphs.append(ln)
            continue

        # If a block begins with a chapter heading line followed by prose/subtitle,
        # keep the heading separate unless the second line looks like a short chapter subtitle.
        if _is_heading_line(lines[0]):
            if len(lines) == 1:
                paragraphs.append(lines[0])
                continue
            if len(lines) == 2 and len(lines[1]) <= 80 and not lines[1].endswith((".", ",", ";", "!", "?")):
                paragraphs.append(f"{lines[0]} — {lines[1]}")
                continue
            paragraphs.append(lines[0])
            rest = re.sub(r" {2,}", " ", " ".join(lines[1:])).strip()
            if rest:
                paragraphs.append(rest)
            continue

        para = re.sub(r" {2,}", " ", " ".join(lines)).strip()
        if para:
            paragraphs.append(para)

    return paragraphs


def split_into_chapters(paragraphs: list[str], fallback_title: str = "Section") -> list[dict[str, str]]:
    """Detect chapters in cleaned paragraphs, falling back to fixed-size sections."""
    if not paragraphs:
        return [{"title": f"{fallback_title} 1", "content": ""}]

    # Identify candidate heading paragraph indices
    heading_indices: list[int] = [i for i, p in enumerate(paragraphs) if _is_heading_line(p)]

    # Filter out Table of Contents clusters where headings appear right next to each other
    # with tiny content (< 100 chars) between them.
    real_headings: list[int] = []
    if len(heading_indices) >= 2:
        for idx_pos, p_idx in enumerate(heading_indices):
            is_last = idx_pos == len(heading_indices) - 1
            next_p_idx = heading_indices[idx_pos + 1] if not is_last else len(paragraphs)
            between_chars = sum(len(paragraphs[k]) for k in range(p_idx + 1, next_p_idx))
            min_required = 40 if is_last else 100
            if between_chars >= min_required:
                real_headings.append(p_idx)

    chapters: list[dict[str, str]] = []
    if len(real_headings) >= 2:
        # Keep substantial prose preamble before any TOC/first chapter (e.g. a real Preface)
        preamble_limit = heading_indices[0] if heading_indices else real_headings[0]
        preamble = [p for p in paragraphs[:preamble_limit] if p]
        preamble_text = "\n".join(preamble).strip()
        if len(preamble_text) > 800:
            chapters.append({"title": "Preface / Front Matter", "content": preamble_text})

        for i, h_idx in enumerate(real_headings):
            end_idx = real_headings[i + 1] if i + 1 < len(real_headings) else len(paragraphs)
            title = paragraphs[h_idx].strip()
            body_paras = [p for p in paragraphs[h_idx + 1 : end_idx] if p]
            # Include heading or start directly with body; keeping body clean with optional title prefix?
            # Keeping body paragraphs cleanly (and showing chapter title in header) feels best,
            # or if body is short include title. Let's include body_paras if non-empty.
            content = "\n".join(body_paras).strip()
            if content:
                chapters.append({"title": title[:120], "content": content})

    if len(chapters) >= 2:
        return chapters

    # Fallback: fixed-size sections (~12,000 chars each, split at paragraph boundaries)
    target_chars = 12000
    sections: list[dict[str, str]] = []
    current_paras: list[str] = []
    current_len = 0

    for para in paragraphs:
        if current_paras and current_len + len(para) > target_chars:
            sections.append(
                {
                    "title": f"{fallback_title} {len(sections) + 1}",
                    "content": "\n".join(current_paras),
                }
            )
            current_paras = [para]
            current_len = len(para)
        else:
            current_paras.append(para)
            current_len += len(para) + 1

    if current_paras:
        sections.append(
            {
                "title": f"{fallback_title} {len(sections) + 1}",
                "content": "\n".join(current_paras),
            }
        )

    return sections or [{"title": f"{fallback_title} 1", "content": ""}]


def process_plain_text(raw_text: str, *, strip_gutenberg: bool = True) -> list[dict[str, str]]:
    """Run full cleaning and chapter splitting on raw book text."""
    body = strip_gutenberg_boilerplate(raw_text) if strip_gutenberg else raw_text
    paragraphs = normalize_paragraphs(body)
    return split_into_chapters(paragraphs)


def _pick_plain_text_urls(formats: dict[str, str], gutenberg_id: int) -> list[str]:
    """Order candidate plain-text download URLs from Gutendex metadata + standard mirrors."""
    candidates: list[str] = []
    preferred_keys = (
        "text/plain; charset=utf-8",
        "text/plain; charset=us-ascii",
        "text/plain; charset=iso-8859-1",
        "text/plain",
    )
    for key in preferred_keys:
        url = formats.get(key)
        if url and not url.lower().endswith(".zip") and url not in candidates:
            candidates.append(url)

    for key, url in formats.items():
        if key.startswith("text/plain") and url and not url.lower().endswith(".zip") and url not in candidates:
            candidates.append(url)

    for fallback in (
        f"https://www.gutenberg.org/cache/epub/{gutenberg_id}/pg{gutenberg_id}.txt",
        f"https://www.gutenberg.org/files/{gutenberg_id}/{gutenberg_id}-0.txt",
        f"https://www.gutenberg.org/files/{gutenberg_id}/{gutenberg_id}.txt",
    ):
        if fallback not in candidates:
            candidates.append(fallback)
    return candidates


def search_gutendex(query: str = "", page: int = 1) -> dict[str, Any]:
    """Search or browse Project Gutenberg books via Gutendex."""
    params: dict[str, Any] = {"page": max(1, int(page))}
    if query.strip():
        params["search"] = query.strip()

    try:
        resp = requests.get(GUTENDEX_BASE, params=params, headers=REQUEST_HEADERS, timeout=25)
        resp.raise_for_status()
        data = resp.json()
    except requests.RequestException as exc:
        raise LibraryError(f"Could not reach Gutendex API: {exc}") from exc
    except ValueError as exc:
        raise LibraryError("Gutendex returned invalid JSON.") from exc

    existing_ids = {b["gutenberg_id"] for b in db.list_books() if b.get("gutenberg_id") is not None}

    results = []
    for item in data.get("results", []):
        authors = ", ".join(a.get("name", "") for a in item.get("authors", []) if a.get("name")) or "Unknown Author"
        formats = item.get("formats") or {}
        has_plain = any(k.startswith("text/plain") and not v.lower().endswith(".zip") for k, v in formats.items())
        gid = item.get("id")
        results.append(
            {
                "gutenberg_id": gid,
                "title": item.get("title") or "Untitled",
                "author": authors,
                "download_count": item.get("download_count", 0),
                "languages": item.get("languages", []),
                "subjects": (item.get("subjects") or [])[:3],
                "has_plain_text": has_plain,
                "in_library": gid in existing_ids,
            }
        )

    return {
        "count": data.get("count", 0),
        "next": bool(data.get("next")),
        "previous": bool(data.get("previous")),
        "page": max(1, int(page)),
        "results": results,
    }


def fetch_and_cache_gutenberg_text(
    gutenberg_id: int,
    formats: dict[str, str] | None = None,
    title_hint: str | None = None,
    author_hint: str | None = None,
) -> tuple[str, str, str, Path]:
    """Download a Gutenberg plain-text book (or use valid local cache).

    Returns (title, author, raw_text, cache_path).
    """
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_path = CACHE_DIR / f"gutenberg_{gutenberg_id}.txt"

    title = title_hint or f"Gutenberg Book #{gutenberg_id}"
    author = author_hint or "Unknown Author"

    # Use valid local cache and never re-download
    if is_valid_cached_text(cache_path):
        raw_text = decode_text_bytes(cache_path.read_bytes())
        return title, author, raw_text, cache_path

    # Remove corrupted cache entry if present
    if cache_path.exists():
        try:
            cache_path.unlink()
        except OSError:
            pass

    if formats is None:
        try:
            meta_resp = requests.get(
                f"{GUTENDEX_BASE}{gutenberg_id}/", headers=REQUEST_HEADERS, timeout=15
            )
            if meta_resp.ok:
                meta = meta_resp.json()
                title = meta.get("title") or title
                authors = ", ".join(a.get("name", "") for a in meta.get("authors", []) if a.get("name"))
                if authors:
                    author = authors
                formats = meta.get("formats") or {}
            else:
                formats = {}
        except requests.RequestException:
            formats = {}

    urls = _pick_plain_text_urls(formats or {}, gutenberg_id)
    last_error: str = "No plain-text URLs available."

    for url in urls:
        try:
            resp = requests.get(url, headers=REQUEST_HEADERS, timeout=25)
            resp.raise_for_status()
            raw_bytes = resp.content
            if len(raw_bytes) < 512:
                last_error = f"Downloaded text from {url} was unexpectedly short."
                continue
            decoded = decode_text_bytes(raw_bytes)
            sample = decoded[:2048].lstrip().lower()
            if sample.startswith("<!doctype html") or sample.startswith("<html"):
                last_error = f"Server returned HTML instead of plain text at {url}."
                continue

            cache_path.write_bytes(raw_bytes)
            return title, author, decoded, cache_path
        except requests.RequestException as exc:
            last_error = str(exc)
            continue

    raise LibraryError(f"Failed to download Gutenberg #{gutenberg_id}: {last_error}")


def import_gutenberg_book(
    gutenberg_id: int,
    title: str | None = None,
    author: str | None = None,
) -> dict[str, Any]:
    """Download/cache a Gutenberg book, clean chapters, and save it to SQLite."""
    existing = db.get_book_by_gutenberg_id(gutenberg_id)
    if existing and existing.get("cache_path") and is_valid_cached_text(Path(existing["cache_path"])):
        return db.get_book_with_chapters(existing["id"]) or existing

    resolved_title, resolved_author, raw_text, cache_path = fetch_and_cache_gutenberg_text(
        gutenberg_id, title_hint=title, author_hint=author
    )
    chapters = process_plain_text(raw_text, strip_gutenberg=True)
    if not any(ch["content"].strip() for ch in chapters):
        raise LibraryError("Book text was empty after cleaning.")

    book_id = db.save_book_and_chapters(
        title=resolved_title,
        author=resolved_author,
        source="gutenberg",
        chapters=chapters,
        gutenberg_id=gutenberg_id,
        cache_path=str(cache_path),
    )
    book = db.get_book_with_chapters(book_id)
    if not book:
        raise LibraryError("Failed to persist imported book.")
    return book


def parse_epub_bytes(raw_bytes: bytes, fallback_title: str) -> tuple[str, str, list[dict[str, str]]]:
    """Extract title, author, and cleaned chapters from an EPUB byte stream."""
    title = fallback_title
    author = "Unknown Author"
    chapters: list[dict[str, str]] = []

    try:
        zf = zipfile.ZipFile(io.BytesIO(raw_bytes))
    except zipfile.BadZipFile as exc:
        raise LibraryError("Uploaded EPUB file is corrupted or not a valid ZIP archive.") from exc

    with zf:
        names = set(zf.namelist())
        opf_path: str | None = None

        if "META-INF/container.xml" in names:
            try:
                container_root = ET.fromstring(zf.read("META-INF/container.xml"))
                for elem in container_root.iter():
                    if elem.tag.endswith("rootfile") and elem.attrib.get("full-path"):
                        opf_path = elem.attrib["full-path"]
                        break
            except ET.ParseError:
                opf_path = None

        if not opf_path:
            opf_candidates = [n for n in names if n.lower().endswith(".opf")]
            opf_path = opf_candidates[0] if opf_candidates else None

        spine_files: list[str] = []
        if opf_path and opf_path in names:
            try:
                opf_root = ET.fromstring(zf.read(opf_path))
                opf_dir = str(Path(opf_path).parent)
                if opf_dir == ".":
                    opf_dir = ""

                for elem in opf_root.iter():
                    tag_lower = elem.tag.lower()
                    if tag_lower.endswith("title") and elem.text and elem.text.strip():
                        if title == fallback_title:
                            title = elem.text.strip()
                    elif tag_lower.endswith("creator") and elem.text and elem.text.strip():
                        if author == "Unknown Author":
                            author = elem.text.strip()

                manifest: dict[str, str] = {}
                for elem in opf_root.iter():
                    if elem.tag.lower().endswith("item"):
                        item_id = elem.attrib.get("id")
                        href = elem.attrib.get("href")
                        media = elem.attrib.get("media-type", "")
                        if item_id and href and ("html" in media or href.lower().endswith((".html", ".xhtml", ".htm"))):
                            full_href = f"{opf_dir}/{href}".lstrip("/") if opf_dir else href
                            manifest[item_id] = full_href

                for elem in opf_root.iter():
                    if elem.tag.lower().endswith("itemref"):
                        idref = elem.attrib.get("idref")
                        if idref and idref in manifest:
                            spine_files.append(manifest[idref])
            except ET.ParseError:
                spine_files = []

        if not spine_files:
            spine_files = sorted(
                n for n in names if n.lower().endswith((".xhtml", ".html", ".htm")) and "nav" not in n.lower()
            )

        all_paragraphs: list[str] = []
        spine_sections: list[dict[str, str]] = []

        for idx, file_path in enumerate(spine_files):
            if file_path not in names:
                continue
            html_text = decode_text_bytes(zf.read(file_path))
            soup = BeautifulSoup(html_text, "html.parser")
            for bad in soup(["script", "style", "head", "nav"]):
                bad.decompose()

            heading_el = soup.find(["h1", "h2", "h3"])
            sec_title = heading_el.get_text(" ", strip=True) if heading_el else f"Section {idx + 1}"

            paras: list[str] = []
            block_tags = soup.find_all(["p", "h1", "h2", "h3", "h4", "blockquote", "li"])
            if block_tags:
                for tag in block_tags:
                    txt = re.sub(r"\s+", " ", tag.get_text(" ", strip=True)).strip()
                    if txt and (not paras or paras[-1] != txt):
                        paras.append(txt)
            else:
                raw_txt = soup.get_text("\n")
                paras = normalize_paragraphs(raw_txt)

            # Filter out tiny cover/nav-only files
            joined = "\n".join(paras).strip()
            if len(joined) >= 60:
                all_paragraphs.extend(paras)
                # Remove duplicate leading title from body if identical
                body_paras = paras[1:] if paras and paras[0].strip() == sec_title and len(paras) > 1 else paras
                spine_sections.append({"title": sec_title[:120], "content": "\n".join(body_paras)})

        # Prefer explicit chapter splitting if the EPUB has standard chapter headings,
        # otherwise use spine sections (when >= 2 meaningful sections exist).
        detected = split_into_chapters(all_paragraphs)
        if len(detected) >= 2 and not detected[0]["title"].startswith("Section "):
            chapters = detected
        elif len(spine_sections) >= 2:
            chapters = spine_sections
        else:
            chapters = detected

    if not chapters or not any(ch["content"].strip() for ch in chapters):
        raise LibraryError("No readable text found inside EPUB file.")

    return title, author, chapters


def import_uploaded_file(
    filename: str,
    raw_bytes: bytes,
    title_override: str | None = None,
    author_override: str | None = None,
) -> dict[str, Any]:
    """Import a user-uploaded .txt or .epub book."""
    if not raw_bytes:
        raise LibraryError("Uploaded file is empty.")

    stem = Path(filename).stem.replace("_", " ").replace("-", " ").strip() or "Uploaded Book"
    ext = Path(filename).suffix.lower()

    if ext == ".txt":
        raw_text = decode_text_bytes(raw_bytes)
        chapters = process_plain_text(raw_text, strip_gutenberg=True)
        if not any(ch["content"].strip() for ch in chapters):
            raise LibraryError("Uploaded text file contains no readable text.")
        title = (title_override or "").strip() or stem
        author = (author_override or "").strip() or "Local Upload"
        source = "upload_txt"
    elif ext == ".epub":
        parsed_title, parsed_author, chapters = parse_epub_bytes(raw_bytes, fallback_title=stem)
        title = (title_override or "").strip() or parsed_title
        author = (author_override or "").strip() or parsed_author
        source = "upload_epub"
    else:
        raise LibraryError("Unsupported file type. Please upload a .txt or .epub file.")

    book_id = db.save_book_and_chapters(
        title=title,
        author=author,
        source=source,
        chapters=chapters,
        gutenberg_id=None,
        cache_path=None,
    )
    book = db.get_book_with_chapters(book_id)
    if not book:
        raise LibraryError("Failed to save uploaded book.")
    return book


def seed_default_books() -> dict[str, Any]:
    """Seed the library with starter classics if the database currently has no books."""
    if db.list_books():
        return {"seeded": 0, "errors": []}

    seeded = 0
    errors: list[str] = []
    for item in SEED_CLASSICS:
        try:
            import_gutenberg_book(
                item["gutenberg_id"],
                title=item["title"],
                author=item["author"],
            )
            seeded += 1
        except LibraryError as exc:
            errors.append(f"{item['title']}: {exc}")
    return {"seeded": seeded, "errors": errors}
