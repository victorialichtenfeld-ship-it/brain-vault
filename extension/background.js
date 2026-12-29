// Brain Data Vault Sensor: background worker.
// Holds recordings until the vault page collects and encrypts them. A recording
// is timing numbers only: no letters, no page addresses.
"use strict";
importScripts("steady.js");
const VAULT_PAGES = ["http://127.0.0.1:5180/", "http://localhost:5180/", "https://victorialichtenfeld-ship-it.github.io/brain-vault/"];
const MAX_WAITING = 200; // oldest recordings are dropped beyond this
const BATCH = 10;        // recordings handed to the vault page per request

// One storage change at a time, so two tabs cannot overwrite each other.
let queue = Promise.resolve();
const inOrder = (fn) => (queue = queue.then(fn, fn));

async function setPending(pending) {
  await chrome.storage.local.set({ pending });
  chrome.action.setBadgeText({ text: pending.length ? String(pending.length) : "" });
}
const fromVault = (sender) => VAULT_PAGES.some((p) => (sender.url || "").startsWith(p));

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || sender.id !== chrome.runtime.id || !sender.tab) return;
  if (msg.type === "chunk") {
    inOrder(async () => {
      const { pending = [], paused = false } = await chrome.storage.local.get(["pending", "paused"]);
      if (!paused) await setPending(pending.concat([msg.d]).slice(-MAX_WAITING));
    });
    return;
  }
  if (msg.type === "tally" && msg.t) {
    // Daily writing totals (counts only), kept 60 days, handed to the vault page.
    inOrder(async () => {
      const { tallies = {}, paused = false } = await chrome.storage.local.get(["tallies", "paused"]);
      if (paused) return;
      const d = new Date(), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const t = tallies[day] || { typed: 0, pasted: 0, pastes: 0, aiTyped: 0, aiVisits: 0 };
      for (const k of Object.keys(t)) t[k] += Math.max(0, Math.min(1e7, Number(msg.t[k]) || 0));
      tallies[day] = t;
      for (const k of Object.keys(tallies).sort().slice(0, -60)) delete tallies[k];
      await chrome.storage.local.set({ tallies });
    });
    return;
  }
  if (msg.type === "steady-click") {
    // Steady Hands: one number per click (how much the pointer corrected itself).
    inOrder(async () => {
      const { steady, paused = false } = await chrome.storage.local.get(["steady", "paused"]);
      if (paused) return;
      const s = Math.max(0, Math.min(15, Number(msg.s) || 0));
      await chrome.storage.local.set({ steady: SteadyCore.addClick(steady, s, Date.now()) });
    });
    return;
  }
  if (msg.type === "steady-helped") {
    inOrder(async () => {
      const { steady } = await chrome.storage.local.get("steady");
      const st = Object.assign(SteadyCore.fresh(), steady || {}), k = SteadyCore.day(Date.now());
      st.helped = st.helped || {}; st.helped[k] = (st.helped[k] || 0) + 1;
      for (const key of Object.keys(st.helped).sort().slice(0, -60)) delete st.helped[key];
      await chrome.storage.local.set({ steady: st });
    });
    return;
  }
  if (msg.type === "steady-zoom") {
    // A bit bigger on shaky days, in this tab only, and only if you have not zoomed it yourself.
    const tab = sender.tab.id;
    (async () => {
      try {
        const z = await chrome.tabs.getZoom(tab);
        if (msg.on && Math.abs(z - 1) < 0.01) { await chrome.tabs.setZoomSettings(tab, { mode: "automatic", scope: "per-tab" }); await chrome.tabs.setZoom(tab, 1.15); }
        else if (!msg.on && Math.abs(z - 1.15) < 0.01) await chrome.tabs.setZoom(tab, 1);
      } catch { /* tab closed or zoom not allowed on this page */ }
    })();
    return;
  }
  if (!fromVault(sender)) return;
  if (msg.type === "pending") {
    inOrder(async () => {
      const { pending = [], paused = false, tallies = {} } = await chrome.storage.local.get(["pending", "paused", "tallies"]);
      reply({ items: pending.slice(0, BATCH), total: pending.length, paused, tallies });
    });
    return true;
  }
  if (msg.type === "ack") {
    inOrder(async () => {
      const { pending = [] } = await chrome.storage.local.get("pending");
      await setPending(pending.slice(1));
      reply({ ok: true });
    });
    return true;
  }
});
