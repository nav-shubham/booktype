/**
 * BookType UI Controller
 * Coordinates library, Gutendex/upload, reader studio, pause/summary/settings modals, and stats.
 */

import { TypingEngine } from "./engine.js";
import { escapeHtml, formatDuration, renderStatsDashboard } from "./stats.js";

const FONT_STACKS = {
  serif: 'Georgia, "Palatino Linotype", "Book Antiqua", Palatino, serif',
  sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  mono: '"Cascadia Mono", Consolas, "Courier New", monospace',
};

const state = {
  view: "library",
  books: [],
  settings: {
    case_sensitive: true,
    normalize_punctuation: true,
    show_caret: true,
    smooth_caret: true,
    caret_style: "bar",
    font_family: "serif",
    font_size: 22,
    line_spacing: 1.75,
    theme: "sepia",
  },
  activeBook: null,
  activeChapter: null,
  sessionRecordedForCurrentRun: false,
  gutendexQuery: "",
  gutendexPage: 1,
  gutendexLoadedOnce: false,
};

let engine = null;

function showToast(message, isError = false) {
  const container = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${isError ? "is-error" : ""}`;
  el.textContent = message;
  container.appendChild(el);
  window.setTimeout(() => {
    el.remove();
  }, 3800);
}

async function apiJson(url, options = {}) {
  const resp = await fetch(url, options);
  let data = null;
  try {
    data = await resp.json();
  } catch {
    data = {};
  }
  if (!resp.ok) {
    throw new Error((data && data.error) || `Request failed (${resp.status})`);
  }
  return data;
}

function applyAppearanceSettings(settings) {
  const theme = settings.theme || "sepia";
  document.documentElement.setAttribute("data-theme", theme);

  const viewport = document.getElementById("text-viewport");
  if (viewport) {
    viewport.style.setProperty("--reader-font-family", FONT_STACKS[settings.font_family] || FONT_STACKS.serif);
    viewport.style.setProperty("--reader-font-size", `${settings.font_size || 22}px`);
    viewport.style.setProperty("--reader-line-height", String(settings.line_spacing || 1.75));
  }

  // Sync Settings modal controls
  document.getElementById("set-case-sensitive").checked = settings.case_sensitive !== false;
  document.getElementById("set-normalize-punct").checked = settings.normalize_punctuation !== false;
  document.getElementById("set-show-caret").checked = settings.show_caret !== false;
  document.getElementById("set-smooth-caret").checked = settings.smooth_caret !== false;
  document.getElementById("set-font-family").value = settings.font_family || "serif";
  document.getElementById("set-font-size").value = String(settings.font_size || 22);
  document.getElementById("val-font-size").textContent = String(settings.font_size || 22);
  document.getElementById("set-line-spacing").value = String(settings.line_spacing || 1.75);
  document.getElementById("val-line-spacing").textContent = String(settings.line_spacing || 1.75);

  document.querySelectorAll("#theme-segmented button").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.themeChoice === theme);
  });
  const caretStyle = settings.caret_style || "bar";
  document.querySelectorAll("#caret-style-segmented button").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.caretStyle === caretStyle);
  });

  if (engine) {
    engine.applySettings(settings);
  }
}

async function saveSettingPatch(patch) {
  state.settings = { ...state.settings, ...patch };
  applyAppearanceSettings(state.settings);
  try {
    const res = await apiJson("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (res.settings) {
      state.settings = res.settings;
      applyAppearanceSettings(state.settings);
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

async function switchView(nextView) {
  if (state.view === "reader" && nextView !== "reader") {
    await flushReaderStateOnLeave();
  }

  state.view = nextView;
  const appEl = document.getElementById("app");
  appEl.classList.toggle("in-reader", nextView === "reader");

  document.querySelectorAll(".view").forEach((el) => {
    el.classList.toggle("is-active", el.id === `view-${nextView}`);
  });
  document.querySelectorAll(".nav-link[data-nav]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.nav === nextView);
  });

  if (nextView === "library") {
    await loadLibrary();
  } else if (nextView === "browse" && !state.gutendexLoadedOnce) {
    await fetchGutendex("", 1);
  } else if (nextView === "stats") {
    await loadStats();
  } else if (nextView === "reader" && engine) {
    engine.setMenuPaused(false);
  }
}

/* ---------- Library ---------- */

function formatSourceLabel(source) {
  if (source === "gutenberg") return "Project Gutenberg";
  if (source === "upload_epub") return "EPUB Upload";
  if (source === "upload_txt") return "TXT Upload";
  return "Local Book";
}

function formatRelativeDate(isoStr) {
  if (!isoStr) return "Not started yet";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "Recently";
  const diffMin = Math.floor((Date.now() - d.getTime()) / 60000);
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return d.toLocaleDateString();
}

async function loadLibrary() {
  try {
    const data = await apiJson("/api/books");
    state.books = data.books || [];
    if (data.settings) {
      state.settings = data.settings;
      applyAppearanceSettings(state.settings);
    }
    renderLibrary();
  } catch (err) {
    showToast(`Failed to load library: ${err.message}`, true);
  }
}

function renderLibrary() {
  const grid = document.getElementById("library-grid");
  const emptyEl = document.getElementById("library-empty");
  const continueSec = document.getElementById("continue-section");
  const seedTopBtn = document.getElementById("btn-seed-classics");

  if (!state.books.length) {
    grid.innerHTML = "";
    emptyEl.classList.remove("hidden");
    continueSec.classList.add("hidden");
    seedTopBtn.classList.add("hidden");
    return;
  }

  emptyEl.classList.add("hidden");
  seedTopBtn.classList.toggle("hidden", state.books.length >= 5);

  const recentBook = state.books.find((b) => Boolean(b.last_read_at)) || state.books[0];
  if (recentBook) {
    continueSec.classList.remove("hidden");
    document.getElementById("continue-title").textContent = recentBook.title;
    const chLabel = `Chapter ${(recentBook.current_chapter_index || 0) + 1} of ${recentBook.total_chapters || 1}`;
    document.getElementById("continue-subtitle").textContent = `${recentBook.author} · ${chLabel} · ${recentBook.percent_complete}% complete`;
    document.getElementById("continue-progress-fill").style.width = `${recentBook.percent_complete}%`;
    document.getElementById("continue-btn").onclick = () => openBook(recentBook.id);
  } else {
    continueSec.classList.add("hidden");
  }

  grid.innerHTML = state.books
    .map((b) => {
      const hasStarted = Boolean(b.last_read_at);
      return `
      <article class="book-card">
        <div class="book-card-top">
          <span class="book-source">${escapeHtml(formatSourceLabel(b.source))} · ${b.total_chapters} ch</span>
          <h3 class="book-title">${escapeHtml(b.title)}</h3>
          <p class="book-author">${escapeHtml(b.author)}</p>
        </div>
        <div>
          <div class="book-stats-row">
            <span>${b.percent_complete}% complete</span>
            <span>${escapeHtml(formatRelativeDate(b.last_read_at))}</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill" style="width: ${b.percent_complete}%"></div>
          </div>
        </div>
        <div class="book-card-actions">
          <button class="btn btn-primary btn-sm" data-open-book="${b.id}" type="button">
            ${hasStarted ? "Resume" : "Start"}
          </button>
          <button class="btn btn-danger-ghost" data-delete-book="${b.id}" type="button" title="Remove book">Delete</button>
        </div>
      </article>
    `;
    })
    .join("");

  grid.querySelectorAll("[data-open-book]").forEach((btn) => {
    btn.addEventListener("click", () => openBook(Number(btn.dataset.openBook)));
  });

  grid.querySelectorAll("[data-delete-book]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.deleteBook);
      const book = state.books.find((x) => x.id === id);
      if (!window.confirm(`Remove "${book?.title || "this book"}" and its saved progress?`)) return;
      try {
        await apiJson(`/api/books/${id}`, { method: "DELETE" });
        showToast("Book removed from library.");
        await loadLibrary();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}

async function seedStarterClassics(btnEl) {
  const prev = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = "Downloading classics…";
  try {
    const res = await apiJson("/api/books/seed", { method: "POST" });
    if (res.seeded > 0) {
      showToast(`Added ${res.seeded} starter classic${res.seeded === 1 ? "" : "s"}.`);
    }
    if (res.errors && res.errors.length) {
      showToast(`Some downloads failed: ${res.errors[0]}`, true);
    }
    await loadLibrary();
  } catch (err) {
    showToast(`Could not download classics: ${err.message}`, true);
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = prev;
  }
}

/* ---------- Browse Gutendex & Upload ---------- */

async function fetchGutendex(query, page = 1) {
  state.gutendexQuery = query;
  state.gutendexPage = page;

  const loadingEl = document.getElementById("gutendex-loading");
  const errorEl = document.getElementById("gutendex-error");
  const listEl = document.getElementById("gutendex-results");
  const pagEl = document.getElementById("gutendex-pagination");

  loadingEl.classList.remove("hidden");
  errorEl.classList.add("hidden");
  listEl.innerHTML = "";
  pagEl.classList.add("hidden");

  try {
    const params = new URLSearchParams({ q: query, page: String(page) });
    const data = await apiJson(`/api/gutendex?${params.toString()}`);
    state.gutendexLoadedOnce = true;
    renderGutendexResults(data);
  } catch (err) {
    document.getElementById("gutendex-error-msg").textContent = err.message;
    errorEl.classList.remove("hidden");
  } finally {
    loadingEl.classList.add("hidden");
  }
}

function renderGutendexResults(data) {
  const listEl = document.getElementById("gutendex-results");
  const pagEl = document.getElementById("gutendex-pagination");
  const items = data.results || [];

  if (!items.length) {
    listEl.innerHTML = `<p class="status-inline">No Project Gutenberg books matched your query.</p>`;
    return;
  }

  listEl.innerHTML = items
    .map(
      (b) => `
      <div class="gutendex-row">
        <div class="gutendex-meta">
          <div class="gutendex-title">${escapeHtml(b.title)}</div>
          <div class="gutendex-sub">
            ${escapeHtml(b.author)} · ${Number(b.download_count || 0).toLocaleString()} downloads
            ${b.languages?.length ? `· ${escapeHtml(b.languages.join(", ").toUpperCase())}` : ""}
          </div>
        </div>
        <div>
          ${
            b.in_library
              ? `<button class="btn btn-secondary btn-sm" data-open-gutenberg="${b.gutenberg_id}" type="button">Open in Library</button>`
              : `<button class="btn btn-primary btn-sm" data-import-gutenberg="${b.gutenberg_id}" data-title="${escapeHtml(
                  b.title
                )}" data-author="${escapeHtml(b.author)}" type="button">Download &amp; Add</button>`
          }
        </div>
      </div>
    `
    )
    .join("");

  listEl.querySelectorAll("[data-open-gutenberg]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const gid = Number(btn.dataset.openGutenberg);
      const match = state.books.find((x) => x.gutenberg_id === gid);
      if (match) {
        await openBook(match.id);
      } else {
        await loadLibrary();
        const refreshed = state.books.find((x) => x.gutenberg_id === gid);
        if (refreshed) await openBook(refreshed.id);
      }
    });
  });

  listEl.querySelectorAll("[data-import-gutenberg]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const gid = Number(btn.dataset.importGutenberg);
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Downloading…";
      try {
        const res = await apiJson("/api/gutendex/import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            gutenberg_id: gid,
            title: btn.dataset.title,
            author: btn.dataset.author,
          }),
        });
        showToast(`Added "${res.book.title}"`);
        btn.textContent = "Open in Library";
        btn.disabled = false;
        btn.classList.remove("btn-primary");
        btn.classList.add("btn-secondary");
        btn.onclick = () => openBook(res.book.id);
        await loadLibrary();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
        btn.textContent = "Retry Download";
      }
    });
  });

  pagEl.classList.remove("hidden");
  document.getElementById("gutendex-page-label").textContent = `Page ${data.page}`;
  document.getElementById("gutendex-prev").disabled = !data.previous;
  document.getElementById("gutendex-next").disabled = !data.next;
}

/* ---------- Reader & Typing ---------- */

async function openBook(bookId, chapterIndexOverride = null) {
  try {
    const bookRes = await apiJson(`/api/books/${bookId}`);
    const book = bookRes.book;
    state.activeBook = book;

    const targetChapter =
      chapterIndexOverride !== null ? chapterIndexOverride : book.current_chapter_index || 0;
    const chRes = await apiJson(`/api/books/${bookId}/chapters/${targetChapter}`);
    state.activeChapter = chRes.chapter;
    state.activeBook = chRes.book;
    state.sessionRecordedForCurrentRun = false;

    const startOffset =
      chapterIndexOverride !== null && chapterIndexOverride !== book.current_chapter_index
        ? 0
        : book.current_char_offset || 0;

    renderReaderChrome();
    await switchView("reader");

    // If user already completed 100% of this chapter earlier, reset to 0 on explicit re-open
    const initialOffset = startOffset >= state.activeChapter.content.length ? 0 : startOffset;
    engine.loadChapter(state.activeChapter.content, initialOffset, state.settings);

    // Hide chapter sidebar by default on narrow screens
    if (window.innerWidth < 900) {
      document.getElementById("chapter-sidebar").classList.add("is-collapsed");
    }
  } catch (err) {
    showToast(`Could not open book: ${err.message}`, true);
  }
}

function renderReaderChrome() {
  const book = state.activeBook;
  const ch = state.activeChapter;
  if (!book || !ch) return;

  document.getElementById("sidebar-book-title").textContent = book.title;
  document.getElementById("sidebar-book-author").textContent = book.author;
  document.getElementById("reader-book-label").textContent = book.title;
  document.getElementById("reader-chapter-label").textContent = ch.title;

  const listEl = document.getElementById("chapter-list");
  listEl.innerHTML = (book.chapters || [])
    .map(
      (c) => `
      <button class="chapter-item ${c.chapter_index === ch.chapter_index ? "is-active" : ""}" data-jump-chapter="${c.chapter_index}" type="button">
        <span>${escapeHtml(c.title)}</span>
        ${c.completed ? `<span class="chapter-check" title="Completed">✓</span>` : ""}
      </button>
    `
    )
    .join("");

  listEl.querySelectorAll("[data-jump-chapter]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const idx = Number(btn.dataset.jumpChapter);
      if (idx === state.activeChapter?.chapter_index) return;
      await flushReaderStateOnLeave();
      await openBook(state.activeBook.id, idx);
    });
  });
}

async function persistProgress(charOffset, completed = false, useBeacon = false) {
  if (!state.activeBook || !state.activeChapter) return;
  const url = `/api/books/${state.activeBook.id}/progress`;
  const payload = JSON.stringify({
    chapter_index: state.activeChapter.chapter_index,
    char_offset: charOffset,
    completed,
  });

  if (useBeacon && navigator.sendBeacon) {
    navigator.sendBeacon(url, new Blob([payload], { type: "application/json" }));
    return;
  }

  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
  } catch {
    // Non-fatal on background save
  }
}

async function recordCurrentSession(snapshot, useBeacon = false) {
  if (!state.activeBook || !state.activeChapter) return;
  if (!snapshot || snapshot.charsTyped < 5 || state.sessionRecordedForCurrentRun) return;
  state.sessionRecordedForCurrentRun = true;

  const payload = JSON.stringify({
    book_id: state.activeBook.id,
    chapter_id: state.activeChapter.id,
    started_at: snapshot.startedAt,
    ended_at: snapshot.endedAt,
    active_seconds: snapshot.activeSeconds,
    chars_typed: snapshot.charsTyped,
    correct_chars: snapshot.correctChars,
    errors: snapshot.errors,
    wpm: snapshot.wpm,
    raw_wpm: snapshot.rawWpm,
    accuracy: snapshot.accuracy,
    missed_keys: snapshot.missedKeys,
    missed_words: snapshot.missedWords,
    key_attempts: snapshot.keyAttempts,
  });

  if (useBeacon && navigator.sendBeacon) {
    navigator.sendBeacon("/api/sessions", new Blob([payload], { type: "application/json" }));
    return;
  }

  try {
    await apiJson("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
  } catch (err) {
    state.sessionRecordedForCurrentRun = false;
    showToast(`Could not save session stats: ${err.message}`, true);
  }
}

async function flushReaderStateOnLeave(useBeacon = false) {
  if (!engine || !state.activeBook || !state.activeChapter) return;
  const snap = engine.getSnapshot();
  await persistProgress(snap.charOffset, engine.chapterCompleted, useBeacon);
  if (snap.charsTyped >= 5 && !state.sessionRecordedForCurrentRun) {
    await recordCurrentSession(snap, useBeacon);
  }
}

function openPauseModal() {
  if (state.view !== "reader") return;
  const modal = document.getElementById("pause-modal");
  const isOpen = !modal.classList.contains("hidden");
  if (isOpen) {
    closePauseModal();
    return;
  }
  engine.setMenuPaused(true);
  const snap = engine.getSnapshot();
  persistProgress(snap.charOffset, false);
  document.getElementById("pause-modal-sub").textContent = `${state.activeBook?.title || ""} · ${
    state.activeChapter?.title || ""
  } (${snap.progressPct}%)`;
  modal.classList.remove("hidden");
  document.getElementById("pause-resume-btn").focus();
}

function closePauseModal() {
  document.getElementById("pause-modal").classList.add("hidden");
  if (state.view === "reader") {
    engine.setMenuPaused(false);
  }
}

function renderTopChips(containerEl, mapObj, emptyLabel) {
  const entries = Object.entries(mapObj || {}).sort((a, b) => b[1] - a[1]).slice(0, 8);
  if (!entries.length) {
    containerEl.innerHTML = `<span class="chip">${escapeHtml(emptyLabel)}</span>`;
    return;
  }
  containerEl.innerHTML = entries
    .map(([k, count]) => `<span class="chip">${escapeHtml(k)} × ${count}</span>`)
    .join("");
}

async function showSessionSummary(snapshot, isChapterComplete) {
  engine.setMenuPaused(true);
  await persistProgress(snapshot.charOffset, isChapterComplete);
  await recordCurrentSession(snapshot);

  if (isChapterComplete && state.activeBook) {
    const chEntry = state.activeBook.chapters?.find((c) => c.chapter_index === state.activeChapter.chapter_index);
    if (chEntry) chEntry.completed = 1;
    renderReaderChrome();
  }

  document.getElementById("summary-eyebrow").textContent = isChapterComplete ? "Chapter Complete" : "Session Summary";
  document.getElementById("summary-title").textContent = state.activeChapter?.title || "Typing Session";
  document.getElementById("sum-wpm").textContent = String(snapshot.wpm);
  document.getElementById("sum-acc").textContent = `${snapshot.accuracy}%`;
  document.getElementById("sum-time").textContent = formatDuration(snapshot.activeSeconds);
  document.getElementById("sum-chars").textContent = snapshot.charsTyped.toLocaleString();

  renderTopChips(document.getElementById("sum-missed-keys"), snapshot.missedKeys, "None — clean run!");
  renderTopChips(document.getElementById("sum-missed-words"), snapshot.missedWords, "No missed words");

  const nextIdx = (state.activeChapter?.chapter_index ?? 0) + 1;
  const hasNext = Boolean(state.activeBook && nextIdx < state.activeBook.total_chapters);
  const nextBtn = document.getElementById("summary-next-btn");
  nextBtn.classList.toggle("hidden", !hasNext);
  nextBtn.onclick = async () => {
    document.getElementById("summary-modal").classList.add("hidden");
    await openBook(state.activeBook.id, nextIdx);
  };

  const keepBtn = document.getElementById("summary-continue-btn");
  keepBtn.classList.toggle("hidden", isChapterComplete);

  document.getElementById("summary-modal").classList.remove("hidden");
}

/* ---------- Stats ---------- */

async function loadStats() {
  try {
    const data = await apiJson("/api/stats");
    renderStatsDashboard(data);
  } catch (err) {
    showToast(`Failed to load stats: ${err.message}`, true);
  }
}

/* ---------- Initialization ---------- */

function bindEvents() {
  // Navigation
  document.querySelectorAll("[data-nav]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.nav));
  });

  // Seed classics buttons
  document.getElementById("btn-seed-classics").addEventListener("click", (e) => seedStarterClassics(e.currentTarget));
  document.getElementById("btn-seed-empty").addEventListener("click", (e) => seedStarterClassics(e.currentTarget));

  // Upload form + drag-and-drop
  const fileInput = document.getElementById("upload-file");
  const dropZone = document.getElementById("file-drop-zone");
  const dropLabel = document.getElementById("file-drop-label");

  fileInput.addEventListener("change", () => {
    if (fileInput.files?.[0]) {
      dropLabel.textContent = `Selected: ${fileInput.files[0].name}`;
    }
  });

  dropZone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropZone.classList.add("is-dragover");
  });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("is-dragover"));
  dropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropZone.classList.remove("is-dragover");
    if (e.dataTransfer?.files?.length) {
      fileInput.files = e.dataTransfer.files;
      dropLabel.textContent = `Selected: ${e.dataTransfer.files[0].name}`;
    }
  });

  document.getElementById("upload-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!fileInput.files?.[0]) {
      showToast("Select a .txt or .epub file first.", true);
      return;
    }
    const submitBtn = document.getElementById("upload-submit");
    const statusEl = document.getElementById("upload-status");
    submitBtn.disabled = true;
    statusEl.textContent = "Cleaning text and detecting chapters…";
    try {
      const formData = new FormData(e.currentTarget);
      const res = await apiJson("/api/upload", { method: "POST", body: formData });
      showToast(`Imported "${res.book.title}" (${res.book.total_chapters} chapters)`);
      e.currentTarget.reset();
      dropLabel.textContent = "Choose a .txt or .epub file, or drop it here";
      statusEl.textContent = "";
      await openBook(res.book.id);
    } catch (err) {
      statusEl.textContent = err.message;
      showToast(err.message, true);
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Gutendex search & pagination
  document.getElementById("gutendex-search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    fetchGutendex(document.getElementById("gutendex-query").value, 1);
  });
  document.getElementById("gutendex-popular-btn").addEventListener("click", () => {
    document.getElementById("gutendex-query").value = "";
    fetchGutendex("", 1);
  });
  document.getElementById("gutendex-retry-btn").addEventListener("click", () => {
    fetchGutendex(state.gutendexQuery, state.gutendexPage);
  });
  document.getElementById("gutendex-prev").addEventListener("click", () => {
    if (state.gutendexPage > 1) fetchGutendex(state.gutendexQuery, state.gutendexPage - 1);
  });
  document.getElementById("gutendex-next").addEventListener("click", () => {
    fetchGutendex(state.gutendexQuery, state.gutendexPage + 1);
  });

  // Reader sidebar & pause controls
  const sidebar = document.getElementById("chapter-sidebar");
  document.getElementById("toggle-chapters-btn").addEventListener("click", () => {
    sidebar.classList.toggle("is-collapsed");
    engine.focusInput();
    window.setTimeout(() => engine.repositionCaret(true), 220);
  });
  document.getElementById("close-sidebar-btn").addEventListener("click", () => {
    sidebar.classList.add("is-collapsed");
    engine.focusInput();
    window.setTimeout(() => engine.repositionCaret(true), 220);
  });
  document.getElementById("reader-pause-btn").addEventListener("click", openPauseModal);

  // Global Esc handler for modals / pause menu
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const settingsModal = document.getElementById("settings-modal");
    const summaryModal = document.getElementById("summary-modal");
    const pauseModal = document.getElementById("pause-modal");

    if (!settingsModal.classList.contains("hidden")) {
      settingsModal.classList.add("hidden");
      if (state.view === "reader" && pauseModal.classList.contains("hidden")) {
        engine.setMenuPaused(false);
      }
      return;
    }
    if (!summaryModal.classList.contains("hidden")) {
      summaryModal.classList.add("hidden");
      return;
    }
    if (state.view === "reader") {
      openPauseModal();
    }
  });

  // Pause modal actions
  document.getElementById("pause-resume-btn").addEventListener("click", closePauseModal);
  document.getElementById("pause-chapters-btn").addEventListener("click", () => {
    closePauseModal();
    sidebar.classList.remove("is-collapsed");
  });
  document.getElementById("pause-settings-btn").addEventListener("click", () => {
    document.getElementById("pause-modal").classList.add("hidden");
    document.getElementById("settings-modal").classList.remove("hidden");
  });
  document.getElementById("pause-finish-btn").addEventListener("click", async () => {
    document.getElementById("pause-modal").classList.add("hidden");
    const snap = engine.getSnapshot();
    await showSessionSummary(snap, engine.chapterCompleted);
  });
  document.getElementById("pause-stats-btn").addEventListener("click", async () => {
    document.getElementById("pause-modal").classList.add("hidden");
    await switchView("stats");
  });
  document.getElementById("pause-library-btn").addEventListener("click", async () => {
    document.getElementById("pause-modal").classList.add("hidden");
    await switchView("library");
  });

  // Summary modal actions
  document.getElementById("summary-continue-btn").addEventListener("click", () => {
    document.getElementById("summary-modal").classList.add("hidden");
    state.sessionRecordedForCurrentRun = false;
    engine.resetSessionStats();
    engine.setMenuPaused(false);
  });
  document.getElementById("summary-library-btn").addEventListener("click", async () => {
    document.getElementById("summary-modal").classList.add("hidden");
    await switchView("library");
  });

  // Settings modal
  const openSettings = () => {
    if (state.view === "reader") engine.setMenuPaused(true);
    document.getElementById("settings-modal").classList.remove("hidden");
  };
  const closeSettings = () => {
    document.getElementById("settings-modal").classList.add("hidden");
    if (state.view === "reader") engine.setMenuPaused(false);
  };
  document.getElementById("open-settings-global").addEventListener("click", openSettings);
  document.getElementById("settings-close-btn").addEventListener("click", closeSettings);
  document.getElementById("settings-done-btn").addEventListener("click", closeSettings);

  document.getElementById("set-case-sensitive").addEventListener("change", (e) => {
    saveSettingPatch({ case_sensitive: e.target.checked });
  });
  document.getElementById("set-normalize-punct").addEventListener("change", (e) => {
    saveSettingPatch({ normalize_punctuation: e.target.checked });
  });
  document.getElementById("set-show-caret").addEventListener("change", (e) => {
    saveSettingPatch({ show_caret: e.target.checked });
  });
  document.getElementById("set-smooth-caret").addEventListener("change", (e) => {
    saveSettingPatch({ smooth_caret: e.target.checked });
  });
  document.querySelectorAll("#caret-style-segmented button").forEach((btn) => {
    btn.addEventListener("click", () => {
      saveSettingPatch({ caret_style: btn.dataset.caretStyle });
    });
  });
  document.getElementById("set-font-family").addEventListener("change", (e) => {
    saveSettingPatch({ font_family: e.target.value });
  });
  document.getElementById("set-font-size").addEventListener("input", (e) => {
    const val = Number(e.target.value);
    document.getElementById("val-font-size").textContent = String(val);
    saveSettingPatch({ font_size: val });
  });
  document.getElementById("set-line-spacing").addEventListener("input", (e) => {
    const val = Number(e.target.value);
    document.getElementById("val-line-spacing").textContent = String(val);
    saveSettingPatch({ line_spacing: val });
  });
  document.querySelectorAll("#theme-segmented button").forEach((btn) => {
    btn.addEventListener("click", () => {
      saveSettingPatch({ theme: btn.dataset.themeChoice });
    });
  });

  // Export & Import JSON
  document.getElementById("export-data-btn").addEventListener("click", () => {
    window.location.href = "/api/export";
  });

  document.getElementById("import-data-file").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const formData = new FormData();
    formData.append("file", file);
    try {
      const res = await apiJson("/api/import", { method: "POST", body: formData });
      if (res.settings) {
        state.settings = res.settings;
        applyAppearanceSettings(state.settings);
      }
      showToast(`Imported ${res.imported.books} books and ${res.imported.sessions} sessions.`);
      await loadStats();
      await loadLibrary();
    } catch (err) {
      showToast(`Import failed: ${err.message}`, true);
    } finally {
      e.target.value = "";
    }
  });

  // Persist exact position & active session on tab hide/close
  window.addEventListener("pagehide", () => {
    if (state.view === "reader") {
      flushReaderStateOnLeave(true);
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && state.view === "reader") {
      flushReaderStateOnLeave(true);
    }
  });
}

function initEngine() {
  engine = new TypingEngine(
    {
      stageEl: document.getElementById("typing-stage"),
      containerEl: document.getElementById("text-container"),
      caretEl: document.getElementById("typing-caret"),
      viewportEl: document.getElementById("text-viewport"),
      inputEl: document.getElementById("typing-input"),
      focusHintEl: document.getElementById("focus-hint"),
      idleBadgeEl: document.getElementById("idle-badge"),
    },
    {
      onEscape: openPauseModal,
      onMetrics: (snap) => {
        document.getElementById("live-wpm").textContent = String(Math.round(snap.wpm));
        document.getElementById("live-raw-wpm").textContent = String(Math.round(snap.rawWpm));
        document.getElementById("live-accuracy").textContent = `${snap.accuracy.toFixed(0)}%`;
        document.getElementById("live-errors").textContent = String(snap.errors);
        document.getElementById("live-time").textContent = formatDuration(snap.activeSeconds);
        document.getElementById("chapter-progress-fill").style.width = `${snap.progressPct}%`;
        document.getElementById("chapter-progress-text").textContent = `${snap.progressPct}% of chapter`;
      },
      onProgress: (charOffset, completed) => {
        persistProgress(charOffset, completed, false);
      },
      onChapterComplete: (snap) => {
        showSessionSummary(snap, true);
      },
    }
  );
}

async function main() {
  initEngine();
  bindEvents();
  await loadLibrary();
}

main();
