import { useCallback, useEffect, useRef, useState } from "react";

/* =========================================================
   Reader tools
   ---------------------------------------------------------
   1. FindBar      - search inside the open note
   2. ListenBar    - read the note aloud (browser speech)
   3. useWakeLock  - keep the screen on while reading
   4. copyAllCode  - copy every code block of the note
   5. copyNoteText - copy the whole text of the note

   Everything works on the same-origin note iframe and cleans
   up after itself (marks, classes, speech, wake lock).
========================================================= */

const TOOLS_STYLE_ID = "nr-tools-style";

const TOOLS_CSS = `
mark.nr-find{background:#fde047;color:#111;border-radius:3px;padding:0 1px;box-shadow:0 0 0 1px rgba(0,0,0,.18)}
mark.nr-find.nr-find-current{background:#fb923c;color:#111;outline:2px solid #ea580c}
.nr-speaking{background:rgba(59,130,246,.16)!important;outline:2px solid rgba(59,130,246,.65);outline-offset:2px;border-radius:4px}
`;

function ensureToolsStyle(doc) {
  if (!doc || doc.getElementById(TOOLS_STYLE_ID)) return;
  const el = doc.createElement("style");
  el.id = TOOLS_STYLE_ID;
  el.textContent = TOOLS_CSS;
  (doc.head || doc.documentElement).appendChild(el);
}

function readStored(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* ignore */
  }
}

/* Scrolls the PAGE so that an element inside the note iframe is
   comfortably visible below the sticky header. */
function scrollNoteElementIntoView(frame, el, offset = 150) {
  if (!frame || !el) return;
  const top =
    window.scrollY + frame.getBoundingClientRect().top + el.getBoundingClientRect().top - offset;
  window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
}

/* =========================================================
   1. FIND IN NOTE
========================================================= */

const SKIP_TAGS = /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|MARK)$/;
const MAX_MATCHES = 400;

function clearFindMarks(doc) {
  if (!doc) return;
  const parents = new Set();
  doc.querySelectorAll("mark.nr-find").forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parents.add(parent);
  });
  parents.forEach((parent) => parent.normalize());
}

const BLOCK_SELECTOR =
  "p,li,div,td,th,pre,h1,h2,h3,h4,h5,h6,blockquote,dd,dt,section,article,tr,ul,ol,table,main,header,footer,figcaption";

/* Finds every match of `query`. Text is joined per block first, so a phrase
   still matches when the note splits it over several inline elements (for
   example colored words inside a code block). Returns one array of <mark>
   elements per match (a match can span several elements). */
function markMatches(doc, query) {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(escaped, "gi");
  const groups = new Map();
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || !node.nodeValue) return NodeFilter.FILTER_REJECT;
      if (SKIP_TAGS.test(parent.tagName)) return NodeFilter.FILTER_REJECT;
      if (parent.closest(".nw-code-bar, #nr-pen-overlay")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const block = node.parentElement.closest(BLOCK_SELECTOR) || doc.body;
    if (!groups.has(block)) groups.set(block, []);
    groups.get(block).push(node);
  }

  const matches = [];
  for (const nodes of groups.values()) {
    if (matches.length >= MAX_MATCHES) break;
    let full = "";
    const starts = nodes.map((node) => {
      const start = full.length;
      full += node.nodeValue;
      return start;
    });

    const ranges = [];
    re.lastIndex = 0;
    let found = re.exec(full);
    while (found && matches.length + ranges.length < MAX_MATCHES) {
      if (!found[0]) {
        re.lastIndex += 1;
      } else {
        ranges.push([found.index, found.index + found[0].length]);
      }
      found = re.exec(full);
    }
    if (!ranges.length) continue;

    const segmentsByNode = nodes.map(() => []);
    ranges.forEach(([from, to], rangeIndex) => {
      nodes.forEach((node, nodeIndex) => {
        const nodeStart = starts[nodeIndex];
        const nodeEnd = nodeStart + node.nodeValue.length;
        const start = Math.max(from, nodeStart);
        const end = Math.min(to, nodeEnd);
        if (start < end) {
          segmentsByNode[nodeIndex].push({ start: start - nodeStart, end: end - nodeStart, rangeIndex });
        }
      });
    });

    const groupMarks = ranges.map(() => []);
    nodes.forEach((node, nodeIndex) => {
      const segments = segmentsByNode[nodeIndex];
      if (!segments.length) return;
      const text = node.nodeValue;
      const fragment = doc.createDocumentFragment();
      let last = 0;
      segments.forEach((segment) => {
        if (segment.start > last) {
          fragment.appendChild(doc.createTextNode(text.slice(last, segment.start)));
        }
        const mark = doc.createElement("mark");
        mark.className = "nr-find";
        mark.textContent = text.slice(segment.start, segment.end);
        fragment.appendChild(mark);
        groupMarks[segment.rangeIndex].push(mark);
        last = segment.end;
      });
      if (last < text.length) fragment.appendChild(doc.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(fragment, node);
    });
    groupMarks.forEach((marks) => matches.push(marks));
  }

  /* Back into reading order. */
  matches.sort((a, b) =>
    a[0].compareDocumentPosition(b[0]) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
  );
  return matches;
}

