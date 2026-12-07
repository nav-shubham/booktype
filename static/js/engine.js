/**
 * BookType Typing Engine
 * Windowed DOM rendering for 500+ page books, O(1) keystroke updates,
 * 5s idle auto-pause, punctuation normalization, and Ctrl+Backspace word erase.
 */

const CHAR_REPLACEMENTS = {
  "\u201c": '"',
  "\u201d": '"',
  "\u201e": '"',
  "\u201f": '"',
  "\u00ab": '"',
  "\u00bb": '"',
  "\u2018": "'",
  "\u2019": "'",
  "\u201a": "'",
  "\u201b": "'",
  "\u2014": "-",
  "\u2013": "-",
  "\u2015": "-",
  "\u2212": "-",
  "\u2026": "...",
  "\ufb01": "fi",
  "\ufb02": "fl",
  "\ufb00": "ff",
  "\ufb03": "ffi",
  "\ufb04": "ffl",
  "\u00e6": "ae",
  "\u00c6": "AE",
  "\u0153": "oe",
  "\u0152": "OE",
  "\u00df": "ss",
  "\u00a0": " ",
};

export function normalizeText(str, enabled = true) {
  if (!enabled) return str;
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (CHAR_REPLACEMENTS[ch] !== undefined) {
      out += CHAR_REPLACEMENTS[ch];
    } else {
      out += ch;
    }
  }
  return out.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function keyLabelForStat(ch) {
  if (ch === " ") return "Space";
  if (ch === "\n") return "Enter";
  if (ch === "\t") return "Tab";
  return ch.length === 1 ? ch.toLowerCase() : ch;
}

function splitIntoChunks(paraText, maxChunkLen = 650) {
  if (paraText.length <= maxChunkLen) {
    return [{ start: 0, end: paraText.length, text: paraText }];
  }
  const chunks = [];
  let pos = 0;
  while (pos < paraText.length) {
    let end = Math.min(pos + maxChunkLen, paraText.length);
    if (end < paraText.length) {
      const spaceIdx = paraText.lastIndexOf(" ", end);
      if (spaceIdx > pos + 100) {
        end = spaceIdx + 1;
      }
    }
    chunks.push({ start: pos, end, text: paraText.slice(pos, end) });
    pos = end;
  }
  return chunks;
}

export class TypingEngine {
  constructor(elements, callbacks) {
    this.stageEl = elements.stageEl;
    this.viewportEl = elements.viewportEl;
    this.inputEl = elements.inputEl;
    this.focusHintEl = elements.focusHintEl;
    this.idleBadgeEl = elements.idleBadgeEl;

    this.callbacks = callbacks || {};
    this.settings = {};
    this.rawText = "";
    this.text = "";
    this.paragraphs = [];
    this.states = new Uint8Array(0); // 0 = untyped, 1 = correct, 2 = incorrect
    this.spanMap = new Map();

    this.cursor = 0;
    this.renderedWindowKey = "";
    this.menuPaused = false;
    this.isIdlePaused = false;
    this.chapterCompleted = false;

    // Session metrics
    this.sessionStartedAt = null;
    this.activeMs = 0;
    this.lastKeystrokeTs = 0;
    this.charsTyped = 0;
    this.correctChars = 0;
    this.errors = 0;
    this.missedKeys = {};
    this.missedWords = {};
    this.keyAttempts = {};

    this._keystrokesSinceSave = 0;
    this._saveTimer = null;
    this._tickTimer = null;
    this._isComposing = false;

    this._bindEvents();
  }

