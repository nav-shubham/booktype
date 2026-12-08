import assert from "node:assert/strict";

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
    rafQueue.shift()();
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
    this.attrs = {};
    this.children = [];
    this.parentNode = null;
    this.textContent = "";
    this.value = "";
    this.listeners = new Map();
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
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === "data-wrong") this.dataset.wrong = String(v);
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attrs[k];
    if (k === "data-wrong") delete this.dataset.wrong;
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
  get offsetWidth() {
    return 10;
  }
  getBoundingClientRect() {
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

const savedOffsets = [];
const engine = new TypingEngine(
  { stageEl, containerEl, caretEl, viewportEl, inputEl, focusHintEl, idleBadgeEl },
  {
    onProgress: (offset) => {
      savedOffsets.push(offset);
    },
  }
);

engine.loadChapter("the cat\nnext", 0, {
  case_sensitive: true,
  normalize_punctuation: true,
  show_caret: true,
  smooth_caret: true,
  caret_style: "bar",
});
flushRaf();

// Opening a chapter must NOT save or overwrite progress
assert.equal(savedOffsets.length, 0);
assert.equal(engine.cursor, 0);
assert.equal(caretEl.style.transform, "translate3d(-1.00px, 0.00px, 0)");
const initialSpanCount = engine.spanMap.size;

// 1. Type "t" correctly -> caret moves to slot 1 ("h")
inputEl.dispatchKey("t");
flushRaf();
assert.equal(engine.cursor, 1);
assert.equal(caretEl.style.transform, "translate3d(11.00px, 0.00px, 0)");

// 2. Press wrong key 'x' instead of 'h' -> in-place overlay data-wrong="x", no extra span inserted, caret glides past slot 1!
inputEl.dispatchKey("x");
flushRaf();
assert.equal(engine.spanMap.size, initialSpanCount);
assert.equal(engine.cursor, 1);
const hSpan = engine.spanMap.get(1);
assert.equal(hSpan.classList.contains("is-wrong-slot"), true);
assert.equal(hSpan.getAttribute("data-wrong"), "x");
assert.equal(hSpan.textContent, "h"); // original text preserved for zero layout shift
assert.equal(caretEl.style.transform, "translate3d(23.00px, 0.00px, 0)");

// 3. Further keys while pending error are ignored visually (no pile-up), but counted as errors in stats
inputEl.dispatchKey("y");
inputEl.dispatchKey("h"); // even pressing expected key while error pending does not advance
flushRaf();
assert.equal(hSpan.getAttribute("data-wrong"), "x");
assert.equal(engine.cursor, 1);
assert.equal(engine.errors, 3);
assert.equal(engine.charsTyped, 4);
assert.equal(engine.getSnapshot().charOffset, 1); // only correctly typed prefix saved

// 4. Ctrl+Backspace behaves same as Backspace for single pending error -> removes red overlay & glides caret back
inputEl.dispatchKey("Backspace", { ctrlKey: true });
flushRaf();
assert.equal(hSpan.classList.contains("is-wrong-slot"), false);
assert.equal(hSpan.getAttribute("data-wrong"), null);
assert.equal(engine.cursor, 1);
assert.equal(caretEl.style.transform, "translate3d(11.00px, 0.00px, 0)");

// 5. Press Space over letter 'h' -> shows "·" marker on that slot
inputEl.dispatchKey(" ");
flushRaf();
assert.equal(hSpan.getAttribute("data-wrong"), "·");
inputEl.dispatchKey("Backspace");
flushRaf();
assert.equal(hSpan.getAttribute("data-wrong"), null);

// 6. Type "he ca" (cursor advances to 6; autosaves every 5 correct advances!)
for (const ch of "he ca") inputEl.dispatchKey(ch);
flushRaf();
assert.equal(engine.cursor, 6);
assert.deepEqual(savedOffsets, [5]); // saved on 5th correct advance ("t" + "h" + "e" + " " + "c")

// 7. Press wrong key 'z' over space at index 3? Test space slot and paragraph break slot:
// Finish "t" -> now cursor is at 7 ('\n' paragraph break)
inputEl.dispatchKey("t");
flushRaf();
assert.equal(engine.cursor, 7);
inputEl.dispatchKey("z"); // wrong key on paragraph break -> red "↵" marker
flushRaf();
const brSpan = engine.spanMap.get(7);
assert.equal(brSpan.classList.contains("is-wrong-slot"), true);
assert.equal(brSpan.getAttribute("data-wrong"), "↵");
inputEl.dispatchKey("Backspace");
inputEl.dispatchKey("Enter");
flushRaf();
assert.equal(engine.cursor, 8);

console.log("JS_ENGINE_TESTS_PASSED");
