// Brain Data Vault Sensor: content script.
// On ordinary pages it measures typing rhythm: when keys go down and up and how
// the mouse moves. It never reads which key was pressed (only whether it was
// Backspace), never reads page text or addresses, and skips password fields.
// On the vault page it does not record; it only hands waiting recordings over.
(() => {
  "use strict";
  const VAULT_PAGES = ["http://127.0.0.1:5180/", "http://localhost:5180/", "https://victorialichtenfeld-ship-it.github.io/brain-vault/"];
  const KEYS = 120;      // hand over a recording every this many keys...
  const PAUSE_MS = 8000; // ...or after a pause this long
  const MIN_KEYS = 40;   // ...if at least this many keys were typed
  const STALE_MS = 30000; // a few stray keys followed by a long silence are dropped

  // The extension may be reloaded or removed while a page is open; then sending fails.
  const send = (msg) => { try { return chrome.runtime.sendMessage(msg).catch(() => null); } catch { return Promise.resolve(null); } };

  if (VAULT_PAGES.some((p) => location.href.startsWith(p))) {
    if (window.top !== window) return;
    window.addEventListener("message", async (e) => {
      if (e.source !== window || e.origin !== location.origin || !e.data || e.data.source !== "brainvault-page") return;
      if (e.data.type === "pull") {
        const r = await send({ type: "pending" });
        if (r) window.postMessage({ source: "brainvault-ext", type: "pending", items: r.items, total: r.total, paused: r.paused, tallies: r.tallies }, location.origin);
      } else if (e.data.type === "ack") {
        await send({ type: "ack" }); // removes the oldest waiting recording
      }
    });
    return;
  }

  const down = new Map(), mouse = { dist: 0, turns: 0, x: null, y: null, dx: 0, dy: 0 };
  let keys, backspaces, t0, last, prev, flight, dwell, timer = null, paused = false;
  const reset = () => { keys = backspaces = 0; t0 = last = prev = null; flight = []; dwell = []; mouse.dist = mouse.turns = 0; down.clear(); };
  reset();

  try {
    chrome.storage.local.get("paused").then((v) => { paused = Boolean(v.paused); });
    chrome.storage.onChanged.addListener((c) => { if (c.paused) { paused = Boolean(c.paused.newValue); reset(); } });
  } catch { /* extension context gone */ }

  const secret = (t) => Boolean(t && t.tagName === "INPUT" && t.type === "password");

  // Writing tallies for Think-First: how many keys you typed vs how much you
  // pasted, and how much you typed into AI chat sites. Counts and sizes only:
  // never the pasted text, never which page (only "an AI chat site" or not).
  const AI_HOSTS = ["chatgpt.com", "chat.openai.com", "claude.ai", "gemini.google.com", "copilot.microsoft.com", "perplexity.ai", "www.perplexity.ai", "poe.com", "chat.deepseek.com", "chat.mistral.ai", "grok.com"];
  const onAI = AI_HOSTS.includes(location.hostname);
  const tally = { typed: 0, pasted: 0, pastes: 0, aiTyped: 0, aiVisits: 0 };
  let tallyDirty = false;
  const sendTally = () => { if (!tallyDirty || paused) return; send({ type: "tally", t: { ...tally } }); for (const k in tally) tally[k] = 0; tallyDirty = false; };
  if (onAI && window.top === window) { tally.aiVisits = 1; tallyDirty = true; }
  setInterval(sendTally, 10000);
  window.addEventListener("paste", (e) => {
    if (paused || !e.isTrusted || secret(e.target)) return;
    const n = (e.clipboardData && e.clipboardData.getData("text") || "").length; // size only
    if (!n || onAI) return; // pasting into an AI chat is giving it context, not writing
    tally.pasted += n; tally.pastes++; tallyDirty = true;
  }, true);

  function flush() {
    const d = { v: 1, kind: "typing", source: "extension", at: Date.now(), keys, backspaces, durationMs: Math.round(last - t0), flight, dwell, mouse: { dist: Math.round(mouse.dist), turns: mouse.turns } };
    reset();
    send({ type: "chunk", d });
  }
  function check() {
    if (!keys) { clearInterval(timer); timer = null; return; }
    const quiet = performance.now() - last;
    if (keys >= MIN_KEYS && quiet > PAUSE_MS) flush();
    else if (quiet > STALE_MS) reset();
  }

  window.addEventListener("keydown", (e) => {
    if (paused || e.repeat || !e.isTrusted) return;
    if (secret(e.target)) { prev = null; return; } // nothing from password fields, not even timing
    if (e.key && e.key.length === 1) { if (onAI) tally.aiTyped++; else tally.typed++; tallyDirty = true; }
    const now = performance.now();
    if (t0 === null) t0 = now;
    keys++;
    if (e.key === "Backspace") backspaces++;
    if (prev !== null) flight.push(Math.round(now - prev));
    prev = last = now;
    down.set(e.code, now);
    if (!timer) timer = setInterval(check, 2000);
    if (keys >= KEYS) flush();
  }, true);
  window.addEventListener("keyup", (e) => {
    const t = down.get(e.code);
    if (t !== undefined) { dwell.push(Math.round(performance.now() - t)); down.delete(e.code); }
  }, true);
  window.addEventListener("mousemove", (e) => {
    if (paused) return;
    if (mouse.x !== null) {
      const dx = e.clientX - mouse.x, dy = e.clientY - mouse.y;
      mouse.dist += Math.hypot(dx, dy);
      if (dx * mouse.dx + dy * mouse.dy < 0) mouse.turns++;
      mouse.dx = dx; mouse.dy = dy;
    }
    mouse.x = e.clientX; mouse.y = e.clientY;
  }, true);
  window.addEventListener("pagehide", () => { if (keys >= MIN_KEYS) flush(); sendTally(); });

  // ----- Steady Hands -----
  // Learns how you normally point and click (positions and timing only, never
  // what you click). On shaky days, or when you switch it on, it helps: the page
  // gets a bit bigger, the thing under the mouse is outlined, and accidental
  // double-clicks on buttons and links are ignored. You choose Auto, On or Off.
  const Core = globalThis.SteadyCore;
  if (Core) {
    const CLICKABLE = "a[href], button, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=option], input[type=submit], input[type=button], input[type=checkbox], input[type=radio], select, summary, label";
    const TYPING = "input, textarea, [contenteditable=''], [contenteditable=true]";
    const top = window.top === window;
    const samples = [];
    let helping = false, zoomed = false, styleEl = null, miss = null, last = null;
    const el = (t) => (t instanceof Element ? t : null);
    window.addEventListener("pointermove", (e) => {
      if (paused || e.pointerType !== "mouse" || !e.isTrusted) return;
      samples.push([performance.now(), e.clientX, e.clientY]);
      if (samples.length > 150) samples.splice(0, samples.length - 150);
    }, { capture: true, passive: true });
    window.addEventListener("pointerdown", (e) => {
      if (paused || e.pointerType !== "mouse" || !e.isTrusted || e.button !== 0) return;
      const t = performance.now(), x = e.clientX, y = e.clientY, tgt = el(e.target);
      if (!tgt || tgt.closest(TYPING)) { miss = null; samples.length = 0; return; }
      const hit = tgt.closest(CLICKABLE);
      const near = Boolean(hit && miss && t - miss.t < 1500 && Math.hypot(x - miss.x, y - miss.y) < 50);
      miss = hit ? null : { t, x, y };
      send({ type: "steady-click", s: Core.clickScore(Core.corrections(samples, x, y, t), near) });
      samples.length = 0; // each click is judged only on the movement since the last one
    }, { capture: true, passive: true });
    // Accidental double-click guard (only while helping).
    window.addEventListener("click", (e) => {
      if (!helping || !e.isTrusted) return;
      const hit = el(e.target) && el(e.target).closest(CLICKABLE);
      const t = performance.now();
      if (hit && last && last.el === hit && e.detail >= 2 && t - last.t < 400 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 12) {
        e.preventDefault(); e.stopImmediatePropagation();
        send({ type: "steady-helped" });
        return;
      }
      last = hit ? { el: hit, t, x: e.clientX, y: e.clientY } : null;
    }, true);
    const apply = (on) => {
      if (on === helping) return;
      helping = on;
      if (on) {
        styleEl = document.createElement("style");
        styleEl.textContent = `:is(${CLICKABLE}):hover { outline: 3px solid #5ab0ff !important; outline-offset: 2px !important; }`;
        (document.head || document.documentElement).appendChild(styleEl);
        if (top) { send({ type: "steady-zoom", on: true }); zoomed = true; }
      } else {
        if (styleEl) styleEl.remove(); styleEl = null;
        if (zoomed) { send({ type: "steady-zoom", on: false }); zoomed = false; }
      }
    };
    let st = null, mode = "auto";
    try {
      chrome.storage.local.get(["steady", "steadyMode"]).then((v) => { st = v.steady; mode = v.steadyMode || "auto"; apply(Core.helpOn(st, mode)); });
      chrome.storage.onChanged.addListener((c) => {
        if (c.steady) st = c.steady.newValue;
        if (c.steadyMode) mode = c.steadyMode.newValue || "auto";
        if (c.steady || c.steadyMode) apply(Core.helpOn(st, mode));
      });
    } catch { /* extension context gone */ }
  }
})();