  _bindEvents() {
    this.stageEl.addEventListener("mousedown", () => {
      if (!this.menuPaused) {
        setTimeout(() => this.focusInput(), 0);
      }
    });

    this.inputEl.addEventListener("focus", () => {
      this.focusHintEl.classList.add("hidden");
    });

    this.inputEl.addEventListener("blur", () => {
      if (!this.menuPaused && !this.chapterCompleted && this.text.length > 0) {
        this.focusHintEl.classList.remove("hidden");
      }
    });

    this.inputEl.addEventListener("paste", (e) => e.preventDefault());
    this.inputEl.addEventListener("drop", (e) => e.preventDefault());

    this.inputEl.addEventListener("compositionstart", () => {
      this._isComposing = true;
    });

    this.inputEl.addEventListener("compositionend", (e) => {
      this._isComposing = false;
      const val = e.data || this.inputEl.value;
      this.inputEl.value = "";
      if (val && !this.menuPaused) {
        for (const ch of val) {
          this._handleTypedChar(ch);
        }
      }
    });

    this.inputEl.addEventListener("keydown", (e) => {
      if (this.menuPaused) return;

      if (e.key === "Escape") {
        e.preventDefault();
        this.callbacks.onEscape?.();
        return;
      }

      if (this.chapterCompleted) return;
      if (this._isComposing || e.isComposing || e.key === "Dead" || e.key === "Process") {
        return;
      }

      if (e.key === "Backspace") {
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
          this._handleWordBackspace();
        } else {
          this._handleBackspace();
        }
        return;
      }

      if (e.key === "Enter") {
        e.preventDefault();
        this._handleTypedChar("\n");
        return;
      }

      if (e.key === "Tab") {
        e.preventDefault();
        this._handleTypedChar("\t");
        return;
      }

      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        this._handleTypedChar(e.key);
      }
    });

    // Fallback for virtual keyboards or input that bypassed keydown
    this.inputEl.addEventListener("input", () => {
      if (this._isComposing || this.menuPaused || this.chapterCompleted) return;
      const val = this.inputEl.value;
      if (val) {
        this.inputEl.value = "";
        for (const ch of val) {
          this._handleTypedChar(ch);
        }
      }
    });

    this._tickTimer = window.setInterval(() => this._onTick(), 200);
  }

  destroy() {
    if (this._tickTimer) clearInterval(this._tickTimer);
    if (this._saveTimer) clearTimeout(this._saveTimer);
  }

  focusInput() {
    if (!this.menuPaused && this.inputEl) {
      this.inputEl.focus({ preventScroll: true });
      this.focusHintEl.classList.add("hidden");
    }
  }

  setMenuPaused(paused) {
    this.menuPaused = paused;
    if (paused) {
      this._commitActiveSlice();
      this.lastKeystrokeTs = 0;
    } else {
      this.focusInput();
    }
  }

  applySettings(newSettings) {
    const prevNorm = Boolean(this.settings.normalize_punctuation);
    const nextNorm = Boolean(newSettings.normalize_punctuation);
    this.settings = { ...newSettings };

    this.viewportEl.classList.toggle("show-caret", Boolean(this.settings.show_caret));

    if (this.rawText && prevNorm !== nextNorm) {
      // Preserve paragraph + local ratio across normalization toggle
      const loc = this._locateOffset(this.cursor);
      const oldParaLen = Math.max(1, loc.para ? loc.para.text.length : 1);
      const ratio = loc.charInPara / oldParaLen;
      this._buildTextModel(this.rawText);
      const targetPara = this.paragraphs[Math.min(loc.paraIdx, this.paragraphs.length - 1)];
      const newCharInPara = Math.round(ratio * (targetPara ? targetPara.text.length : 0));
      const newOffset = targetPara ? Math.min(targetPara.globalStart + newCharInPara, this.text.length) : 0;
      this.setCursorPosition(newOffset);
    }
  }

  loadChapter(rawText, startOffset = 0, settings = {}) {
    this.settings = { ...settings };
    this.rawText = rawText || "";
    this.chapterCompleted = false;
    this.menuPaused = false;
    this.resetSessionStats();
    this._buildTextModel(this.rawText);
    this.viewportEl.classList.toggle("show-caret", Boolean(this.settings.show_caret));
    this.setCursorPosition(Math.max(0, Math.min(startOffset, this.text.length)));
    this.focusInput();
  }

  resetSessionStats() {
    this.sessionStartedAt = null;
    this.activeMs = 0;
    this.lastKeystrokeTs = 0;
    this.isIdlePaused = false;
    this.charsTyped = 0;
    this.correctChars = 0;
    this.errors = 0;
    this.missedKeys = {};
    this.missedWords = {};
    this.keyAttempts = {};
    this.idleBadgeEl.classList.add("hidden");
    this._emitMetrics();
  }

  _buildTextModel(raw) {
    const normalizeOn = this.settings.normalize_punctuation !== false;
    const normalizedFull = normalizeText(raw, normalizeOn);
    const rawParas = normalizedFull.split("\n");

    this.paragraphs = [];
    let globalCursor = 0;
    for (let i = 0; i < rawParas.length; i++) {
      const pText = rawParas[i];
      const hasBreak = i < rawParas.length - 1;
      const chunks = splitIntoChunks(pText);
      this.paragraphs.push({
        index: i,
        text: pText,
        hasBreak,
        globalStart: globalCursor,
        globalEnd: globalCursor + pText.length, // exclusive of '\n'
        breakOffset: hasBreak ? globalCursor + pText.length : -1,
        chunks,
      });
      globalCursor += pText.length + (hasBreak ? 1 : 0);
    }

    this.text = normalizedFull;
    this.states = new Uint8Array(this.text.length);
  }

  setCursorPosition(offset) {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    this.cursor = clamped;
    this.states.fill(0);
    this.states.fill(1, 0, clamped);
    this.renderedWindowKey = "";
    this._renderWindow(true);
    this._emitProgress(false, true);
  }

  _locateOffset(offset) {
    if (!this.paragraphs.length) {
      return { paraIdx: 0, chunkIdx: 0, charInPara: 0, para: null };
    }
    // Binary search paragraph by globalStart
    let lo = 0;
    let hi = this.paragraphs.length - 1;
    let paraIdx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const p = this.paragraphs[mid];
      const pLimit = p.hasBreak ? p.breakOffset + 1 : p.globalEnd;
      if (offset < p.globalStart) {
        hi = mid - 1;
      } else if (offset >= pLimit && mid < this.paragraphs.length - 1) {
        lo = mid + 1;
      } else {
        paraIdx = mid;
        break;
      }
    }
    const para = this.paragraphs[paraIdx];
    const charInPara = Math.max(0, offset - para.globalStart);
    let chunkIdx = para.chunks.length - 1;
    for (let c = 0; c < para.chunks.length; c++) {
      if (charInPara < para.chunks[c].end) {
        chunkIdx = c;
        break;
      }
    }
    return { paraIdx, chunkIdx, charInPara, para };
  }

  _recordActivity() {
    const now = Date.now();
    if (!this.sessionStartedAt) {
      this.sessionStartedAt = new Date(now).toISOString();
    }
    if (this.lastKeystrokeTs > 0 && !this.isIdlePaused) {
      const delta = now - this.lastKeystrokeTs;
      if (delta <= 5000) {
        this.activeMs += delta;
      }
    }
    this.lastKeystrokeTs = now;
    if (this.isIdlePaused) {
      this.isIdlePaused = false;
      this.idleBadgeEl.classList.add("hidden");
    }
  }

  _commitActiveSlice() {
    if (this.lastKeystrokeTs > 0 && !this.isIdlePaused) {
      const now = Date.now();
      const delta = now - this.lastKeystrokeTs;
      if (delta > 0 && delta <= 5000) {
        this.activeMs += delta;
        this.lastKeystrokeTs = now;
      }
    }
  }

  _onTick() {
    if (this.menuPaused || this.chapterCompleted || this.lastKeystrokeTs === 0) return;
    const now = Date.now();
    const idleFor = now - this.lastKeystrokeTs;
    if (!this.isIdlePaused && idleFor > 5000) {
      // Freeze active time at 5s boundary (or last keystroke)
      this.isIdlePaused = true;
      this.idleBadgeEl.classList.remove("hidden");
    }
    this._emitMetrics();
  }

  _charsMatch(typed, expected) {
    if (typed === expected) return true;
    if (!this.settings.case_sensitive && typed.length === 1 && expected.length === 1) {
      return typed.toLowerCase() === expected.toLowerCase();
    }
    return false;
  }

  _extractWordAt(offset) {
    let start = offset;
    while (start > 0 && !/\s/.test(this.text[start - 1])) start--;
    let end = offset;
    while (end < this.text.length && !/\s/.test(this.text[end])) end++;
    return this.text.slice(start, end).replace(/^[^\w]+|[^\w]+$/g, "");
  }

  _handleTypedChar(ch) {
    if (this.cursor >= this.text.length) return;
    this._recordActivity();

    const expected = this.text[this.cursor];
    const isCorrect = this._charsMatch(ch, expected);
    const statKey = keyLabelForStat(expected);

    this.charsTyped += 1;
    const keyEntry = (this.keyAttempts[statKey] ||= { attempts: 0, errors: 0 });
    keyEntry.attempts += 1;

    if (isCorrect) {
      this.correctChars += 1;
      this._setCharState(this.cursor, 1);
      this._advanceCursor(this.cursor + 1);
    } else {
      this.errors += 1;
      keyEntry.errors += 1;
      this.missedKeys[statKey] = (this.missedKeys[statKey] || 0) + 1;
      const word = this._extractWordAt(this.cursor);
      if (word) {
        this.missedWords[word] = (this.missedWords[word] || 0) + 1;
      }

      this._setCharState(this.cursor, 2);
      if (!this.settings.stop_on_error) {
        this._advanceCursor(this.cursor + 1);
      }
    }

    this._emitMetrics();
    this._checkCompletion();
  }

  _handleBackspace() {
    if (this.cursor <= 0 && this.states[0] !== 2) return;
    this._recordActivity();

    // If stop_on_error left cursor on a red char, clear its error state first
    if (this.settings.stop_on_error && this.cursor < this.text.length && this.states[this.cursor] === 2) {
      this._setCharState(this.cursor, 0);
      this._emitMetrics();
      return;
    }

    if (this.cursor > 0) {
      const target = this.cursor - 1;
      this._setCharState(target, 0);
      this._advanceCursor(target);
      this._emitMetrics();
    }
  }

  _handleWordBackspace() {
    if (this.cursor <= 0) return;
    this._recordActivity();

    let pos = this.cursor;
    // If stopped on an error char, clear it too
    if (this.settings.stop_on_error && pos < this.text.length && this.states[pos] === 2) {
      this._setCharState(pos, 0);
    }

    // Skip trailing spaces/newlines immediately before cursor
    while (pos > 0 && /\s/.test(this.text[pos - 1])) {
      pos--;
      this._setCharState(pos, 0);
    }
    // Delete back to start of word
    while (pos > 0 && !/\s/.test(this.text[pos - 1])) {
      pos--;
      this._setCharState(pos, 0);
    }
    this._advanceCursor(pos);
    this._emitMetrics();
  }

  _setCharState(offset, state) {
    this.states[offset] = state;
    const span = this.spanMap.get(offset);
    if (!span) return;
    span.classList.toggle("is-correct", state === 1);
    span.classList.toggle("is-incorrect", state === 2);
  }

  _advanceCursor(newCursor) {
    const prevSpan = this.spanMap.get(this.cursor);
    if (prevSpan) prevSpan.classList.remove("is-caret");

    this.cursor = Math.max(0, Math.min(newCursor, this.text.length));
    const didReRender = this._renderWindow(false);
    if (!didReRender) {
      const nextSpan = this.spanMap.get(this.cursor);
      if (nextSpan) nextSpan.classList.add("is-caret");
    }

    this._scrollCaretIntoView();

    this._keystrokesSinceSave += 1;
    if (this._keystrokesSinceSave >= 5) {
      this._keystrokesSinceSave = 0;
      this._emitProgress(false, false);
    } else {
      if (this._saveTimer) clearTimeout(this._saveTimer);
      this._saveTimer = window.setTimeout(() => this._emitProgress(false, false), 1400);
    }
  }

  _renderWindow(force) {
    if (!this.paragraphs.length) {
      this.viewportEl.innerHTML = "<p class='para-block is-active'>This chapter has no text.</p>";
      this.spanMap.clear();
      return true;
    }

    const { paraIdx, chunkIdx } = this._locateOffset(this.cursor);
    const pStart = Math.max(0, paraIdx - 4);
    const pEnd = Math.min(this.paragraphs.length - 1, paraIdx + 6);
    const activePara = this.paragraphs[paraIdx];
    const cStart = Math.max(0, chunkIdx - 2);
    const cEnd = Math.min(activePara.chunks.length - 1, chunkIdx + 3);

    const windowKey = `${pStart}:${pEnd}:${paraIdx}:${cStart}:${cEnd}`;
    if (!force && this.renderedWindowKey === windowKey) {
      // Update paragraph focus classes smoothly without rebuilding DOM
      for (const el of this.viewportEl.children) {
        const pIdx = Number(el.dataset.paraIdx);
        const dist = Math.abs(pIdx - paraIdx);
        el.classList.toggle("is-active", dist === 0);
        el.classList.toggle("is-near", dist === 1);
        el.classList.toggle("is-distant", dist >= 2);
      }
      return false;
    }

    this.renderedWindowKey = windowKey;
    this.spanMap.clear();
    const frag = document.createDocumentFragment();

    for (let p = pStart; p <= pEnd; p++) {
      const para = this.paragraphs[p];
      const pEl = document.createElement("p");
      const dist = Math.abs(p - paraIdx);
      pEl.className = `para-block ${dist === 0 ? "is-active" : dist === 1 ? "is-near" : "is-distant"}`;
      pEl.dataset.paraIdx = String(p);

      const firstChunk = p === paraIdx ? cStart : 0;
      const lastChunk = p === paraIdx ? cEnd : (para.chunks.length > 3 && p < paraIdx ? para.chunks.length - 1 : Math.min(para.chunks.length - 1, 1));
      const startChunkIdx = p === paraIdx ? firstChunk : (p < paraIdx ? Math.max(0, para.chunks.length - 2) : 0);

      for (let c = startChunkIdx; c <= lastChunk; c++) {
        const chunk = para.chunks[c];
        for (let i = 0; i < chunk.text.length; i++) {
          const globalIdx = para.globalStart + chunk.start + i;
          const span = document.createElement("span");
          span.className = "ch";
          const st = this.states[globalIdx];
          if (st === 1) span.classList.add("is-correct");
          else if (st === 2) span.classList.add("is-incorrect");
          if (globalIdx === this.cursor) span.classList.add("is-caret");
          span.textContent = chunk.text[i];
          this.spanMap.set(globalIdx, span);
          pEl.appendChild(span);
        }
      }

      if (para.hasBreak && lastChunk === para.chunks.length - 1) {
        const brSpan = document.createElement("span");
        brSpan.className = "ch ch-enter";
        const st = this.states[para.breakOffset];
        if (st === 1) brSpan.classList.add("is-correct");
        else if (st === 2) brSpan.classList.add("is-incorrect");
        if (para.breakOffset === this.cursor) brSpan.classList.add("is-caret");
        brSpan.textContent = "↵";
        this.spanMap.set(para.breakOffset, brSpan);
        pEl.appendChild(brSpan);
      }

      frag.appendChild(pEl);
    }

    this.viewportEl.replaceChildren(frag);
    this._scrollCaretIntoView(true);
    return true;
  }

  _scrollCaretIntoView(instant = false) {
    const caretEl = this.spanMap.get(this.cursor);
    if (!caretEl) return;
    const stageRect = this.stageEl.getBoundingClientRect();
    const caretRect = caretEl.getBoundingClientRect();
    const targetTopInStage = stageRect.height * 0.38;
    const currentOffsetFromTarget = caretRect.top - stageRect.top - targetTopInStage;
    if (Math.abs(currentOffsetFromTarget) > 26 || instant) {
      this.stageEl.scrollTo({
        top: Math.max(0, this.stageEl.scrollTop + currentOffsetFromTarget),
        behavior: instant ? "auto" : "smooth",
      });
    }
  }

  getSnapshot() {
    let liveActiveMs = this.activeMs;
    if (this.lastKeystrokeTs > 0 && !this.isIdlePaused && !this.menuPaused) {
      const delta = Date.now() - this.lastKeystrokeTs;
      if (delta <= 5000) {
        liveActiveMs += delta;
      }
    }
    const activeSeconds = liveActiveMs / 1000;
    const minutes = Math.max(activeSeconds / 60, 1 / 60);
    const wpm = this.charsTyped > 0 ? (this.correctChars / 5) / minutes : 0;
    const rawWpm = this.charsTyped > 0 ? (this.charsTyped / 5) / minutes : 0;
    const accuracy = this.charsTyped > 0 ? (this.correctChars / this.charsTyped) * 100 : 100;
    const pct = this.text.length > 0 ? (this.cursor / this.text.length) * 100 : 100;

    return {
      startedAt: this.sessionStartedAt || new Date().toISOString(),
      endedAt: new Date().toISOString(),
      activeSeconds: Math.round(activeSeconds * 10) / 10,
      charsTyped: this.charsTyped,
      correctChars: this.correctChars,
      errors: this.errors,
      wpm: Math.round(wpm * 10) / 10,
      rawWpm: Math.round(rawWpm * 10) / 10,
      accuracy: Math.round(accuracy * 10) / 10,
      progressPct: Math.min(100, Math.round(pct * 10) / 10),
      charOffset: this.cursor,
      missedKeys: { ...this.missedKeys },
      missedWords: { ...this.missedWords },
      keyAttempts: { ...this.keyAttempts },
    };
  }

  _emitMetrics() {
    this.callbacks.onMetrics?.(this.getSnapshot());
  }

  _emitProgress(completed, silent) {
    this.callbacks.onProgress?.(this.cursor, completed, silent);
  }

  _checkCompletion() {
    if (!this.chapterCompleted && this.text.length > 0 && this.cursor >= this.text.length) {
      this.chapterCompleted = true;
      this._commitActiveSlice();
      this._emitProgress(true, false);
      this.callbacks.onChapterComplete?.(this.getSnapshot());
    }
  }
}
