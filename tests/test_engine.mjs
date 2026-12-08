import assert from "node:assert/strict";

// Minimal DOM & global shims to exercise TypingEngine directly in Node
const rafQueue = [];
const timeoutCalls = [];
globalThis.window = {
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: (fn, ms) => {
    const id = timeoutCalls.length + 1;
    timeoutCalls.push({ id, fn, ms, cleared: false });
    return id;
  },
  clearTimeout: (id) => {
    const t = timeoutCalls.find((x) => x.id === id);
    if (t) t.cleared = true;
  },
  addEventListener: () => {},
  removeEventListener: () => {},
};
globalThis.requestAnimationFrame = (fn) => {
  rafQueue.push(fn);
  return rafQueue.length;
};
globalThis.cancelAnimationFrame = () => {};

function flushRaf() {
  while (rafQueue.length) {
    const fn = rafQueue.shift();
    fn();
  }
}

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
    this.classList = new MockClassList();
    this.style = {};
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.textContent = "";
    this.value = "";
    this.listeners = new Map();
    this._charIndex = 0;
  }
  set className(val) {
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
  removeEventListener() {}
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
    const prevIdx = this.children.indexOf(newNode);
    if (prevIdx !== -1) this.children.splice(prevIdx, 1);
    newNode.parentNode = this;
    const insertIdx = this.children.indexOf(refNode);
    if (insertIdx === -1) this.children.push(newNode);
    else this.children.splice(insertIdx, 0, newNode);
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
  get offsetWidth() {
    return 10;
  }
  getBoundingClientRect() {
    // Deterministic geometry based on span index inside parent paragraph
    if (this.parentNode && this.parentNode.tagName === "p") {
      const idx = this.parentNode.children.indexOf(this);
      return { left: 100 + idx * 12, right: 112 + idx * 12, top: 20, height: 24, width: 12 };
    }
    return { left: 100, right: 600, top: 20, height: 400, width: 500 };
  }
  scrollTo() {}
}

globalThis.document = {
  createElement: (tag) => new MockElement(tag),
  createDocumentFragment: () => new MockElement("#fragment"),
};

const { TypingEngine } = await import("../static/js/engine.js");

const stageEl = new MockElement("div");
const containerEl = new MockElement("div");
const caretEl = new MockElement("div");
const viewportEl = new MockElement("div");
const inputEl = new MockElement("textarea");
const focusHintEl = new MockElement("div");
const idleBadgeEl = new MockElement("div");

let lastSavedOffset = -1;
const engine = new TypingEngine(
  { stageEl, containerEl, caretEl, viewportEl, inputEl, focusHintEl, idleBadgeEl },
  {
    onProgress: (offset) => {
      lastSavedOffset = offset;
    },
  }
);

engine.loadChapter("hello world", 0, {
  case_sensitive: true,
  normalize_punctuation: true,
  show_caret: true,
  smooth_caret: true,
  caret_style: "bar",
});
flushRaf();
assert.equal(engine.cursor, 0);
assert.equal(caretEl.style.transform, "translate3d(-1.00px, 0.00px, 0)");
assert.equal(caretEl.style.transition, "");

// No character span receives .is-caret class
for (const [, sp] of engine.spanMap) {
  assert.equal(sp.classList.contains("is-caret"), false);
}

// 1. Type "he" correctly -> single caret moves via translate3d inside rAF and removes idle blink
inputEl.dispatchKey("h");
inputEl.dispatchKey("e");
flushRaf();
assert.equal(engine.cursor, 2);
assert.equal(caretEl.style.transform, "translate3d(23.00px, 0.00px, 0)");
assert.equal(caretEl.classList.contains("is-idle-blink"), false);

// Simulate 500ms idle timer firing -> blink class turns on
const latestBlink = [...timeoutCalls].reverse().find((t) => t.ms === 500 && !t.cleared);
assert.ok(latestBlink);
latestBlink.fn();
assert.equal(caretEl.classList.contains("is-idle-blink"), true);

// 2. Type wrong space -> visible red marker "·", cursor stays at 2, caret moves forward past "·" and stops blinking
inputEl.dispatchKey(" ");
flushRaf();
assert.equal(engine.cursor, 2);
assert.equal(caretEl.classList.contains("is-idle-blink"), false);
assert.deepEqual(engine.wrongBuffer, [" "]);
assert.equal(engine.wrongRunEl.children[0].textContent, "·");
assert.equal(engine.wrongRunEl.children[0].classList.contains("is-wrong-space"), true);
assert.equal(caretEl.style.transform, "translate3d(35.00px, 0.00px, 0)");

// 3. Even pressing expected 'l' while wrongBuffer non-empty appends to wrongBuffer & blocks progress
inputEl.dispatchKey("l");
flushRaf();
assert.equal(engine.cursor, 2);
assert.deepEqual(engine.wrongBuffer, [" ", "l"]);

// 4. Backspace deletes most recent wrong char first
inputEl.dispatchKey("Backspace");
flushRaf();
assert.deepEqual(engine.wrongBuffer, [" "]);
assert.equal(engine.cursor, 2);

// 5. Pile up errors up to 10 extra (11 total), remaining keys ignored
for (let i = 0; i < 15; i++) {
  inputEl.dispatchKey("x");
}
assert.equal(engine.wrongBuffer.length, 11);
assert.equal(engine.errors, 12);
assert.equal(engine.charsTyped, 14);

// 6. Saved position only persists correctly typed prefix (cursor = 2)
assert.equal(engine.getSnapshot().charOffset, 2);
assert.equal(lastSavedOffset, 0);

// 7. Ctrl+Backspace removes the entire wrong run at once without touching "he"
inputEl.dispatchKey("Backspace", { ctrlKey: true });
flushRaf();
assert.deepEqual(engine.wrongBuffer, []);
assert.equal(engine.wrongRunEl, null);
assert.equal(engine.cursor, 2);
assert.equal(caretEl.style.transform, "translate3d(23.00px, 0.00px, 0)");

// 8. Switch caret style & smooth_caret toggle
engine.applySettings({
  case_sensitive: true,
  normalize_punctuation: true,
  show_caret: true,
  smooth_caret: false,
  caret_style: "underline",
});
flushRaf();
assert.equal(containerEl.classList.contains("no-glide"), true);
assert.equal(caretEl.classList.contains("style-underline"), true);
assert.equal(caretEl.style.height, "2.5px");
assert.equal(caretEl.style.transform, "translate3d(24.00px, 21.50px, 0)");

// 9. Now finish "llo" correctly
inputEl.dispatchKey("l");
inputEl.dispatchKey("l");
inputEl.dispatchKey("o");
assert.equal(engine.cursor, 5);

const snap = engine.getSnapshot();
assert.equal(snap.charsTyped, 17);
assert.equal(snap.correctChars, 5);
assert.equal(snap.remainingCorrectChars, 5);
assert.equal(snap.errors, 12);
assert.equal(snap.accuracy, Number(((5 / 17) * 100).toFixed(1)));
assert.equal(snap.missedKeys["l → Space"], 1);
assert.equal(snap.missedKeys["l → x"], 10);
assert.equal(snap.keyAttempts["l"].wrong_keys["Space"], 1);
assert.equal(snap.keyAttempts["l"].wrong_keys["x"], 10);

// 10. Backspacing a correct char reduces remainingCorrectChars
inputEl.dispatchKey("Backspace");
assert.equal(engine.cursor, 4);
assert.equal(engine.getSnapshot().remainingCorrectChars, 4);

console.log("JS_ENGINE_TESTS_PASSED");
