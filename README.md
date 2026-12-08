# BookType

A local-first, distraction-free typing practice studio where you type real public-domain books or your own `.txt` / `.epub` files chapter by chapter.

- **No accounts, no cloud**: everything lives in `data/booktype.db` (SQLite) and `data/cache/`.
- **Project Gutenberg via Gutendex**: search by title or author, browse popular classics, download and cache locally on the backend.
- **Book-like typing engine**: windowed rendering for 500+ page books, `Ctrl+Backspace` word erase, `Enter` across paragraph breaks, smart punctuation normalization, 5-second idle auto-pause, and Light / Sepia / Dark themes.
- **Stats & Insights**: live Net WPM, Raw WPM, Accuracy, session summaries (most-missed keys & words), WPM/Accuracy & daily practice charts, streak counter, QWERTY error heatmap, and full JSON export/import.

---

## Requirements

- **Python 3.11+**
- **[uv](https://docs.astral.sh/uv/)** installed and available on `PATH`

---

## Running on Windows

### PowerShell or Command Prompt

```powershell
cd D:\PythonTools\booktype
uv run app.py
```

### Git Bash

```bash
cd /d/PythonTools/booktype
uv run app.py
```

`uv` automatically creates the virtual environment and installs `flask`, `requests`, and `beautifulsoup4` from `pyproject.toml`.

Once running, open your browser to:

```text
http://127.0.0.1:5000
```

> **Optional port override**
> - PowerShell: `$env:BOOKTYPE_PORT="5050"; uv run app.py`
> - Git Bash: `BOOKTYPE_PORT=5050 uv run app.py`

On first launch, BookType seeds 5 starter classics (*Pride and Prejudice*, *The Adventures of Sherlock Holmes*, *Alice's Adventures in Wonderland*, *Frankenstein*, and *Dracula*) into `data/cache/` and `data/booktype.db`.

---

## Project Layout

```text
booktype/
├── app.py                  # Flask server, page & JSON API routes, startup bootstrap
├── db.py                   # SQLite schema (books, chapters, sessions, key_stats, settings)
├── library.py              # Gutendex search, Gutenberg caching, .txt/.epub parsing & cleaning
├── pyproject.toml          # uv project dependencies
├── templates/
│   └── index.html          # Single-page shell & modals
├── static/
│   ├── css/styles.css      # Light, Sepia, and Dark editorial themes
│   └── js/
│       ├── engine.js       # Windowed typing engine, caret, normalization, idle auto-pause
│       ├── stats.js        # SVG charts, QWERTY error heatmap, weak keys & tables
│       └── ui.js           # Library, Gutendex/Upload, Reader, Pause/Settings/Summary modals
└── data/                   # Created automatically at runtime (SQLite DB + cached books)
```

---

## Manual Test Checklist

1. **Starter Library & Resume Banner**
   - Launch `uv run app.py` and open `http://127.0.0.1:5000`.
   - Confirm the 5 seeded classics appear in **Your Library**.
2. **Typing Core & Controls**
   - Open *Alice's Adventures in Wonderland* and type the first couple of lines.
   - Type a wrong letter and verify it replaces the expected character in-place in red (no text shifting), shows `·` when Space is pressed over a letter, glides the caret past the red slot, ignores further keys visually (while still counting them as errors), and clears on `Backspace` or `Ctrl+Backspace`.
   - Type ~200 characters in a chapter, click another chapter in the sidebar, and verify:
     - Clicking another chapter shows a 10-second undo toast (`Opened ... Return to ...`) and preserves your previous chapter's saved position.
     - Clicking **Resume where I left off**, an entry in **Recent Positions**, or the browser Back button returns you to the exact character offset.
   - Test `Enter` at a `↵` paragraph break, and verify paste (`Ctrl+V`) is blocked.
   - Wait >5 seconds without typing and confirm the **Paused (idle)** badge appears and active timer freezes; resume typing and confirm it unpauses seamlessly.
3. **Settings & Themes**
   - Press `Esc` to open the pause menu → **Typing Settings**.
   - Toggle **Case-sensitive matching**, **Normalize fancy punctuation**, **Show caret indicator**, **Smooth gliding caret**, **Caret style** (`Bar` / `Underline` / `Block`), and switch between **Light**, **Sepia**, and **Dark** themes.
4. **Chapter Navigation & Session Summary**
   - Open the **Chapters** sidebar and jump to another chapter, then return.
   - Press `Esc` → **End & View Summary** and confirm Net WPM, Accuracy, Active Time, Most-Missed Keys, and Most-Missed Words appear.
5. **Persistence Across Restart**
   - Note your exact character progress in the book, stop the Flask server (`Ctrl+C`), restart with `uv run app.py`, refresh the browser, and click **Continue typing**. Confirm you resume at the exact character offset and **History & Stats** shows the saved session, charts, and keyboard heatmap.
6. **Gutendex Search, Cache & Upload**
   - Open **Gutenberg & Upload**, search for an author (e.g., *Verne*), download a book, and verify `data/cache/gutenberg_<id>.txt` is created.
   - Upload a local `.txt` or `.epub` file and verify it cleans paragraphs and detects chapters.
7. **JSON Backup**
   - On **History & Stats**, click **Export JSON**, then test **Import JSON** with that exported file.