/* Opens folded sections / collapsed code so a match inside is visible. */
function revealElement(el) {
  const doc = el.ownerDocument;
  let changed = false;
  if (el.closest("[data-nw-hidden]")) {
    doc.querySelectorAll("[data-nw-folded]").forEach((head) => head.click());
    changed = true;
  }
  const block = el.closest(".nw-collapsed");
  if (block) {
    const button = block.previousElementSibling?.querySelector(".nw-code-btn");
    if (button && /more/i.test(button.textContent || "")) button.click();
    else block.classList.remove("nw-collapsed");
    changed = true;
  }
  return changed;
}

export function FindBar({ getDoc, getFrame, onClose }) {
  const [query, setQuery] = useState("");
  const [count, setCount] = useState(0);
  const [index, setIndex] = useState(0);
  const marksRef = useRef([]);
  const indexRef = useRef(0);
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      try {
        clearFindMarks(getDoc());
      } catch {
        /* the note may already be gone */
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const goTo = useCallback(
    (i) => {
      const marks = marksRef.current;
      if (!marks.length) return;
      const next = ((i % marks.length) + marks.length) % marks.length;
      getDoc()
        ?.querySelectorAll("mark.nr-find-current")
        .forEach((m) => m.classList.remove("nr-find-current"));
      marks[next].forEach((m) => m.classList.add("nr-find-current"));
      const el = marks[next][0];
      indexRef.current = next;
      setIndex(next);
      const revealed = revealElement(el);
      const scroll = () => scrollNoteElementIntoView(getFrame(), el);
      if (revealed) window.setTimeout(scroll, 120);
      else scroll();
    },
    [getDoc, getFrame]
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const doc = getDoc();
      if (!doc || !doc.body) return;
      ensureToolsStyle(doc);
      clearFindMarks(doc);
      const trimmed = query.trim();
      if (trimmed.length < 2) {
        marksRef.current = [];
        setCount(0);
        setIndex(0);
        return;
      }
      marksRef.current = markMatches(doc, trimmed);
      setCount(marksRef.current.length);
      if (marksRef.current.length) goTo(0);
      else setIndex(0);
    }, 180);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  function close() {
    try {
      clearFindMarks(getDoc());
    } catch {
      /* ignore */
    }
    onClose();
  }

  function onKeyDown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "Enter") {
      e.preventDefault();
      goTo(indexRef.current + (e.shiftKey ? -1 : 1));
    }
  }

  const trimmed = query.trim();
  const status =
    trimmed.length < 2 ? "Type 2+ letters" : count ? `${index + 1} / ${count}` : "No match";

  return (
    <div className="rt-bar rt-find" role="search">
      <input
        ref={inputRef}
        className="rt-input"
        type="search"
        inputMode="search"
        enterKeyHint="search"
        placeholder="Find in this note…"
        aria-label="Find in this note"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <span className="rt-status" aria-live="polite">
        {status}
      </span>
      <button
        type="button"
        className="rt-btn"
        onClick={() => goTo(indexRef.current - 1)}
        disabled={!count}
        aria-label="Previous match"
      >
        ▲
      </button>
      <button
        type="button"
        className="rt-btn"
        onClick={() => goTo(indexRef.current + 1)}
        disabled={!count}
        aria-label="Next match"
      >
        ▼
      </button>
      <button type="button" className="rt-btn rt-close" onClick={close} aria-label="Close find">
        ✕
      </button>
    </div>
  );
}

/* =========================================================
   2. READ ALOUD
========================================================= */

const EXCLUDED = "pre, script, style, noscript, .nw-code-bar, [data-nw-code], #nr-pen-overlay, kbd";
const RATES = [0.8, 1, 1.25, 1.5, 1.75];

/* Text of one block: its own text plus inline children, never nested
   blocks (those are read as their own blocks). */
function blockText(el) {
  const win = el.ownerDocument.defaultView;
  let text = "";
  el.childNodes.forEach((child) => {
    if (child.nodeType === 3) {
      text += child.nodeValue;
    } else if (child.nodeType === 1 && !child.matches(EXCLUDED)) {
      const display = win.getComputedStyle(child).display;
      if (display.startsWith("inline") && display !== "inline-block") {
        text += child.textContent;
      } else if (display === "inline-block" && !child.querySelector("p,li,div,h1,h2,h3,h4")) {
        text += child.textContent;
      }
    }
  });
  return text.replace(/\s+/g, " ").trim();
}

