import assert from "node:assert/strict";

// Minimal DOM & global shims to exercise TypingEngine directly in Node
globalThis.window = {
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: () => 1,
  clearTimeout: () => {},
};

class MockClassList {
  constructor() {
    this.set = new Set();
  }
  add(...names) {
    for (const n of names) this.set.add(n);
  }
  remove(...names) {
    for (const n of names) this.set.delete(n);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) this.set.delete(name);
      else this.set.add(name);
    } else if (force) {
      this.set.add(name);
    } else {
      this.set.delete(name);
    }
  }
  contains(name) {
    return this.set.has(name);
  }
}

class MockElement {
  constructor(tag = "div") {
    this.tagName = tag;
    this.className = "";
    this.classList = new MockClassList();
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.textContent = "";
    this.value = "";
    this.listeners = new Map();
  }
  set className(val) {
    this._className = val;
    this.classList = new MockClassList();
    for (const part of String(val || "").split(/\s+/).filter(Boolean)) {
      this.classList.add(part);
    }
  }
  get className() {
    return Array.from(this.classList?.set || []).join(" ");
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchKey(key, extra = {}) {
    const evt = { key, preventDefault() {}, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, ...extra };
    for (const fn of this.listeners.get("keydown") || []) fn(evt);
  }
  focus() {}
  appendChild(child) {
    if (child.tagName === "#fragment") {
      for (const c of child.children) this.appendChild(c);
      return child;
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...nodes) {
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }
  insertBefore(newNode, refNode) {
    const idx = this.children.indexOf(refNode);
    const prevIdx = this.children.indexOf(newNode);
    if (prevIdx !== -1) this.children.splice(prevIdx, 1);
    newNode.parentNode = this;
    const insertIdx = idx === -1 ? this.children.length : this.children.indexOf(refNode);
    this.children.splice(insertIdx, 0, newNode);
    return newNode;
  }
  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.children.indexOf(this);
      if (idx !== -1) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
  }
  getBoundingClientRect() {
    return { top: 100, height: 400 };
  }
  scrollTo() {}
}

globalThis.document = {
  createElement: (tag) => new MockElement(tag),
  createDocumentFragment: () => new MockElement("#fragment"),
};

const { TypingEngine } = await import("../static/js/engine.js");

const stageEl = new MockElement("div");
const viewportEl = new MockElement("div");
const inputEl = new MockElement("textarea");
const focusHintEl = new MockElement("div");
const idleBadgeEl = new MockElement("div");

let lastSavedOffset = -1;
const engine = new TypingEngine(
  { stageEl, viewportEl, inputEl, focusHintEl, idleBadgeEl },
  {
    onProgress: (offset) => {
      lastSavedOffset = offset;
    },
  }
);

engine.loadChapter("hello world", 0, { case_sensitive: true, normalize_punctuation: true, show_caret: true });
assert.equal(engine.cursor, 0);

// 1. Type "he" correctly
inputEl.dispatchKey("h");
inputEl.dispatchKey("e");
assert.equal(engine.cursor, 2);

// 2. Type wrong space -> visible red marker "·", cursor stays at 2
inputEl.dispatchKey(" ");
assert.equal(engine.cursor, 2);
assert.deepEqual(engine.wrongBuffer, [" "]);
assert.equal(engine.wrongRunEl.children[0].textContent, "·");
assert.equal(engine.wrongRunEl.children[0].classList.contains("is-wrong-space"), true);

// 3. Even pressing expected 'l' while wrongBuffer non-empty appends to wrongBuffer & blocks progress
inputEl.dispatchKey("l");
assert.equal(engine.cursor, 2);
assert.deepEqual(engine.wrongBuffer, [" ", "l"]);

// 4. Backspace deletes most recent wrong char first
inputEl.dispatchKey("Backspace");
assert.deepEqual(engine.wrongBuffer, [" "]);
assert.equal(engine.cursor, 2);

// 5. Pile up errors up to 10 extra (11 total), 12th & 13th are ignored
for (let i = 0; i < 15; i++) {
  inputEl.dispatchKey("x");
}
assert.equal(engine.wrongBuffer.length, 11);
assert.equal(engine.errors, 12); // ' ' + 'l' + 10 'x's (since 1 ' ', then 10 more = 11; 1 already popped) -> wait: ' '(1), 'l'(2), 10 'x'(12)
assert.equal(engine.charsTyped, 14); // 2 correct + 12 wrong; remaining 5 'x' ignored!

// 6. Saved position only persists correctly typed prefix (cursor = 2)
assert.equal(engine.getSnapshot().charOffset, 2);
assert.equal(lastSavedOffset, 0); // only saved at load or every 5 advances

// 7. Ctrl+Backspace removes the entire wrong run at once without touching "he"
inputEl.dispatchKey("Backspace", { ctrlKey: true });
assert.deepEqual(engine.wrongBuffer, []);
assert.equal(engine.wrongRunEl, null);
assert.equal(engine.cursor, 2);

// 8. Now finish "llo" correctly
inputEl.dispatchKey("l");
inputEl.dispatchKey("l");
inputEl.dispatchKey("o");
assert.equal(engine.cursor, 5);

const snap = engine.getSnapshot();
assert.equal(snap.charsTyped, 17); // 2 + 12 + 3
assert.equal(snap.correctChars, 5);
assert.equal(snap.remainingCorrectChars, 5);
assert.equal(snap.errors, 12);
assert.equal(snap.accuracy, Number(((5 / 17) * 100).toFixed(1)));
assert.equal(snap.missedKeys["l → Space"], 1);
assert.equal(snap.missedKeys["l → x"], 10);
assert.equal(snap.keyAttempts["l"].wrong_keys["Space"], 1);
assert.equal(snap.keyAttempts["l"].wrong_keys["x"], 10);

// 9. Backspacing a correct char reduces remainingCorrectChars (Net WPM basis)
inputEl.dispatchKey("Backspace");
assert.equal(engine.cursor, 4);
assert.equal(engine.getSnapshot().remainingCorrectChars, 4);

console.log("JS_ENGINE_TESTS_PASSED");
