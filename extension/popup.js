"use strict";
const $ = (id) => document.getElementById(id);
async function show() {
  const { pending = [], paused = false } = await chrome.storage.local.get(["pending", "paused"]);
  $("state").innerHTML = `${paused ? "Paused." : "<b>On.</b>"} <b>${pending.length}</b> recording${pending.length === 1 ? "" : "s"} waiting for your vault. Open the vault page and unlock it to collect them.`;
  $("toggle").textContent = paused ? "Resume" : "Pause";
  showSteady();
}
async function showSteady() {
  const { steady, steadyMode: mode = "auto" } = await chrome.storage.local.get(["steady", "steadyMode"]);
  const st = Object.assign(SteadyCore.fresh(), steady || {}), now = Date.now(), d = SteadyCore.decide(st, now);
  const helped = (st.helped || {})[SteadyCore.day(now)] || 0;
  let t;
  if (mode === "off") t = "Off.";
  else if (mode === "on") t = "<b>Always on.</b>";
  else if (!d.ready) t = `Learning how you normally click: <b>${Math.min(d.base.n, SteadyCore.BASE_MIN)} of ${SteadyCore.BASE_MIN}</b> clicks, over at least 3 days. Then it helps by itself on shaky days.`;
  else if (d.recent < SteadyCore.RECENT) t = "Knows your normal. Checking today's clicks…";
  else t = d.shaky ? "<b>Your clicks are shakier than usual right now, so help is on.</b>" : "Your clicks look normal right now. Help is off.";
  if (helped) t += ` Stopped <b>${helped}</b> accidental double-click${helped === 1 ? "" : "s"} today.`;
  $("steady-state").innerHTML = t;
  for (const b of document.querySelectorAll("[data-mode]")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
}
for (const b of document.querySelectorAll("[data-mode]")) b.onclick = async () => {
  await chrome.storage.local.set({ steadyMode: b.dataset.mode });
  showSteady();
};
$("toggle").onclick = async () => {
  const { paused = false } = await chrome.storage.local.get("paused");
  await chrome.storage.local.set({ paused: !paused });
  show();
};
$("clear").onclick = async () => {
  await chrome.storage.local.set({ pending: [] });
  chrome.action.setBadgeText({ text: "" });
  show();
};
show();