function collectReadableBlocks(doc) {
  const win = doc.defaultView;
  const blocks = [];
  doc.body.querySelectorAll("*").forEach((el) => {
    if (el.matches(EXCLUDED) || el.closest(EXCLUDED)) return;
    if (!el.getClientRects().length) return;
    const display = win.getComputedStyle(el).display;
    if (display.startsWith("inline") && display !== "inline-block") return;
    const text = blockText(el);
    if (text.length < 2 || !/[a-z0-9]/i.test(text)) return;
    blocks.push({ el, text });
  });
  return blocks;
}

function splitForSpeech(text, max = 200) {
  if (text.length <= max) return [text];
  const sentences = text.match(/[^.!?;:]+[.!?;:]?\s*/g) || [text];
  const chunks = [];
  let current = "";
  sentences.forEach((sentence) => {
    if ((current + sentence).length > max && current) {
      chunks.push(current.trim());
      current = sentence;
    } else {
      current += sentence;
    }
  });
  if (current.trim()) chunks.push(current.trim());
  return chunks.flatMap((chunk) => {
    if (chunk.length <= max * 1.5) return [chunk];
    const parts = [];
    for (let i = 0; i < chunk.length; i += max) parts.push(chunk.slice(i, i + max));
    return parts;
  });
}

export function ListenBar({ getDoc, getFrame, onClose, showToast }) {
  const [status, setStatus] = useState("idle"); // idle | playing | paused
  const [rate, setRate] = useState(() => {
    const saved = Number(readStored("notes-web-tts-rate", "1"));
    return RATES.includes(saved) ? saved : 1;
  });
  const [position, setPosition] = useState({ index: 0, total: 0 });

  const blocksRef = useRef([]);
  const indexRef = useRef(0);
  const tokenRef = useRef(0);
  const rateRef = useRef(rate);
  const utteranceRef = useRef(null);
  const speakingElRef = useRef(null);

  const synth = typeof window !== "undefined" ? window.speechSynthesis : null;

  function clearSpeakingClass() {
    if (speakingElRef.current) {
      try {
        speakingElRef.current.classList.remove("nr-speaking");
      } catch {
        /* ignore */
      }
      speakingElRef.current = null;
    }
  }

  function stopSpeech() {
    tokenRef.current += 1;
    try {
      synth?.cancel();
    } catch {
      /* ignore */
    }
  }

  function speakBlock(index, token) {
    if (token !== tokenRef.current) return;
    const blocks = blocksRef.current;
    clearSpeakingClass();
    if (index >= blocks.length) {
      indexRef.current = 0;
      setPosition({ index: 0, total: blocks.length });
      setStatus("idle");
      return;
    }
    indexRef.current = index;
    setPosition({ index, total: blocks.length });

    const { el, text } = blocks[index];
    try {
      el.classList.add("nr-speaking");
      speakingElRef.current = el;
      const frame = getFrame();
      const top = frame ? frame.getBoundingClientRect().top + el.getBoundingClientRect().top : 0;
      if (top < 100 || top > window.innerHeight - 220) {
        scrollNoteElementIntoView(frame, el, 140);
      }
    } catch {
      /* the note may have changed */
    }

    const chunks = splitForSpeech(text);
    const speakChunk = (k) => {
      if (token !== tokenRef.current) return;
      if (k >= chunks.length) {
        speakBlock(index + 1, token);
        return;
      }
      const utterance = new SpeechSynthesisUtterance(chunks[k]);
      utterance.rate = rateRef.current;
      utterance.lang = "en-IN";
      utterance.onend = () => speakChunk(k + 1);
      utterance.onerror = (e) => {
        if (e.error === "canceled" || e.error === "interrupted") return;
        speakChunk(k + 1);
      };
      utteranceRef.current = utterance; // keep a reference (browser GC bug)
      synth.speak(utterance);
    };
    speakChunk(0);
  }

  function play(fromVisible) {
    const doc = getDoc();
    if (!doc || !doc.body) return;
    ensureToolsStyle(doc);
    if (fromVisible || !blocksRef.current.length) {
      blocksRef.current = collectReadableBlocks(doc);
      if (!blocksRef.current.length) {
        showToast?.("Nothing to read in this note");
        onClose();
        return;
      }
      const frame = getFrame();
      const frameTop = frame ? frame.getBoundingClientRect().top : 0;
      const first = blocksRef.current.findIndex(
        ({ el }) => frameTop + el.getBoundingClientRect().top >= 70
      );
      indexRef.current = first === -1 ? 0 : first;
    }
    stopSpeech();
    const token = tokenRef.current;
    setStatus("playing");
    speakBlock(indexRef.current, token);
  }

  function pause() {
    stopSpeech();
    setStatus("paused");
  }

  function jump(delta) {
    const total = blocksRef.current.length;
    if (!total) return;
    const next = Math.min(total - 1, Math.max(0, indexRef.current + delta));
    stopSpeech();
    const token = tokenRef.current;
    if (status === "playing") {
      speakBlock(next, token);
    } else {
      clearSpeakingClass();
      indexRef.current = next;
      setPosition({ index: next, total });
      const { el } = blocksRef.current[next];
      el.classList.add("nr-speaking");
      speakingElRef.current = el;
      scrollNoteElementIntoView(getFrame(), el, 140);
    }
  }

  function changeRate(value) {
    rateRef.current = value;
    setRate(value);
    writeStored("notes-web-tts-rate", value);
    if (status === "playing") {
      stopSpeech();
      speakBlock(indexRef.current, tokenRef.current);
    }
  }

  function close() {
    stopSpeech();
    clearSpeakingClass();
    onClose();
  }

  useEffect(() => {
    play(true);
    return () => {
      stopSpeech();
      clearSpeakingClass();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const playing = status === "playing";

  return (
    <div className="rt-bar rt-listen" role="group" aria-label="Read aloud">
      <button
        type="button"
        className="rt-btn"
        onClick={() => jump(-1)}
        aria-label="Previous paragraph"
      >
        ⏮
      </button>
      <button
        type="button"
        className="rt-btn rt-play"
        onClick={() => (playing ? pause() : play(false))}
        aria-label={playing ? "Pause reading" : "Resume reading"}
      >
        {playing ? "⏸" : "▶"}
      </button>
      <button type="button" className="rt-btn" onClick={() => jump(1)} aria-label="Next paragraph">
        ⏭
      </button>
      <span className="rt-status" aria-live="polite">
        {position.total ? `${position.index + 1} / ${position.total}` : "…"}
      </span>
      <select
        className="rt-select"
        value={rate}
        onChange={(e) => changeRate(Number(e.target.value))}
        aria-label="Reading speed"
      >
        {RATES.map((r) => (
          <option key={r} value={r}>
            {r}×
          </option>
        ))}
      </select>
      <button type="button" className="rt-btn rt-close" onClick={close} aria-label="Stop reading">
        ✕
      </button>
    </div>
  );
}

/* =========================================================
   3. KEEP SCREEN ON
========================================================= */

export function useWakeLock(enabled) {
  useEffect(() => {
    if (!enabled || typeof navigator === "undefined" || !navigator.wakeLock) return undefined;
    let sentinel = null;
    let cancelled = false;

    const acquire = async () => {
      try {
        const lock = await navigator.wakeLock.request("screen");
        if (cancelled) {
          lock.release().catch(() => {});
          return;
        }
        sentinel = lock;
      } catch {
        /* denied (battery saver, background tab) - nothing to do */
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible" && (!sentinel || sentinel.released)) acquire();
    };

    acquire();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      if (sentinel) sentinel.release().catch(() => {});
    };
  }, [enabled]);
}

/* =========================================================
   4. COPY ALL CODE
========================================================= */

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/* Returns how many code blocks were copied (0 = none / failed). */
export async function copyAllCode(doc) {
  if (!doc || !doc.body) return 0;
  const blocks = Array.from(doc.querySelectorAll("[data-nw-code], pre"))
    .filter((el, i, all) => !all.some((other) => other !== el && other.contains(el)))
    .map((el) => (el.textContent || "").replace(/\s+$/, ""))
    .filter((text) => text.trim());
  if (!blocks.length) return 0;
  const ok = await writeClipboard(blocks.join("\n\n"));
  return ok ? blocks.length : 0;
}

/* =========================================================
   5. COPY NOTE TEXT
========================================================= */

/* Returns the number of characters copied (0 = nothing / failed). */
export async function copyNoteText(doc) {
  if (!doc || !doc.body) return 0;
  const hidden = Array.from(doc.querySelectorAll(".nw-code-bar, #nr-pen-overlay, script, style"));
  const previous = hidden.map((el) => el.style.display);
  hidden.forEach((el) => {
    el.style.display = "none";
  });
  let text = "";
  try {
    text = (doc.body.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
  } finally {
    hidden.forEach((el, i) => {
      el.style.display = previous[i];
    });
  }
  if (!text) return 0;
  return (await writeClipboard(text)) ? text.length : 0;
}