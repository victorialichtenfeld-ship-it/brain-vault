// Brain Data Vault: front end for contracts/src/BrainVault.sol.
//  - the signal is your typing rhythm: key timings and mouse movement, never
//    the letters themselves; each recording is encrypted in the browser with
//    AES-256-GCM;
//  - the chain stores only each ciphertext's SHA-256 fingerprint, the owner's
//    per-app permissions and every read attempt;
//  - the data key and the demo app accounts are derived from one wallet
//    signature, so nothing secret is stored: unlocking the wallet restores them;
//  - nothing here prints, logs or renders a private key.
// In this demo the page releases data to an app after the contract allows the
// read. A real deployment needs a key holder that does that off chain.
"use strict";

const KEYSTORE = "brainvault.keystore.v1"; // encrypted JSON keystore (scrypt + AES-128-CTR)
const IDLE_LOCK_MS = 10 * 60 * 1000;
let LOG_WINDOW = 9000; // blocks of history to query; nodes cap eth_getLogs ranges
const SEED_MSG = "Brain Data Vault v1\n\nSigning this message unlocks your vault data key. Only sign it on the vault page.";
// Amounts for the local dev chain; boot() shrinks them on a public test chain,
// where coins come from a faucet in small amounts and fees are tiny.
let APP_FLOAT = ethers.parseEther("0.01"); // gas money sent to a demo app account
let APP_MIN = ethers.parseEther("0.002");
let FUND_BELOW = ethers.parseEther("0.05"); // ask for test coins under this balance
const LOCAL_PAGE = ["127.0.0.1", "localhost"].includes(location.hostname);
const CAPTURE_MS = 45000; // length of one typing recording
const BASELINE_MIN = 3;    // other recordings needed before scores compare you to your own normal
const LIVE_KEYS = 120;         // live mode saves a session every this many keys...
const LIVE_PAUSE_MS = 8000;    // ...or when you pause this long
const LIVE_MIN_KEYS = 40;      // ...with at least this many keys typed
const MIN_KEYS = 20;       // fewer key presses than this is too little to score
const SITE = "https://victorialichtenfeld-ship-it.github.io/brain-vault/";
const HINT = "Your typing rhythm is the signal. Only key timing is recorded, never the letters.";
const $ = (id) => document.getElementById(id);

// Network settings; boot() overrides them from web/vault.config.json.
let NET = { name: "Local dev chain", symbol: "ETH", evmRpc: "http://127.0.0.1:9545", chainId: 31337, local: true };
const short = (h, n = 6) => (h && h.length > 2 * n + 2 ? `${h.slice(0, n + 2)}…${h.slice(-n)}` : h || "");
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function ago(tsSec) {
  const s = Math.max(0, Math.round(Date.now() / 1000 - tsSec));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
function fmtCoin(wei, dp = 4) {
  const [whole, frac = ""] = ethers.formatEther(wei).split(".");
  const f = frac.slice(0, dp).replace(/0+$/, "");
  return BigInt(whole).toLocaleString("en-US") + (f ? "." + f : "");
}
function setConn(ok) {
  $("conn-dot").className = "dot " + (ok ? "live" : "down");
  $("conn-text").textContent = ok ? (NET.chainId === 31337 ? `${NET.name} · chain ${NET.chainId}` : "Online · free test network") : `Cannot reach ${NET.evmRpc}`;
}

const ABI = [
  "function storeSession(bytes32 fingerprint) returns (uint256)",
  "function grant(address app)",
  "function revoke(address app)",
  "function requestRead(address owner, uint256 sessionId) payable returns (bool)",
  "function setPrice(uint256 weiPerRead)",
  "function price(address owner) view returns (uint256)",
  "function credit(address account) view returns (uint256)",
  "function withdraw()",
  "function canRead(address owner, address app) view returns (bool)",
  "function sessionCount(address owner) view returns (uint256)",
  "function session(address owner, uint256 sessionId) view returns (bytes32 fingerprint, uint64 storedAt)",
  "event SessionStored(address indexed owner, uint256 indexed sessionId, bytes32 fingerprint)",
  "event AccessGranted(address indexed owner, address indexed app)",
  "event AccessRevoked(address indexed owner, address indexed app)",
  "event ReadAllowed(address indexed owner, address indexed app, uint256 indexed sessionId)",
  "event ReadDenied(address indexed owner, address indexed app, uint256 indexed sessionId)",
  "event PriceSet(address indexed owner, uint256 price)",
  "event ReadPaid(address indexed owner, address indexed app, uint256 indexed sessionId, uint256 amount)",
  "event Withdrawn(address indexed account, uint256 amount)",
];
const EVENT_LABEL = { SessionStored: "Session stored", AccessGranted: "Access granted", AccessRevoked: "Access revoked", ReadAllowed: "Read allowed", ReadDenied: "Read denied", PriceSet: "Price set", ReadPaid: "Paid read", Withdrawn: "Withdrawn" };
const APPS = [
  { id: "focus", name: "Focus Coach", desc: "Wellness app", color: "--s1" },
  { id: "lab", name: "Sleep Research Lab", desc: "University study", color: "--s3" },
  { id: "ads", name: "AdCorp", desc: "Advertising network", color: "--s2" },
];

const S = {
  cfg: null, provider: null, owner: null, address: null, vault: null, dataKey: null,
  apps: [], sessions: [], events: [], eventsFrom: 0, balance: 0n, price: 0n, earned: 0n,
  selected: null, tampered: null, busy: false, funding: false,
};
let idle = null;
let redraw = () => {};

const show = (id, on) => { $(id).hidden = !on; };
const status = (text, isErr = false) => { const el = $("status"); el.textContent = text; el.className = isErr ? "hint err" : "hint"; };
const errText = (err) => {
  const m = err.shortMessage || err.message || String(err);
  return /insufficient funds/i.test(m) ? `Not enough test coins to pay the fee. ${NET.local ? "Press Get test coins." : "Get more from the faucet."}` : m;
};
const sessionName = (id) => "S-" + String(id + 1).padStart(3, "0");
const readKeystore = () => { try { return localStorage.getItem(KEYSTORE); } catch { return null; } };

function notice(html) {
  show("locked", false); show("app", false); show("notice", true);
  $("notice-text").innerHTML = html;
}

// ---------- local ciphertext store (encrypted data only) ----------
const storeKey = () => `brainvault.data.v1:${S.cfg.chainId}:${S.cfg.address.toLowerCase()}:${S.address.toLowerCase()}`;
function readLocal() {
  try { return JSON.parse(localStorage.getItem(storeKey()) || "{}"); } catch { return {}; }
}
function writeLocal(id, iv, cipher) {
  const all = readLocal();
  all[id] = { iv: ethers.encodeBase64(iv), ct: ethers.encodeBase64(cipher) };
  try { localStorage.setItem(storeKey(), JSON.stringify(all)); return true; } catch { return false; }
}
// Ciphertext bytes for a session, with the demo's tampering applied.
function cipherOf(s) {
  if (!s.local) return null;
  const bytes = ethers.decodeBase64(s.local.ct);
  if (S.tampered === s.id) bytes[0] ^= 0xff;
  return bytes;
}
const matchesChain = (s) => ethers.sha256(cipherOf(s)) === s.fingerprint;
async function decrypt(s) {
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: ethers.decodeBase64(s.local.iv) }, S.dataKey, cipherOf(s)));
  if (plain[0] === 0x7b) return JSON.parse(new TextDecoder().decode(plain)); // "{": a typing recording
  return { legacy: true, wave: Array.from(new Float32Array(plain.buffer)) }; // from the simulated-signal version
}

// ---------- canvas ----------
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
function ctx2d() {
  const c = $("cv"), r = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
  c.width = w * r; c.height = h * r;
  const g = c.getContext("2d");
  g.scale(r, r);
  g.clearRect(0, 0, w, h);
  return { g, w, h };
}
function label(text, cls) { const l = $("view-label"); l.textContent = text; l.className = "pill " + cls; }
function drawWave(samples, upto = samples.length) {
  redraw = () => drawWave(samples, upto);
  const { g, w, h } = ctx2d();
  g.strokeStyle = "#ecebe6"; g.shadowColor = "rgba(236,235,230,0.35)"; g.shadowBlur = 8; g.lineWidth = 1.6; g.lineJoin = "round"; g.beginPath();
  for (let i = 0; i < upto; i++) {
    const x = (i / samples.length) * w, y = h / 2 - samples[i] * h * 0.35;
    if (i) g.lineTo(x, y); else g.moveTo(x, y);
  }
  g.stroke();
}
function drawNoise(bytes) {
  redraw = () => drawNoise(bytes);
  hideScores();
  const { g, w, h } = ctx2d(), cell = 6;
  g.fillStyle = cssVar("--ink");
  let k = 0;
  for (let y = 0; y < h; y += cell) for (let x = 0; x < w; x += cell) {
    g.globalAlpha = (bytes[k++ % bytes.length] / 255) * 0.45;
    g.fillRect(x, y, cell, cell);
  }
  g.globalAlpha = 1;
}
function drawMessage(text, colorVar) {
  redraw = () => drawMessage(text, colorVar);
  hideScores();
  const { g, w, h } = ctx2d();
  g.fillStyle = cssVar(colorVar); g.font = `500 14px ${cssVar("--font-data")}`; g.letterSpacing = "2px"; text = text.toUpperCase(); g.textAlign = "center";
  g.fillText(text, w / 2, h / 2 + 6);
}

// ---------- typing signal ----------
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const std = (xs) => { const m = avg(xs); return Math.sqrt(avg(xs.map((x) => (x - m) ** 2))); };
// Middle value: one key held down or one long think does not skew it.
const median = (xs) => { if (!xs.length) return 0; const a = [...xs].sort((p, q) => p - q), h = a.length >> 1; return a.length % 2 ? a[h] : (a[h - 1] + a[h]) / 2; };
// Enough keys for a steady reading (studies use minutes of typing; ~100 keys is the practical floor).
const GOOD_KEYS = 100;
// Gaps between key presses as a trace in [-1, 1] for the viewer.
function normalize(xs) {
  const m = avg(xs), sd = std(xs) || 1;
  return xs.map((x) => Math.max(-1, Math.min(1, (x - m) / (3 * sd))));
}
// What one recording measures. Every score is built from these numbers.
function features(d) {
  // Medians, not averages: research on typing and sleepiness (Giancardo et al.
  // 2015) found key hold time the clearest sign, and it is easily skewed by
  // one key held down. Pauses are per 100 keys so long and short recordings compare.
  const f = d.flight.filter((x) => x <= 2000), gap = median(f), mean = avg(f);
  return {
    gap,                                                      // ms between key presses (median)
    rhythm: mean ? std(f) / mean : 0,                         // unevenness of those gaps
    hold: median(d.dwell),                                    // ms a key stays down (median)
    holdVar: holdSpread(d.dwell),                             // how uneven those holds are (neuroQWERTY)
    errors: d.keys ? d.backspaces / d.keys : 0,               // share of keys that were Backspace
    pauses: d.keys ? (d.flight.filter((x) => x > 1000).length / d.keys) * 100 : 0, // per 100 keys
    speed: d.durationMs ? Math.round(d.keys / (d.durationMs / 60000)) : 0,
    jitter: d.mouse.dist ? Math.min(20, (d.mouse.turns / d.mouse.dist) * 400) : 0,
  };
}
const pct = (x) => Math.round(Math.max(0, Math.min(100, x)));
// Spread of key hold times (interquartile range over median). Giancardo et al.
// 2016 found the shape of the hold-time spread, not the average, separated
// early Parkinson's from controls during everyday typing.
function holdSpread(dw) {
  const a = (dw || []).filter((x) => x > 0 && x < 1500).sort((p, q) => p - q);
  if (a.length < 20) return 0;
  const q = (f) => a[Math.min(a.length - 1, Math.floor(f * (a.length - 1)))], m = q(0.5);
  return m ? (q(0.75) - q(0.25)) / m : 0;
}
// Rough 0-100 estimates using the same rules for everyone. Used until the vault
// has learned your normal. Heuristics, not a medical reading.
const score = (d) => scoreX(features(d));
function scoreX(x) {
  return {
    speed: x.speed,
    focus: pct(100 - Math.max(0, x.rhythm - 0.3) * 90 - x.pauses * 6 - x.errors * 120),
    fatigue: pct((x.gap - 140) / 4 + (x.hold - 95) / 1.8 + x.errors * 100),
    stress: pct(x.errors * 220 + Math.max(0, x.rhythm - 0.5) * 60 + Math.max(0, x.speed - 330) / 6 + x.jitter),
  };
}

// Measurements of every typing recording that decrypts on this device.
// Decrypted in memory only; nothing is stored.
async function featureRows() {
  const rows = [];
  for (const s of S.sessions) {
    if (!s.local) continue;
    try { const d = await decrypt(s); if (!d.legacy) rows.push({ id: s.id, at: d.at ? Math.round(d.at / 1000) : s.storedAt, x: features(d) }); } catch { /* altered copy: leave it out */ }
  }
  return rows;
}
// Your normal: the average and spread of each measurement over a set of recordings.
function baseOf(rows) {
  const base = { n: rows.length };
  if (rows.length >= BASELINE_MIN) for (const k of Object.keys(rows[0].x)) {
    const xs = rows.map((r) => r.x[k]);
    base[k] = { m: avg(xs), sd: std(xs) };
  }
  return base;
}
const baseline = async (exceptId) => baseOf((await featureRows()).filter((r) => r.id !== exceptId));
// Smallest spread to assume, so a few near-identical recordings cannot turn a
// tiny change into a huge score.
const SPREAD_FLOOR = { holdVar: 0.05, gap: 15, rhythm: 0.08, hold: 10, errors: 0.02, pauses: 1, speed: 25, jitter: 1.5 };
// Scores against your normal: 50 means "as usual for you", each 15 points is one
// typical swing of yours.
const personalScore = (d, base) => scoreVsNormal(features(d), base);
function scoreVsNormal(x, base) {
  const z = {};
  for (const k of Object.keys(x)) z[k] = Math.max(-3, Math.min(3, (x[k] - base[k].m) / Math.max(base[k].sd, SPREAD_FLOOR[k])));
  return {
    speed: x.speed,
    speedVs: base.speed.m ? Math.round((x.speed / base.speed.m - 1) * 100) : 0,
    focus: pct(50 - 15 * (0.4 * z.rhythm + 0.3 * z.pauses + 0.2 * z.errors + 0.1 * z.gap)),
    fatigue: pct(50 + 15 * (0.5 * z.hold + 0.3 * z.gap + 0.2 * z.errors)),
    stress: pct(50 + 15 * (0.4 * z.errors + 0.25 * z.rhythm + 0.2 * z.speed + 0.15 * z.jitter)),
  };
}
// ---------- learning you ----------
// General rules miss how one person differs from another. Once you have given
// enough check-ins, the vault fits a small model (ridge regression) from your
// typing measurements to how you said you felt, and blends it in. Everything
// is computed here in the browser from your decrypted data.
const CAL_MIN = 6;
const FEATS = ["gap", "rhythm", "hold", "errors", "pauses", "speed", "jitter"];
const TARGETS = [["focus", "focus"], ["fatigue", "tired"], ["stress", "stress"]];
const zOf = (x, base) => FEATS.map((k) => Math.max(-3, Math.min(3, (x[k] - base[k].m) / Math.max(base[k].sd, SPREAD_FLOOR[k]))));
function ridge(X, y, lam = 3) {
  const p = X[0].length;
  const A = Array.from({ length: p }, (_, i) => Array.from({ length: p }, (_, j) => X.reduce((t, r) => t + r[i] * r[j], 0) + (i === j && i > 0 ? lam : 0)));
  const b = Array.from({ length: p }, (_, i) => X.reduce((t, r, k) => t + r[i] * y[k], 0));
  for (let c = 0; c < p; c++) {
    let m = c;
    for (let r = c + 1; r < p; r++) if (Math.abs(A[r][c]) > Math.abs(A[m][c])) m = r;
    [A[c], A[m]] = [A[m], A[c]]; [b[c], b[m]] = [b[m], b[c]];
    const d = A[c][c] || 1e-9;
    for (let r = 0; r < p; r++) { if (r === c) continue; const f = A[r][c] / d; for (let k = c; k < p; k++) A[r][k] -= f * A[c][k]; b[r] -= f * b[c]; }
  }
  return b.map((v, i) => v / (A[i][i] || 1e-9));
}
// Training examples: each checked-in recording, measured against the normal of the rest.
function samplesOf(rows) {
  const out = [];
  for (const r of rows) {
    const c = checkins[r.id], others = rows.filter((o) => o !== r);
    if (c && others.length >= BASELINE_MIN) out.push({ z: zOf(r.x, baseOf(others)), c });
  }
  return out;
}
function fitCalib(samples) {
  if (samples.length < CAL_MIN) return null;
  const X = samples.map((t) => [1, ...t.z]), m = { n: samples.length };
  for (const [k, q] of TARGETS) m[k] = ridge(X, samples.map((t) => t.c[q]));
  return m;
}
// Blend: the more check-ins, the more weight on what it learned about you (up to 75%).
function applyCalib(sc, z, m) {
  if (!m) return sc;
  const w = Math.min(0.75, m.n / (m.n + 6)), out = { ...sc, tuned: m.n };
  for (const [k] of TARGETS) {
    const pred = m[k].reduce((t, b, i) => t + b * (i ? z[i - 1] : 1), 0); // predicted 1-5 answer
    out[k] = pct((1 - w) * sc[k] + w * (50 + 25 * (pred - 3)));
  }
  return out;
}
let calib = null;
function versusNormal(v) {
  const d = v - 50, dir = d > 0 ? "higher" : "lower";
  return Math.abs(d) < 8 ? "normal for you" : Math.abs(d) < 20 ? `a bit ${dir} than usual` : `much ${dir} than usual`;
}
// How much to trust a reading. People type very differently, so readings only
// mean much once compared with your own normal; short samples are noisy.
function confidence(keys, n, tuned = 0) {
  if (n < BASELINE_MIN) return { level: "low", why: `Still learning your normal (${n} of ${BASELINE_MIN} recordings). Until then this is a rough guess from general rules.` };
  if (keys < GOOD_KEYS) return { level: "medium", why: `Compared with your normal from ${n} recordings${tuned ? ` and tuned to you from ${tuned} check-ins` : ""}, but only ${keys} keys. Type longer for a steadier reading.` };
  if (tuned) return { level: tuned >= 10 ? "good" : "medium", why: `Compared with your normal from ${n} recordings and tuned to you from ${tuned} check-ins. 50 means the same as usual.${tuned < 10 ? " Sharper after 10 check-ins." : ""}` };
  if (n < 8) return { level: "medium", why: `Compared with your normal from ${n} recordings. 50 means the same as usual. Answer ${CAL_MIN} check-ins and it starts learning you.` };
  return { level: "medium", why: `Compared with your normal from ${n} recordings. Answer ${CAL_MIN} check-ins and it starts learning you.` };
}
function hideScores() { $("scores").hidden = $("scores-note").hidden = true; if ($("advice")) $("advice").hidden = true; }
function renderScores(d, base, lead = "") {
  const personal = base.n >= BASELINE_MIN, sc = personal ? applyCalib(personalScore(d, base), zOf(features(d), base), calib) : d.scores, vs = sc.speedVs;
  const gauge = (k, v, p, color, sub) => `<div class="stat gauge" style="--p:${p};--c:var(${color})">
    <div class="ring"><b data-to="${v}">${v}</b></div>
    <div class="gauge-text"><span class="k">${k}</span>${sub ? `<span class="sub">${sub}</span>` : ""}</div></div>`;
  const of100 = (k, v, color) => gauge(k, v, v, color, personal ? versusNormal(v) : "out of 100");
  $("scores").innerHTML = of100("Focus", sc.focus, "--s1") + of100("Fatigue", sc.fatigue, "--s2") + of100("Stress", sc.stress, "--s3")
    + gauge("Speed", sc.speed, Math.min(100, sc.speed / 6), "--muted", personal && Math.abs(vs) >= 5 ? `keys/min · ${Math.abs(vs)}% ${vs > 0 ? "faster" : "slower"} than usual` : "keys per minute");
  // Live mode redraws every second, so only animate a one-off reading.
  $("scores").classList.toggle("still", Boolean(lead));
  if (!lead && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    $("scores").querySelectorAll("[data-to]").forEach((el) => {
      const to = Number(el.dataset.to), t0 = performance.now();
      const step = (t) => { const k = Math.max(0, Math.min(1, (t - t0) / 1000)); el.textContent = Math.round(to * (1 - (1 - k) ** 3)); if (k < 1) requestAnimationFrame(step); };
      requestAnimationFrame(step);
    });
  }
  const conf = confidence(d.keys, base.n, sc.tuned || 0);
  $("scores-note").innerHTML = `<span class="conf conf-${conf.level}">Confidence: ${conf.level}</span> ${esc(lead + conf.why)}`;
  $("scores").hidden = $("scores-note").hidden = false;
  if (!lead) renderAdvice(sc, conf.level === "low"); // live mode only shows advice when it nudges
  return sc;
}
// Decrypts a session into the viewer. Throws if the ciphertext was altered.
async function reveal(s) {
  const d = await decrypt(s);
  if (d.legacy) { hideScores(); return drawWave(d.wave); }
  const rest = (await featureRows()).filter((r) => r.id !== s.id), base = baseOf(rest);
  calib = fitCalib(samplesOf(rest)); // learned without this recording, so it can't peek at its own answer
  drawWave(normalize(d.flight));
  renderScores(d, base);
}

// ---------- what to do about a reading ----------
// One clear suggestion per reading, with a timer that does it. Thresholds use
// the same 0-100 scale as the gauges (50 = your normal once it is learned).
function adviceFor(sc) {
  if (sc.stress >= 65) return { key: "breathe", title: "Stress is up", text: "Your typing is tense: more mistakes and an uneven rhythm. One minute of slow breathing brings it down.", btn: "Breathe for 1 minute" };
  if (sc.fatigue >= 65) return { key: "break", title: "You're getting tired", text: "Slower keys and longer pauses. A 5-minute break away from the screen helps more than pushing on.", btn: "Start a 5-minute break" };
  if (sc.focus <= 40) return { key: "sprint", title: "Focus is low", text: "Your rhythm is scattered. Pick one small task and do only that for 10 minutes.", btn: "Start a 10-minute sprint" };
  if (sc.focus >= 65 && sc.fatigue < 50) return { key: "deep", title: "You're sharp right now", text: "Steady rhythm, few mistakes. Use it on your hardest task.", btn: "Start a 25-minute focus block" };
  return { key: "ok", title: "Normal for you", text: "Nothing stands out. Keep going, and check again in an hour or when you feel off.", btn: null };
}
function renderAdvice(sc, low) {
  const box = $("advice");
  if (!box) return;
  const a = adviceFor(sc);
  box.innerHTML = `<span class="k">What to do now</span><strong>${esc(a.title)}</strong><p>${esc(a.text)}</p>`
    + (a.btn ? `<button type="button" class="primary small" data-coach="${a.key}">${esc(a.btn)}</button>` : "")
    + `<p class="fine hint">${low ? "Rough guess until it learns your normal. " : ""}Read from your typing rhythm. An estimate, not a medical reading.</p>`;
  box.dataset.key = a.key;
  box.hidden = false;
}
const COACH = {
  breathe: { title: "Breathe", secs: 60, text: "In through your nose as the circle grows, out slowly as it shrinks." },
  break: { title: "Break", secs: 300, text: "Stand up, look at something far away, drink some water. This tab will tell you when it's time." },
  sprint: { title: "10-minute sprint", secs: 600, text: "One small task only. Close everything else." },
  deep: { title: "Focus block", secs: 1500, text: "Your hardest task. Notifications off. Record a session afterwards to see how it went." },
  sigh: { title: "Cyclic sighing", secs: 300, text: "Two breaths in through the nose, one long breath out through the mouth.", pattern: [["in", 2000, "Breathe in through your nose…"], ["in", 1000, "…and a little more"], ["out", 6000, "Long, slow breath out through your mouth"]] },
  walk: { title: "Walk outside", secs: 600, text: "Phone in your pocket. Look around, not down. Come back and take a reading." },
  nap: { title: "10-minute nap", secs: 600, text: "Lie down, close your eyes. Even if you don't fall asleep, it helps. This tab will tell you when." },
  dump: { title: "Brain dump", secs: 120, text: "Write down every open loop in your head: tasks, worries, ideas. Don't sort, just dump." },
  move: { title: "Move", secs: 120, text: "Stairs, squats, a fast walk around the room. Get your heart up a little." },
};
let coach = null;
const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
function startCoach(key) {
  const c = COACH[key];
  if (!c) return;
  stopCoach(true);
  // Remember what was tried and from which reading, to check later whether it helped.
  const before = live ? S.sessions[S.sessions.length - 1]?.id : S.selected;
  if (before != null && S.dataKey) { (checkins._fx ||= []).push({ key, before, at: Date.now(), secs: c.secs }); saveCheckins(); }
  const end = performance.now() + c.secs * 1000, title = document.title;
  coach = { key, end, title, timer: null, breath: null };
  $("coach-title").textContent = c.title; $("coach-text").textContent = c.text;
  $("breath").hidden = key !== "breathe";
  $("coach-stop").textContent = "Stop";
  show("coach", true);
  if (c.pattern) {
    const b = $("breath"); $("breath").hidden = false;
    const step = (i) => { if (!coach) return; const [cls, ms, t] = c.pattern[i % c.pattern.length]; b.className = "breath " + cls; $("coach-text").textContent = t; coach.breath = setTimeout(() => step(i + 1), ms); };
    step(0);
  } else if (key === "breathe") {
    const b = $("breath");
    const cycle = (inhale) => { if (!coach) return; b.className = "breath " + (inhale ? "in" : "out"); $("coach-text").textContent = inhale ? "Breathe in…" : "Breathe out slowly…"; coach.breath = setTimeout(() => cycle(!inhale), inhale ? 4000 : 6000); };
    cycle(true);
  }
  const tick = () => {
    const left = Math.max(0, Math.ceil((end - performance.now()) / 1000));
    $("coach-time").textContent = mmss(left);
    document.title = `${mmss(left)} · ${c.title}`;
    if (left <= 0) finishCoach();
  };
  tick();
  coach.timer = setInterval(tick, 500);
  $("coach").scrollIntoView({ block: "nearest", behavior: "smooth" });
}
function finishCoach() {
  if (!coach) return;
  const { key } = coach;
  stopCoach(true);
  $("breath").hidden = true;
  $("coach-title").textContent = "Done";
  $("coach-time").textContent = key === "breathe" ? "Nice." : "Time's up.";
  $("coach-text").textContent = "Record a quick session to see if it helped.";
  $("coach-stop").textContent = "Close";
  show("coach", true);
}
function stopCoach(keepOpen) {
  if (coach) { clearInterval(coach.timer); clearTimeout(coach.breath); document.title = coach.title; coach = null; }
  if (!keepOpen) show("coach", false);
}
$("advice")?.addEventListener("click", (e) => { const b = e.target.closest("[data-coach]"); if (b) startCoach(b.dataset.coach); });
$("coach-stop")?.addEventListener("click", () => stopCoach(false));

// ---------- check-ins ----------
// After a recording you can say how you actually feel. Kept encrypted in this
// browser with your data key, never on chain. They let the vault show how often
// its readings match you.
const CHECK_QS = [["focus", "Focused"], ["tired", "Tired"], ["stress", "Stressed"]];
const checkKey = () => `brainvault.checkin.v1:${S.cfg.chainId}:${S.cfg.address.toLowerCase()}:${S.address.toLowerCase()}`;
let checkins = {}, checkFor = null, checkVals = {};
async function loadCheckins() {
  checkins = {};
  try {
    const raw = JSON.parse(localStorage.getItem(checkKey()) || "null");
    if (!raw) return;
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ethers.decodeBase64(raw.iv) }, S.dataKey, ethers.decodeBase64(raw.ct));
    checkins = JSON.parse(new TextDecoder().decode(plain)) || {};
  } catch { checkins = {}; }
}
async function saveCheckins() {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, S.dataKey, new TextEncoder().encode(JSON.stringify(checkins))));
  try { localStorage.setItem(checkKey(), JSON.stringify({ iv: ethers.encodeBase64(iv), ct: ethers.encodeBase64(ct) })); } catch { /* storage blocked */ }
}
function askCheckin(id) {
  if (!$("checkin")) return;
  checkFor = id; checkVals = {};
  $("ci-scales").innerHTML = CHECK_QS.map(([q, label]) => `<div class="scale" data-q="${q}"><span>${label}</span>${[1, 2, 3, 4, 5].map((v) => `<button type="button" data-v="${v}" aria-pressed="false" aria-label="${label} ${v} of 5">${v}</button>`).join("")}</div>`).join("")
    + `<div class="scale-ends"><span></span><span>1 not at all</span><span>5 very</span></div>`;
  $("ci-save").disabled = true;
  show("checkin", true);
}
$("ci-scales")?.addEventListener("click", (e) => {
  const b = e.target.closest("[data-v]"); if (!b) return;
  const row = b.closest("[data-q]");
  checkVals[row.dataset.q] = Number(b.dataset.v);
  row.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  $("ci-save").disabled = CHECK_QS.some(([q]) => !checkVals[q]);
});
$("ci-save")?.addEventListener("click", async () => {
  if (checkFor == null) return;
  checkins[checkFor] = { ...checkVals, at: Date.now() };
  await saveCheckins();
  show("checkin", false);
  status(`Thanks. ${sessionName(checkFor)} now has your check-in, so the vault can tell how well it reads you.`);
  checkFor = null;
  loadTrend();
});
$("ci-skip")?.addEventListener("click", () => { show("checkin", false); checkFor = null; });
// How often the reading points the same way as your check-in: above or below
// your normal against more or less than "3". Answers of 3 do not count.
function agreement(rows) {
  // Each recording is judged by a model that never saw it (leave-one-out), so
  // the score is honest rather than graded on its own homework.
  const per = { focus: [0, 0], fatigue: [0, 0], stress: [0, 0] };
  let ruleHit = 0, tunedN = 0;
  for (const r of rows) {
    const c = checkins[r.id];
    if (!c) continue;
    const others = rows.filter((o) => o !== r);
    let rule = scoreX(r.x), sc = rule;
    if (others.length >= BASELINE_MIN) {
      const base = baseOf(others), m = fitCalib(samplesOf(others));
      rule = scoreVsNormal(r.x, base); sc = applyCalib(rule, zOf(r.x, base), m);
      if (m) tunedN++;
    }
    for (const [k, self] of [["focus", c.focus], ["fatigue", c.tired], ["stress", c.stress]]) {
      if (!self || self === 3) continue;
      per[k][1]++;
      if ((sc[k] > 50) === (self > 3)) per[k][0]++;
      if ((rule[k] > 50) === (self > 3)) ruleHit++;
    }
  }
  const hit = per.focus[0] + per.fatigue[0] + per.stress[0], n = per.focus[1] + per.fatigue[1] + per.stress[1];
  return { hit, n, per, ruleHit, tunedN };
}
function renderAccuracy(rows) {
  const el = $("accuracy");
  if (!el) return;
  const { hit, n, per, ruleHit, tunedN } = agreement(rows);
  if (!n) { el.innerHTML = rows.length ? `<span class="muted">Does it read you right? After each recording, answer the quick check-in. This line will show how often the readings match how you felt.</span>` : ""; return; }
  const part = (k, name) => (per[k][1] ? `${name} ${per[k][0]}/${per[k][1]}` : null);
  el.innerHTML = `Reads you right <b>${hit} of ${n}</b> times (${Math.round((hit / n) * 100)}%). <span class="muted">${[part("focus", "Focus"), part("fatigue", "Fatigue"), part("stress", "Stress")].filter(Boolean).join(" · ")}${tunedN ? `. Tuned to you; general rules alone: ${Math.round((ruleHit / n) * 100)}%` : `. Starts learning you after ${CAL_MIN} check-ins`}${n < 9 ? ". A few more check-ins make this reliable." : "."}</span>`;
}

// ---------- trend chart ----------
const SERIES = [["focus", "Focus", "--s1"], ["fatigue", "Fatigue", "--s2"], ["stress", "Stress", "--s3"]];
const DAY_PARTS = [[5, "morning"], [12, "afternoon"], [17, "evening"], [22, "night"]];
const dayPart = (ts) => { const h = new Date(ts * 1000).getHours(); return (DAY_PARTS.filter(([from]) => h >= from).pop() || DAY_PARTS[3])[1]; };
let trendPts = [];
async function loadTrend() {
  if (!S.owner) return;
  const rows = await featureRows();
  trendPts = rows.length > BASELINE_MIN
    ? rows.map((r) => { const o = rows.filter((x) => x !== r), b = baseOf(o); return { id: r.id, at: r.at, ...applyCalib(scoreVsNormal(r.x, b), zOf(r.x, b), fitCalib(samplesOf(o))) }; }) : [];
  const need = BASELINE_MIN + 1 - rows.length;
  $("trend-note").textContent = trendPts.length ? insight(trendPts)
    : `Record ${need} more session${need === 1 ? "" : "s"} to see your trend. The chart compares each session with your own normal.`;
  drawTrend();
  renderReport(trendPts);
  if (trendPts.length) renderWorks(trendPts); else if ($("works")) $("works").hidden = true;
  renderToday(trendPts, rows.length);
  renderFocusCost();
  renderAuthor();
  renderLab();
  renderNow();
  renderWeather();
  renderCheckup(rows);
  renderStudy();
  if ($("wr-open")) $("wr-open").hidden = trendPts.length < 3;
  renderAccuracy(rows);
  renderHabit();
}
// ---------- weekly report ----------
// A summary of the last 7 days against the 7 before, from the same scores the
// chart shows. Computed here from decrypted data; nothing is sent anywhere.
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
function bestOf(pts, keyOf, valOf = (p) => p.focus) {
  const groups = {};
  for (const p of pts) (groups[keyOf(p)] ||= []).push(valOf(p));
  const ranked = Object.entries(groups).filter(([, v]) => v.length >= 2).map(([k, v]) => [k, Math.round(avg(v))]).sort((a, b) => b[1] - a[1]);
  return ranked.length >= 2 ? ranked[0] : null;
}
function streakDays(pts) {
  const days = new Set(pts.map((p) => new Date(p.at * 1000).toDateString()));
  const d = new Date();
  if (!days.has(d.toDateString())) d.setDate(d.getDate() - 1); // today not recorded yet still keeps the streak
  let n = 0;
  while (days.has(d.toDateString())) { n++; d.setDate(d.getDate() - 1); }
  return n;
}
let reportText = "";
function renderReport(pts) {
  const box = $("report");
  if (!box) return; // a cached older page
  if (!pts.length) { box.hidden = true; return; }
  const now = Date.now() / 1000, WEEK = 7 * 86400;
  const week = pts.filter((p) => p.at > now - WEEK), prev = pts.filter((p) => p.at <= now - WEEK && p.at > now - 2 * WEEK);
  const focus = week.length ? Math.round(avg(week.map((p) => p.focus))) : null;
  const delta = focus != null && prev.length ? focus - Math.round(avg(prev.map((p) => p.focus))) : null;
  const time = bestOf(pts, (p) => dayPart(p.at)), day = bestOf(pts, (p) => WEEKDAYS[new Date(p.at * 1000).getDay()]);
  const streak = streakDays(pts);
  const tile = (k, v, sub) => `<div class="stat"><span class="k">${k}</span><span class="v">${v}</span><span class="sub">${sub}</span></div>`;
  const trend = delta == null ? "no earlier week yet" : delta === 0 ? "same as last week" : `<span class="${delta > 0 ? "up" : "down"}">${delta > 0 ? "+" : ""}${delta}</span> vs last week`;
  $("report-stats").innerHTML =
    tile("Sessions", week.length, prev.length ? `${prev.length} the week before` : "in the last 7 days")
    + tile("Avg focus", focus ?? "–", focus == null ? "nothing this week" : trend)
    + tile("Sharpest", time ? time[0] : "–", time ? `focus ${time[1]} on average` : "record at other times")
    + tile("Streak", `${streak} day${streak === 1 ? "" : "s"}`, streak ? "in a row with a session" : "record today to start one");
  const lines = [];
  if (focus != null) lines.push(`Focus this week: ${focus}${delta ? ` (${delta > 0 ? "up" : "down"} ${Math.abs(delta)} on last week)` : ""}.`);
  if (time) lines.push(`You are sharpest in the ${time[0]}.`);
  if (day) lines.push(`Your best day is ${day[0]} (focus ${day[1]}).`);
  if (!time || !day) lines.push("Record at different times and days to find your best ones.");
  $("report-note").textContent = lines.join(" ");
  reportText = `My Brain Data Vault week: ${week.length} session${week.length === 1 ? "" : "s"}${focus != null ? `, focus ${focus}` : ""}${time ? `, sharpest in the ${time[0]}` : ""}${streak > 1 ? `, ${streak}-day streak` : ""}. 50 is my normal. ${SITE}`;
  box.hidden = false;
}
// ---------- what works for you ----------
// After a timer, the next recording (within 45 minutes of it ending) is the
// "after" reading. Comparing before and after shows whether each tip works
// for this person, in their own numbers.
const FX = { breathe: ["Breathing", "stress", -1], break: ["Breaks", "fatigue", -1], sprint: ["Sprints", "focus", 1], deep: ["Focus blocks", "focus", 1] };
function linkAfter(id) {
  const fx = (checkins._fx || []).filter((f) => f.after == null && f.before !== id && Date.now() - f.at < (f.secs + 45 * 60) * 1000).pop();
  if (!fx) return;
  fx.after = id;
  saveCheckins();
  setTimeout(() => status(`${sessionName(id)} is your after-${FX[fx.key][0].toLowerCase().replace(/s$/, "")} reading. See "What works for you" to find out if it helped.`), 50);
}
function renderWorks(pts) {
  const box = $("works");
  if (!box) return;
  const by = Object.fromEntries(pts.map((p) => [p.id, p])), items = [];
  for (const [key, [name, metric, dir]] of Object.entries(FX)) {
    const ds = (checkins._fx || []).filter((f) => f.key === key && by[f.before] && by[f.after]).map((f) => by[f.after][metric] - by[f.before][metric]);
    if (!ds.length) continue;
    const d = Math.round(avg(ds)), good = d * dir >= 5, word = metric === "fatigue" ? "tiredness" : metric;
    items.push(`<li class="${good ? "yes" : "no"}"><span class="ic">${good ? "✓" : "–"}</span><span><b>${name} ${key === "breathe" ? (good ? "works for you" : "doesn't help much yet") : (good ? "work for you" : "don't help much yet")}.</b> <span class="muted">${word[0].toUpperCase() + word.slice(1)} ${d > 0 ? "+" : ""}${d} on average after (${ds.length} time${ds.length === 1 ? "" : "s"}).</span></span></li>`);
  }
  // A plan for the day from when you are sharpest and when you tire.
  const sharp = bestOf(pts, (p) => dayPart(p.at)), tired = bestOf(pts, (p) => dayPart(p.at), (p) => p.fatigue);
  const plan = [];
  if (sharp) plan.push(`hard work in the <b>${sharp[0]}</b> (focus ${sharp[1]})`);
  if (tired && (!sharp || tired[0] !== sharp[0])) plan.push(`a break planned in the <b>${tired[0]}</b>, when you tire most (fatigue ${tired[1]})`);
  if (plan.length) items.unshift(`<li class="yes"><span class="ic">→</span><span><b>Your plan:</b> ${plan.join("; ")}.</span></li>`);
  $("works-list").innerHTML = items.join("");
  $("works-note").textContent = items.length < 2
    ? "Try a suggestion when one comes up, then record again after the timer. The vault will tell you which ones actually work for you."
    : "From your own before-and-after readings. Keep what works, drop what doesn't.";
  box.hidden = false;
}
// ---------- habit: home screen app and daily reminder ----------
if ("serviceWorker" in navigator && location.protocol !== "file:") navigator.serviceWorker.register("sw.js").catch(() => {});
let installEvt = null;
const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; });
addEventListener("appinstalled", () => { if ($("install")) $("install").hidden = true; status("Added to your home screen. Open it from there next time."); });
function renderHabit() {
  if (!$("habit")) return;
  $("install").hidden = standalone();
  const today = new Date().toDateString();
  const did = S.sessions.some((x) => x.local && new Date(Number(x.storedAt || 0) * 1000).toDateString() === today);
  $("habit-note").innerHTML = did ? "You have a reading today. It learns you from a reading a day. Two things help:"
    : `<span class="today-nudge">No reading yet today.</span> It learns you from a reading a day. Two things help:`;
}
$("install")?.addEventListener("click", async () => {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  if (installEvt && !ios) {
    try { await installEvt.prompt(); const r = await installEvt.userChoice; installEvt = null; if (r.outcome === "accepted") $("install").hidden = true; return; }
    catch { /* browser refused the prompt: show the steps instead */ }
  }
  $("install-help").textContent = ios
    ? "On iPhone: tap the Share button (the square with an arrow) at the bottom of Safari, then \"Add to Home Screen\"."
    : "In your browser menu (⋮ or the share button), choose \"Install app\" or \"Add to Home screen\".";
  $("install-help").hidden = false;
});
// A repeating calendar event works on every phone and computer, with no server
// and nothing about you sent anywhere.
$("remind")?.addEventListener("click", () => {
  const [h, m] = ($("remind-time").value || "10:00").split(":").map(Number), d = new Date();
  d.setHours(h, m, 0, 0); if (d < new Date()) d.setDate(d.getDate() + 1);
  const p2 = (n) => String(n).padStart(2, "0"), local = (x) => `${x.getFullYear()}${p2(x.getMonth() + 1)}${p2(x.getDate())}T${p2(x.getHours())}${p2(x.getMinutes())}00`;
  const end = new Date(d.getTime() + 5 * 60000), stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Brain Data Vault//EN", "BEGIN:VEVENT",
    `UID:brainvault-${Date.now()}@brain-vault`, `DTSTAMP:${stamp}`, `DTSTART:${local(d)}`, `DTEND:${local(end)}`, "RRULE:FREQ=DAILY",
    "SUMMARY:Brain Vault check-in (1 min)", `DESCRIPTION:Type for 45 seconds and answer the check-in. ${SITE}`, `URL:${SITE}`,
    "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Brain Vault check-in", "TRIGGER:PT0M", "END:VALARM", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([ics], { type: "text/calendar" })); a.download = "brain-vault-reminder.ics";
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  status(`Reminder file made for ${p2(h)}:${p2(m)} every day. Open it to add it to your calendar.`);
});
// Remember whether "Privacy & proof" was left open.
{
  const adv = $("advanced"), k = "brainvault.advanced";
  if (adv) { try { adv.open = localStorage.getItem(k) === "1"; } catch {} adv.addEventListener("toggle", () => { try { localStorage.setItem(k, adv.open ? "1" : "0"); } catch {} }); }
}
// ---------- brain readiness: one number a day ----------
// Like a fitness tracker's readiness score, from your own readings: high focus,
// low fatigue and low stress against your normal. 50 is an ordinary day for you.
const readinessOf = (p) => pct(0.45 * p.focus + 0.3 * (100 - p.fatigue) + 0.25 * (100 - p.stress));
const dayKey = (ts) => new Date(ts * 1000).toDateString();
function dailyReadiness(pts) {
  const days = {};
  for (const p of pts) (days[dayKey(p.at)] ||= []).push(p);
  return Object.entries(days).map(([k, ps]) => ({
    day: k, at: ps[0].at, n: ps.length, score: Math.round(avg(ps.map(readinessOf))),
    fatigue: avg(ps.map((p) => p.fatigue)), stress: avg(ps.map((p) => p.stress)),
  })).sort((a, b) => a.at - b.at);
}
// Early sign of burnout: tiredness and stress above your normal for most of the
// last week, or readiness sliding well below the two weeks before.
function burnoutRisk(days) {
  const now = Date.now() / 1000, D = 86400;
  const wk = days.filter((d) => d.at > now - 7 * D), before = days.filter((d) => d.at <= now - 7 * D && d.at > now - 21 * D);
  if (wk.length < 3) return null;
  const highDays = wk.filter((d) => d.fatigue >= 58 && d.stress >= 55).length;
  const drop = before.length >= 3 ? avg(before.map((d) => d.score)) - avg(wk.map((d) => d.score)) : 0;
  if (highDays >= Math.ceil(wk.length * 0.6)) return { why: `Tired and stressed above your normal on ${highDays} of your last ${wk.length} days.` };
  if (drop >= 12) return { why: `Your readiness dropped ${Math.round(drop)} points compared with the two weeks before.` };
  return null;
}
function renderToday(pts, nRows) {
  if (!$("today")) return;
  const ring = $("today-ring");
  if (!pts.length) {
    const have = Math.min(nRows, BASELINE_MIN + 1), need = BASELINE_MIN + 1;
    $("today-score").textContent = "–"; ring.style.setProperty("--p", (have / need) * 100); ring.className = "today-ring";
    $("today-k").textContent = "Brain readiness";
    $("today-title").textContent = have ? `${have} of ${need} readings. Almost there.` : "Unlocks after 4 readings";
    $("today-tip").textContent = "Take readings at different times of day. After 4, you get one score each day, like a fitness tracker for your brain, plus a plan for the day.";
    $("today-progress").hidden = false; $("today-progress").firstElementChild.style.width = `${(have / need) * 100}%`;
    $("burnout").hidden = true; $("today-spark").hidden = true;
    return;
  }
  $("today-progress").hidden = true;
  const days = dailyReadiness(pts), last = days[days.length - 1], isToday = last.day === new Date().toDateString();
  const sc = last.score, prev = days.length > 1 ? days[days.length - 2].score : null;
  ring.style.setProperty("--p", sc); ring.className = "today-ring " + (sc >= 60 ? "great" : sc < 42 ? "low" : "");
  $("today-score").textContent = sc;
  $("today-k").textContent = `Brain readiness · ${isToday ? "today" : "last reading " + new Date(last.at * 1000).toLocaleDateString(undefined, { weekday: "long" })}${prev != null ? ` · ${sc === prev ? "same as the day before" : `${sc > prev ? "+" : ""}${sc - prev} vs the day before`}` : ""}`;
  const sharp = bestOf(pts, (p) => dayPart(p.at));
  const [title, tip] = sc >= 60 ? ["Great day for hard work", `Put your hardest task first${sharp ? `, ideally in the ${sharp[0]} when you're sharpest` : ""}. Protect the time: notifications off.`]
    : sc >= 42 ? ["A normal day", `Steady work is fine. Take a short break every hour${sharp ? ` and save deep work for the ${sharp[0]}` : ""}.`]
    : ["Take it easy today", "Lighter tasks, more breaks, and an earlier night. Pushing hard on a low day usually costs you tomorrow."];
  $("today-title").textContent = isToday ? title : `${title} (from your last reading)`;
  $("today-tip").textContent = isToday ? tip : "Take a reading to get today's score.";
  const risk = burnoutRisk(days);
  $("burnout").hidden = !risk;
  if (risk) $("burnout").innerHTML = `<strong>Burnout warning</strong><p>${esc(risk.why)} This is how burnout usually starts. Act now, before it hits:</p><ul><li>Pick one evening this week with no work at all.</li><li>Sleep 30 minutes earlier for 3 nights.</li><li>Take the break when the vault suggests it.</li></ul><p class="hint">An early sign from your typing, not a diagnosis. If you feel this way for weeks, talk to someone you trust or a doctor.</p>`;
  // last 14 days
  const D = 86400, end = Math.floor(Date.now() / 1000), cells = [];
  for (let i = 13; i >= 0; i--) { const k = new Date((end - i * D) * 1000).toDateString(); cells.push(days.find((d) => d.day === k) || null); }
  if (cells.filter(Boolean).length >= 2) {
    const W = 280, H = 70, x = (i) => 6 + (i / 13) * (W - 12), y = (v) => H - 8 - (v / 100) * (H - 16);
    const pts2 = cells.map((c, i) => (c ? [x(i), y(c.score)] : null)).filter(Boolean);
    $("today-spark").innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="Readiness, last 14 days"><line x1="0" x2="${W}" y1="${y(50)}" y2="${y(50)}" stroke="currentColor" stroke-opacity="0.18" stroke-dasharray="3 4" vector-effect="non-scaling-stroke"/><polyline fill="none" stroke="#ecebe6" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" points="${pts2.map((p) => p.join(",")).join(" ")}"/></svg><div class="lbl"><span>14 days ago</span><span>Readiness · 50 = your normal</span><span>Today</span></div>`;
    $("today-spark").hidden = false;
  } else $("today-spark").hidden = true;
}
function insight(pts) {
  const groups = {};
  for (const p of pts) (groups[dayPart(p.at)] ||= []).push(p.focus);
  const parts = Object.entries(groups).filter(([, v]) => v.length >= 2).map(([k, v]) => [k, Math.round(avg(v))]).sort((a, b) => b[1] - a[1]);
  if (parts.length < 2) return "50 is your normal. Record at different times of day to find out when you are sharpest.";
  const [best, worst] = [parts[0], parts[parts.length - 1]];
  return `You are sharpest in the ${best[0]} (focus ${best[1]} on average) and least focused in the ${worst[0]} (${worst[1]}). 50 is your normal.`;
}
function drawTrend() {
  const box = $("trend"), pts = trendPts;
  $("trend-legend").hidden = !pts.length;
  if (!pts.length) { box.innerHTML = ""; box.hidden = true; return; }
  box.hidden = false;
  const W = Math.max(320, box.clientWidth), H = 230, L = 34, R = 92, T = 12, B = 26;
  const X = (i) => L + (pts.length === 1 ? 0 : (i / (pts.length - 1)) * (W - L - R)), Y = (v) => T + (1 - v / 100) * (H - T - B);
  const every = Math.ceil(pts.length / Math.max(2, Math.floor((W - L - R) / 70)));
  let g = "";
  for (const v of [0, 50, 100]) g += `<line class="grid${v === 50 ? " mid" : ""}" x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}"/><text class="tick" x="${L - 8}" y="${Y(v) + 4}" text-anchor="end">${v}</text>`;
  pts.forEach((p, i) => { if (i % every === 0 || i === pts.length - 1) g += `<text class="tick" x="${X(i)}" y="${H - 6}" text-anchor="middle">${sessionName(p.id)}</text>`; });
  for (const [key, , color] of SERIES) {
    g += `<polyline class="line" style="stroke:var(${color})" points="${pts.map((p, i) => `${X(i)},${Y(p[key])}`).join(" ")}"/>`;
    if (pts.length <= 40) g += pts.map((p, i) => `<circle class="mark" style="fill:var(${color})" cx="${X(i)}" cy="${Y(p[key])}" r="4"/>`).join("");
  }
  // Direct labels at the line ends, nudged apart so they never overlap.
  const last = pts[pts.length - 1], ends = SERIES.map(([key, name]) => ({ name, v: last[key], y: Y(last[key]) })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) ends[i].y = Math.max(ends[i].y, ends[i - 1].y + 15);
  ends[ends.length - 1].y = Math.min(ends[ends.length - 1].y, H - B);
  for (let i = ends.length - 2; i >= 0; i--) ends[i].y = Math.min(ends[i].y, ends[i + 1].y - 15);
  for (const e of ends) g += `<text class="end" x="${W - R + 12}" y="${e.y + 4}">${e.name} ${e.v}</text>`;
  g += `<line class="cross" id="trend-cross" y1="${T}" y2="${H - B}" hidden/>`;
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Focus, fatigue and stress for each session, compared with your normal">${g}</svg><div id="trend-tip" class="tip" hidden></div>`;
  const svg = box.firstChild, tip = $("trend-tip"), cross = $("trend-cross");
  const nearest = (e) => { const x = e.clientX - svg.getBoundingClientRect().left; return Math.max(0, Math.min(pts.length - 1, Math.round(((x - L) / (W - L - R)) * (pts.length - 1)) || 0)); };
  svg.onmousemove = (e) => {
    const i = nearest(e), p = pts[i];
    cross.setAttribute("x1", X(i)); cross.setAttribute("x2", X(i)); cross.style.display = "";
    tip.innerHTML = `<div><strong>${sessionName(p.id)}</strong> <span class="muted">${esc(new Date(p.at * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}</span></div>`
      + SERIES.map(([key, name, color]) => `<div><i style="background:var(${color})"></i>${name} <b>${p[key]}</b> <span class="muted">${versusNormal(p[key])}</span></div>`).join("");
    tip.hidden = false;
    tip.style.left = `${Math.max(4, Math.min(X(i) + 12, W - tip.offsetWidth - 4))}px`;
  };
  svg.onmouseleave = () => { tip.hidden = true; cross.style.display = "none"; };
  cross.style.display = "none";
  svg.onclick = (e) => { if (live) return; const id = pts[nearest(e)].id; if (S.tampered !== id) S.tampered = null; select(id); };
}

// Collects key timings and mouse movement. Key identity is used only to count
// Backspace and to pair a key's press with its release; it is never stored.
function recorder(onKey = () => {}) {
  const down = new Map(), mouse = { dist: 0, turns: 0, x: null, y: null, dx: 0, dy: 0 };
  let keys, backspaces, t0, last, flight, dwell, keyAt = -1e9, softAt = -1e9;
  const reset = () => { keys = backspaces = 0; t0 = last = null; flight = []; dwell = []; mouse.dist = mouse.turns = 0; };
  reset();
  const peek = () => {
    const d = { v: 1, kind: "typing", keys, backspaces, durationMs: Math.round(last - t0), flight: flight.slice(), dwell: dwell.slice(), mouse: { dist: Math.round(mouse.dist), turns: mouse.turns } };
    d.scores = score(d);
    return d;
  };
  const press = (now, isBackspace) => {
    if (t0 === null) t0 = now;
    keys++;
    if (isBackspace) backspaces++;
    if (last !== null) flight.push(Math.round(now - last));
    last = now;
    onKey(flight);
  };
  // Phone keyboards differ: some send "Unidentified" key presses (Android), and
  // swipe or predictive keyboards may send only input events. An input event
  // with no key press just before it counts as a press of its own.
  const SOFT_MS = 80;
  return {
    get keys() { return keys; },
    get t0() { return t0; },
    get last() { return last; },
    peek,
    take() { const d = peek(); reset(); return d; },
    onDown(e) {
      if (e.repeat) return;
      const now = performance.now();
      keyAt = now;
      const soft = e.key === "Unidentified" || e.keyCode === 229;
      if (soft) softAt = now;
      press(now, e.key === "Backspace");
      down.set(e.code || "soft", now);
    },
    onUp(e) {
      const k = e.code || "soft", t = down.get(k);
      if (t !== undefined) { dwell.push(Math.round(performance.now() - t)); down.delete(k); }
    },
    onInput(e) {
      const now = performance.now(), del = /^delete/.test(e.inputType || "");
      if (now - keyAt < SOFT_MS) { if (del && now - softAt < SOFT_MS) backspaces++; return; } // already counted by its key press
      press(now, del);
    },
    onMove(e) {
      if (mouse.x !== null) {
        const dx = e.clientX - mouse.x, dy = e.clientY - mouse.y;
        mouse.dist += Math.hypot(dx, dy);
        if (dx * mouse.dx + dy * mouse.dy < 0) mouse.turns++;
        mouse.dx = dx; mouse.dy = dy;
      }
      mouse.x = e.clientX; mouse.y = e.clientY;
    },
  };
}
function listen(ta, rec, on) {
  const f = on ? "addEventListener" : "removeEventListener";
  ta[f]("keydown", rec.onDown); ta[f]("keyup", rec.onUp); ta[f]("input", rec.onInput); document[f]("mousemove", rec.onMove);
}

// Records one timed typing session. Resolves to the recording,
// { tooShort: true }, or null when cancelled.
function capture() {
  return new Promise((resolve) => {
    const ta = $("cap-text");
    let timer = null;
    const rec = recorder((flight) => {
      if (!timer) timer = setInterval(tick, 200);
      if (flight.length > 1) drawWave(normalize(flight));
    });
    const finish = (result) => {
      clearInterval(timer);
      listen(ta, rec, false);
      ta.value = "";
      show("capture", false);
      resolve(result);
    };
    const save = () => finish(rec.keys < MIN_KEYS ? { tooShort: true } : rec.take());
    function tick() {
      const left = CAPTURE_MS - (performance.now() - rec.t0);
      $("cap-count").textContent = `${Math.max(0, Math.ceil(left / 1000))}s`;
      if (left <= 0) save();
    }
    listen(ta, rec, true);
    $("cap-stop").onclick = save;
    $("cap-cancel").onclick = () => finish(null);
    $("cap-count").textContent = `${CAPTURE_MS / 1000}s`;
    ta.value = "";
    show("capture", true);
    ta.focus();
  });
}

// ---------- focus cost and flow ----------
// While you write in live mode, the vault notices when you leave (another tab,
// another app, your phone) and measures, from your own key rhythm, how long it
// takes you to get back to the rhythm you had before you left. It also spots
// stretches of steady, unbroken typing: flow. All of it stays on this device.
const FT = { WIN: 20, PRE: 40, MIN_AWAY_MS: 2000, CAP_MS: 30 * 60000 };
let ft = null;
function rhythmOf(times) {
  const f = []; for (let i = 1; i < times.length; i++) { const g = times[i] - times[i - 1]; if (g <= 2000) f.push(g); }
  if (f.length < 5) return null;
  const m = avg(f); return { gap: median(f), cv: m ? std(f) / m : 0 };
}
function ftStart(ta) {
  ft = { times: [], pending: null, flowSince: null, keyAt: -1e9, ta };
  ft.onKey = (e) => { if (e.repeat) return; ft.keyAt = performance.now(); ftKey(ft.keyAt); };
  ft.onInput = () => { const now = performance.now(); if (now - ft.keyAt > 80) ftKey(now); };
  ta.addEventListener("keydown", ft.onKey); ta.addEventListener("input", ft.onInput);
}
function ftStop() {
  if (!ft) return;
  if (ft.pending?.returnAt) ftRecord(ft.pending, performance.now(), false);
  ft.ta.removeEventListener("keydown", ft.onKey); ft.ta.removeEventListener("input", ft.onInput);
  ft = null; show("flowbar", false); document.title = "Brain Data Vault";
}
function ftKey(now) {
  ft.times.push(now); if (ft.times.length > 600) ft.times.splice(0, ft.times.length - 600);
  const p = ft.pending;
  if (p?.returnAt) {
    const since = ft.times.filter((t) => t >= p.returnAt);
    if (since.length >= FT.WIN) {
      const r = rhythmOf(since.slice(-FT.WIN));
      if (r && r.cv <= p.pre.cv * 1.2 + 0.05 && r.gap <= p.pre.gap * 1.25) ftRecord(p, since[since.length - FT.WIN], true);
    }
  }
}
function ftLeave() {
  if (!ft || ft.pending) return;
  const now = performance.now(), recent = ft.times.filter((t) => t > now - 90000);
  const pre = recent.length >= 25 ? rhythmOf(ft.times.slice(-FT.PRE)) : null;
  ft.pending = pre ? { leaveAt: now, pre } : { leaveAt: now, pre: null };
  ft.flowSince = null;
}
function ftReturn() {
  if (!ft || !ft.pending || ft.pending.returnAt) return;
  const now = performance.now(), p = ft.pending, away = now - p.leaveAt;
  if (!p.pre || away < FT.MIN_AWAY_MS) { ft.pending = null; return; } // wasn't working yet, or just a blink
  p.returnAt = now; p.away = away;
  flowBar(`Welcome back (away ${fmtDur(away)}). Measuring how long it takes you to get back into rhythm…`, true);
}
function ftRecord(p, recoveredAt, ok) {
  const cost = Math.min(FT.CAP_MS, Math.max(0, recoveredAt - p.returnAt));
  ft.pending = null;
  (checkins._sw ||= []).push({ at: Date.now(), away: Math.round(p.away), cost: Math.round(cost), ok });
  if (checkins._sw.length > 1000) checkins._sw.splice(0, checkins._sw.length - 1000);
  if (S.dataKey) saveCheckins();
  if (ok && cost < 3000) { flowBar("Straight back into rhythm. That switch cost you almost nothing.", true); status(`You got straight back into rhythm after that switch. See "Focus cost" for your average.`); }
  else if (ok) { flowBar(`Back in rhythm. That switch cost you ${fmtDur(cost)} of focus.`, true); status(`That switch cost you ${fmtDur(cost)} to get back into rhythm. See "Focus cost" for your average.`); }
  renderFocusCost();
}
// Flow: three minutes or more of steady typing with no long breaks, at or
// steadier than your usual rhythm.
function ftFlowTick() {
  if (!ft || ft.pending) return;
  const now = performance.now(), last3 = ft.times.filter((t) => t > now - 180000);
  const gaps = last3.slice(1).map((t, i) => t - last3[i]), longest = Math.max(0, ...gaps, now - (ft.times[ft.times.length - 1] ?? now));
  const r = rhythmOf(ft.times.slice(-60)), usual = live?.base?.rhythm?.m;
  const steady = r && r.cv <= (usual ? usual + 0.05 : 0.65);
  if (last3.length >= 60 && longest < 20000 && steady) {
    ft.flowSince ??= last3[0];
    const mins = Math.floor((now - ft.flowSince) / 60000);
    flowBar(`In flow${mins ? ` for ${mins} min` : ""}. Don't switch now. ${focusCostLine()}`, false);
    document.title = `● Flow · Brain Data Vault`;
  } else if (ft.flowSince) {
    const mins = (now - ft.flowSince) / 60000;
    if (mins >= 1) { (checkins._flow ||= []).push({ at: Date.now(), mins: Math.round(mins * 10) / 10 }); if (S.dataKey) saveCheckins(); renderFocusCost(); }
    ft.flowSince = null; show("flowbar", false); document.title = "Brain Data Vault";
  }
}
function flowBar(text, back) { $("flow-text").textContent = text; $("flowbar").classList.toggle("back", back); show("flowbar", true); }
const fmtDur = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}`; };
function focusCostLine() {
  const sw = (checkins._sw || []).filter((x) => x.ok);
  return sw.length >= 2 ? `A switch costs you about ${fmtDur(median(sw.map((x) => x.cost)))}.` : "";
}
addEventListener("blur", ftLeave);
addEventListener("focus", ftReturn);
document.addEventListener("visibilitychange", () => (document.hidden ? ftLeave() : ftReturn()));
function renderFocusCost() {
  if (!$("fcost")) return;
  const all = checkins._sw || [], ok = all.filter((x) => x.ok), today = new Date().toDateString();
  const isToday = (x) => new Date(x.at).toDateString() === today;
  const flowToday = (checkins._flow || []).filter(isToday).reduce((t, x) => t + x.mins, 0);
  if (!all.length && !flowToday) { $("fc-stats").innerHTML = ""; return; }
  const tile = (k, v, sub) => `<div class="stat"><span class="k">${k}</span><span class="v">${v}</span><span class="sub">${sub}</span></div>`;
  const per = ok.length ? median(ok.map((x) => x.cost)) : null, tdy = all.filter(isToday);
  const lost = tdy.reduce((t, x) => t + x.cost, 0);
  const short = ok.filter((x) => x.away < 60000), long = ok.filter((x) => x.away >= 60000);
  $("fc-stats").innerHTML = tile("Per switch", per != null ? fmtDur(per) : "–", ok.length ? `your median, ${ok.length} switch${ok.length === 1 ? "" : "es"}` : "no recovery measured yet")
    + tile("Lost today", fmtDur(lost), `${tdy.length} switch${tdy.length === 1 ? "" : "es"} today`)
    + tile("Flow today", `${Math.round(flowToday)} min`, "steady, unbroken focus");
  const lines = [];
  if (per != null) lines.push(`Every time you leave, it takes you about <b>${fmtDur(per)}</b> to get back into rhythm.`);
  if (short.length >= 2 && long.length >= 2) {
    const a = median(short.map((x) => x.cost)), b = median(long.map((x) => x.cost));
    lines.push(b > a * 1.3 ? `Quick checks (under a minute) cost you ${fmtDur(a)}; longer breaks cost ${fmtDur(b)}. If you must check, keep it short.`
      : `Even a quick check costs you ${fmtDur(a)}, about as much as a long break (${fmtDur(b)}). Batch your checks instead of glancing often.`);
  }
  if (tdy.length >= 3 && per != null) lines.push(`Checking messages once an hour instead of ${tdy.length} times would have saved you about ${fmtDur(Math.max(0, lost - per))} today.`);
  if (!lines.length) lines.push("Keep writing in Live mode. Your personal numbers get sharper with every switch.");
  $("fc-note").innerHTML = lines.join(" ");
}

// ---------- brain experiments ----------
// Personal before/after curves (n-of-1 science). You tag what you had; each
// reading in the hours after is compared with your OWN readings at the same
// time of day on untagged days, so "you're always slow at 3 pm" doesn't get
// blamed on the coffee. Effects are averaged per occasion (one busy day can't
// dominate) and get a confidence from how often they repeat. Studies behind
// the idea: at-home typing tracked medicine response over 24 weeks (Matarazzo
// 2019), typing timing caught post-sleep grogginess (Giancardo 2015).
const STD_W = [[-3, 0, "Before"], [0, 1, "0–1 h"], [1, 3, "1–3 h"], [3, 6, "3–6 h"], [6, 12, "6–12 h"]];
const LONG_W = [...STD_W, [12, 36, "Next day"]];
const SLEEP_W = [[0, 4, "Morning"], [4, 9, "Afternoon"], [9, 16, "Evening"]];
const LAB = {
  coffee: { ic: "☕", name: "Coffee", w: STD_W, what: "coffee" },
  energy: { ic: "⚡", name: "Energy drink", w: STD_W, what: "an energy drink" },
  alcohol: { ic: "🍷", name: "Alcohol", w: LONG_W, what: "a drink", local: true },
  badsleep: { ic: "😴", name: "Bad night", w: SLEEP_W, what: "a bad night", sleep: true },
  goodsleep: { ic: "🌙", name: "Great night", w: SLEEP_W, what: "a great night's sleep", sleep: true },
  workout: { ic: "🏃", name: "Workout", w: STD_W, what: "a workout" },
  outside: { ic: "🌳", name: "Time outside", w: STD_W, what: "time outside" },
  social: { ic: "📱", name: "Scrolling", w: STD_W, what: "scrolling social media" },
  meal: { ic: "🍝", name: "Big meal", w: STD_W, what: "a big meal" },
  sugar: { ic: "🍩", name: "Sugar", w: STD_W, what: "sugar" },
  meds: { ic: "💊", name: "Medicine", w: LONG_W, what: "", named: true, meds: true },
  custom: { ic: "✏️", name: "Other", w: LONG_W, what: "", named: true },
};
const H = 3600;
let labPick = null, labTimer = null;
const labKeyOf = (t) => (LAB[t.kind]?.named ? `${t.kind}:${(t.name || "").toLowerCase()}` : t.kind);
const labLabel = (key) => { const [kind, name] = key.split(":"); const k = LAB[kind]; return { ...k, name: name ? name[0].toUpperCase() + name.slice(1) : k.name, what: name || k.what }; };
const brainOf = (p) => readinessOf(p);
const hourOf = (ts) => { const d = new Date(ts * 1000); return d.getHours() + d.getMinutes() / 60; };
const hourGap = (a, b) => { const d = Math.abs(a - b) % 24; return Math.min(d, 24 - d); };
// Effect of one tag key on your readings, window by window.
function labEffect(key, pts) {
  const tags = (checkins._tags || []).filter((t) => labKeyOf(t) === key).map((t) => t.at / 1000);
  const W = labLabel(key).w, maxH = W[W.length - 1][1];
  // "Usual" = readings with nothing logged around them (any tag), so one
  // thing's after-effects (a hangover) can't leak into another's baseline.
  const spans = (checkins._tags || []).map((t) => { const w = labLabel(labKeyOf(t)).w; return [t.at / 1000 - 3 * H, t.at / 1000 + w[w.length - 1][1] * H]; });
  const clean = pts.filter((p) => !spans.some(([a, b]) => p.at > a && p.at < b));
  const metrics = { brain: brainOf, focus: (p) => p.focus, energy: (p) => 100 - p.fatigue, calm: (p) => 100 - p.stress };
  const ctrl = (p, f) => { // your usual at this time of day, from untagged readings
    const near = clean.filter((c) => hourGap(hourOf(c.at), hourOf(p.at)) <= 2);
    const pool = near.length >= 3 ? near : clean.length >= 3 ? clean : null;
    return pool ? avg(pool.map(f)) : f({ focus: 50, fatigue: 50, stress: 50 });
  };
  const wins = W.map(([a, b, label]) => {
    const per = {}; // metric -> list of per-occasion mean deltas
    for (const t of tags) {
      const inW = pts.filter((p) => p.at >= t + a * H && p.at < t + b * H);
      if (!inW.length) continue;
      for (const [m, f] of Object.entries(metrics)) (per[m] ||= []).push(avg(inW.map((p) => f(p) - ctrl(p, f))));
    }
    const out = { label, a, b, n: (per.brain || []).length };
    for (const m of Object.keys(metrics)) {
      const xs = per[m] || [];
      out[m] = xs.length ? Math.round(avg(xs)) : null;
      if (m === "brain") { // how many "standard errors" the effect is from zero; noise floor of 4 points
        const sd = xs.length > 1 ? Math.sqrt(xs.reduce((s, x) => s + (x - avg(xs)) ** 2, 0) / (xs.length - 1)) : 0;
        out.t = xs.length > 1 ? avg(xs) / (Math.max(sd, 4) / Math.sqrt(xs.length)) : 0;
      }
    }
    return out;
  });
  return { key, times: tags.length, wins, tags };
}
const LAB_MIN = 5; // smaller changes than this are within normal day-to-day wobble
function labConfidence(w) {
  if (!w || !w.n) return ["early", "No readings yet"];
  if (Math.abs(w.brain) < LAB_MIN) return w.n >= 3 ? ["likely", "Little effect"] : ["early", `Early sign · ${3 - w.n} more time${3 - w.n === 1 ? "" : "s"}`];
  if (w.n >= 3 && Math.abs(w.t) >= 2.5) return ["clear", "Clear effect"];
  if (w.n >= 2 && Math.abs(w.t) >= 1.5) return ["likely", "Likely"];
  const need = Math.max(1, 3 - w.n);
  return ["early", `Early sign · ${need} more time${need === 1 ? "" : "s"}`];
}
const sign = (d) => (d > 0 ? "+" : "") + d;
function labVerdict(eff) {
  const L = labLabel(eff.key), after = eff.wins.filter((w) => w.a >= 0 && w.n);
  const before = eff.wins.find((w) => w.a < 0 && w.n);
  if (!after.length) return { text: `Logged ${eff.times} time${eff.times === 1 ? "" : "s"}. Take a reading in the hours after it to draw your curve.`, peak: null };
  const peak = after.reduce((m, w) => (Math.abs(w.brain) > Math.abs(m.brain) ? w : m), after[0]);
  const PHRASE = { "0–1 h": "within the first hour", "1–3 h": "1 to 3 hours after", "3–6 h": "3 to 6 hours after", "6–12 h": "6 to 12 hours after", "Next day": "the next day" };
  const when = (w) => (L.sleep ? `in the ${w.label.toLowerCase()}` : PHRASE[w.label] || w.label);
  const parts = [], dims = [["focus", "focus"], ["energy", "energy"], ["calm", "calm"]];
  const main = dims.filter(([m]) => peak[m] != null).sort((x, y) => Math.abs(peak[y[0]]) - Math.abs(peak[x[0]]))[0];
  if (peak.brain >= LAB_MIN) {
    parts.push(`${L.ic} ${L.name} <b class="up">lifts you ${sign(peak.brain)}</b> ${when(peak)}${main && Math.abs(peak[main[0]]) >= 5 ? `, mostly your ${main[1]} (${sign(peak[main[0]])})` : ""}.`);
    const crash = after.find((w) => w.a > peak.a && w.brain <= -LAB_MIN);
    if (crash) parts.push(`Then you <b class="down">crash ${sign(crash.brain)}</b> ${when(crash)}.`);
    else { const last = after.filter((w) => w.a > peak.a && w.brain >= 3).pop(); if (last && !L.sleep) parts.push(`It lasts about ${last.b} hours.`); }
  } else if (peak.brain <= -LAB_MIN) {
    parts.push(`${L.ic} ${L.name} <b class="down">drags you down ${sign(peak.brain)}</b> ${when(peak)}${main && Math.abs(peak[main[0]]) >= 5 ? `, mostly your ${main[1]} (${sign(peak[main[0]])})` : ""}.`);
    const nd = after.find((w) => w.label === "Next day" && w.brain <= -LAB_MIN && w !== peak);
    if (nd) parts.push(`<b class="down">Still ${sign(nd.brain)} the next day.</b>`);
  } else parts.push(`${L.ic} ${L.name} <b>doesn't change your brain much</b> so far (${sign(peak.brain)} at most).`);
  const why = [];
  if (before && before.brain <= -4 && before.n >= 2) why.push(`You usually reach for it when you're already low (${sign(before.brain)} before).`);
  // timing: morning vs afternoon occasions, when there are enough of each
  if (!L.sleep && eff.tags.length >= 4) {
    const am = eff.tags.filter((t) => hourOf(t) < 13), pm = eff.tags.filter((t) => hourOf(t) >= 13);
    const fx = (ts) => { const ds = ts.map((t) => { const r = trendPts.filter((p) => p.at >= t + peak.a * H && p.at < t + peak.b * H); return r.length ? avg(r.map(brainOf)) - 50 : null; }).filter((x) => x != null); return ds.length >= 2 ? Math.round(avg(ds)) : null; };
    const A = fx(am), P = fx(pm);
    if (A != null && P != null && Math.abs(A - P) >= 5) why.push(`It works ${A > P ? "better before 1 pm" : "better after 1 pm"} (${sign(A > P ? A : P)} vs ${sign(A > P ? P : A)}).`);
  }
  return { text: parts.join(" "), why: why.join(" "), peak };
}
function labChart(eff) {
  const ws = eff.wins, Wd = 340, Ht = 150, padX = 26, top = 22, bot = 118, mid = (top + bot) / 2, R = 25;
  const xOf = (i) => padX + (i * (Wd - 2 * padX)) / Math.max(1, ws.length - 1), yOf = (d) => mid - (Math.max(-R, Math.min(R, d)) / R) * (bot - top) / 2;
  const pts = ws.map((w, i) => (w.n ? [xOf(i), yOf(w.brain), w] : null));
  const seg = pts.filter(Boolean), path = seg.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
  const area = seg.length > 1 ? `<path class="area-up" d="${path}L${seg[seg.length - 1][0]},${mid}L${seg[0][0]},${mid}Z" clip-path="url(#cu-${eff.key.replace(/\W/g, "")})"/><path class="area-down" d="${path}L${seg[seg.length - 1][0]},${mid}L${seg[0][0]},${mid}Z" clip-path="url(#cd-${eff.key.replace(/\W/g, "")})"/>` : "";
  const id = eff.key.replace(/\W/g, "");
  return `<div class="lab-chart"><svg viewBox="0 0 ${Wd} ${Ht}" role="img" aria-label="${esc(labLabel(eff.key).name)}: change in your brain score after, by time">
    <defs><clipPath id="cu-${id}"><rect x="0" y="0" width="${Wd}" height="${mid}"/></clipPath><clipPath id="cd-${id}"><rect x="0" y="${mid}" width="${Wd}" height="${Ht}"/></clipPath></defs>
    <line class="zero" x1="${padX - 10}" x2="${Wd - padX + 10}" y1="${mid}" y2="${mid}"/>
    ${area}${seg.length > 1 ? `<path class="ln" d="${path}"/>` : ""}
    ${pts.map((p) => p ? `<circle class="dot ${p[2].n < 2 ? "weak" : p[2].brain >= LAB_MIN ? "up" : p[2].brain <= -LAB_MIN ? "down" : "flat"}" cx="${p[0]}" cy="${p[1]}" r="5"/><text class="v" x="${p[0]}" y="${p[1] + (p[2].brain >= 0 ? -10 : 18)}">${sign(p[2].brain)}</text>` : "").join("")}
    ${ws.map((w, i) => `<text class="x" x="${xOf(i)}" y="${Ht - 12}">${w.label}</text>`).join("")}
  </svg></div>`;
}
function labCard(eff, example = false) {
  const L = labLabel(eff.key), v = labVerdict(eff), [cls, conf] = labConfidence(v.peak);
  const split = v.peak ? `<div class="lab-split">${[["Focus", "focus"], ["Energy", "energy"], ["Calm", "calm"]].map(([k, m]) => `<div><span class="k">${k}</span><b class="${v.peak[m] >= 4 ? "up" : v.peak[m] <= -4 ? "down" : ""}">${sign(v.peak[m] ?? 0)}</b></div>`).join("")}</div>` : "";
  return `<div class="lab-card${example ? " example" : ""}" data-key="${esc(eff.key)}">
    <div class="head"><span class="ic">${L.ic}</span><strong>${esc(L.name)}</strong><span class="muted">${example ? "Example of what you'll see" : `logged ${eff.times}×`}</span><span class="pill ${cls}">${example ? "Example" : conf}</span></div>
    <p class="verdict">${v.text}</p>${v.why ? `<p class="why">${v.why}</p>` : ""}
    ${v.peak ? `<span class="lab-legend"><i></i> your usual · line = change in your brain score after</span>` + labChart(eff) + split : ""}
    ${L.meds ? `<p class="warn">Never change a medicine or dose because of this. Bring the curve to your doctor: it's your data to share.</p>` : ""}
    ${L.local && !example ? `<p class="why">Kept only on this device, encrypted. Never shared unless you choose.</p>` : ""}
  </div>`;
}
function renderLab() {
  const box = $("lab-tags"); if (!box) return;
  const tags = checkins._tags || [], counts = {};
  for (const t of tags) counts[t.kind] = (counts[t.kind] || 0) + 1;
  box.innerHTML = Object.entries(LAB).map(([k, L]) => `<button type="button" class="lab-tag${labPick === k ? " on" : ""}" data-kind="${k}"><span class="ic">${L.ic}</span>${L.name}${counts[k] ? `<span class="n">${counts[k]}</span>` : ""}</button>`).join("");
  $("lab-recent").innerHTML = tags.slice(-4).reverse().map((t) => { const L = labLabel(labKeyOf(t)); return `<li>${L.ic} ${esc(L.name)} · ${new Date(t.at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }).replace(":00", "")}<button type="button" data-undo="${t.at}" aria-label="Remove">×</button></li>`; }).join("");
  $("lab-names").innerHTML = [...new Set(tags.filter((t) => t.name).map((t) => t.name))].map((n) => `<option value="${esc(n)}">`).join("");
  const keys = [...new Set(tags.map(labKeyOf))].sort((a, b) => tags.filter((t) => labKeyOf(t) === b).length - tags.filter((t) => labKeyOf(t) === a).length);
  if (!keys.length) {
    const ex = { key: "coffee", times: 6, tags: [], wins: [[-3, 0, "Before", -7, 2], [0, 1, "0–1 h", 9, 5], [1, 3, "1–3 h", 12, 5], [3, 6, "3–6 h", -6, 4], [6, 12, "6–12 h", -1, 3]].map(([a, b, label, d, n]) => ({ a, b, label, n, brain: d, focus: Math.round(d * 1.3), energy: d, calm: Math.round(-Math.abs(d) / 3), t: 3 })) };
    $("lab-results").innerHTML = labCard(ex, true);
  } else if (!trendPts.length) {
    const need = BASELINE_MIN + 1 - S.sessions.length;
    $("lab-results").innerHTML = `<div class="lab-card"><p class="verdict">Tagged. Your curves appear once the vault knows your normal${need > 0 ? `: ${need} more reading${need === 1 ? "" : "s"} to go` : ""}.</p></div>`;
  } else $("lab-results").innerHTML = keys.map((k) => labCard(labEffect(k, trendPts))).join("");
  renderLabTest(); renderLabNext();
}
function renderLabNext() {
  const at = checkins._labNext, box = $("lab-next"); if (!box) return;
  clearInterval(labTimer);
  if (!at || Date.now() - at > 2 * H * 1000) { box.hidden = true; return; }
  const tick = () => {
    const left = at - Date.now();
    if (left > 0) { $("lab-next-text").textContent = `Next reading in ${Math.ceil(left / 60000)} min, to catch the effect.`; show("lab-read", false); }
    else { $("lab-next-text").textContent = "Now's the time: take a reading to see the effect."; show("lab-read", true); }
  };
  tick(); box.hidden = false; labTimer = setInterval(tick, 30000);
}
async function labSave(kind, agoMin) {
  const L = LAB[kind], name = L.named ? $("lab-name").value.trim().slice(0, 40) : "";
  if (L.named && !name) { $("lab-name").focus(); return status("Give it a name first.", true); }
  const at = Date.now() - agoMin * 60000;
  (checkins._tags ||= []).push({ kind, at, ...(name ? { name } : {}) });
  if (checkins._tags.length > 2000) checkins._tags.splice(0, checkins._tags.length - 2000);
  checkins._labNext = L.sleep ? null : at + 60 * 60000;
  await saveCheckins();
  labPick = null; show("lab-when", false); $("lab-name").value = "";
  renderLab();
  status(L.sleep ? `Logged ${labLabel(labKeyOf({ kind, name })).what}. Take readings this morning, afternoon and evening.` : `Logged. Take a reading now if you can (your "before"), and another in about an hour.`);
}
$("lab-tags")?.addEventListener("click", (e) => {
  const b = e.target.closest("[data-kind]"); if (!b) return;
  const kind = b.dataset.kind, L = LAB[kind];
  if (labPick === kind) { labPick = null; show("lab-when", false); renderLab(); return; }
  labPick = kind;
  $("lab-when-title").textContent = L.sleep ? `${L.ic} ${L.name}: log it for this morning` : `${L.ic} ${L.name}: when?`;
  $("lab-name").hidden = !L.named;
  $("lab-chips").innerHTML = (L.sleep ? [["Last night", 0]] : [["Just now", 0], ["30 min ago", 30], ["1 h ago", 60], ["2 h ago", 120]])
    .map(([t, m]) => `<button type="button" class="ghost small" data-ago="${m}">${t}</button>`).join("");
  show("lab-when", true); renderLab();
  if (L.named) $("lab-name").focus();
});
$("lab-chips")?.addEventListener("click", (e) => { const b = e.target.closest("[data-ago]"); if (b && labPick) labSave(labPick, Number(b.dataset.ago)).catch((err) => status(errText(err), true)); });
$("lab-recent")?.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-undo]"); if (!b) return;
  checkins._tags = (checkins._tags || []).filter((t) => String(t.at) !== b.dataset.undo);
  await saveCheckins(); renderLab(); status("Removed.");
});
$("lab-read")?.addEventListener("click", () => { checkins._labNext = null; saveCheckins(); show("lab-next", false); $("rec").scrollIntoView({ block: "center" }); $("rec").click(); });
// ----- test it properly: a randomised on/off trial on yourself -----
// Days come in pairs, each pair randomly ON-OFF or OFF-ON, so a busy week or
// a weekend can't fake the result. Day scores are compared, ON vs OFF.
const labDay = (d) => d.toDateString();
function labTestDays(x) { const s = new Date(x.start); return x.plan.map((on, i) => { const d = new Date(s); d.setDate(s.getDate() + i); return { on, d, key: labDay(d) }; }); }
function labTestResult(x) {
  const byDay = {}; for (const p of trendPts) (byDay[labDay(new Date(p.at * 1000))] ||= []).push(p);
  const days = labTestDays(x).filter((d) => byDay[d.key]);
  const on = days.filter((d) => d.on).map((d) => avg(byDay[d.key].map(brainOf))), off = days.filter((d) => !d.on).map((d) => avg(byDay[d.key].map(brainOf)));
  const onF = days.filter((d) => d.on).map((d) => avg(byDay[d.key].map((p) => p.focus))), offF = days.filter((d) => !d.on).map((d) => avg(byDay[d.key].map((p) => p.focus)));
  if (!on.length || !off.length) return { on: on.length, off: off.length };
  const v = (xs) => (xs.length > 1 ? xs.reduce((s, y) => s + (y - avg(xs)) ** 2, 0) / (xs.length - 1) : 25);
  const diff = avg(on) - avg(off), se = Math.sqrt(Math.max(v(on), 9) / on.length + Math.max(v(off), 9) / off.length);
  return { on: on.length, off: off.length, diff: Math.round(diff), focus: Math.round(avg(onF) - avg(offF)), t: diff / se };
}
function renderLabTest() {
  const body = $("lab-test-body"); if (!body) return;
  const x = checkins._test;
  const kinds = Object.entries(LAB).filter(([, L]) => !L.sleep && !L.named);
  if (!x) {
    body.innerHTML = `<p>Want proof, not a hunch? Pick one thing. For 8 days the vault tells you each morning: <b>ON</b> (have it as usual) or <b>OFF</b> (skip it), in a random order so nothing else can fake the result. Take one reading a day. At the end you get a straight answer. Scientists call this an <b>n-of-1 trial</b>, a study on just you.</p>
      <div class="row"><select id="lab-test-kind">${kinds.map(([k, L]) => `<option value="${k}">${L.ic} ${L.name}</option>`).join("")}</select>
      <select id="lab-test-len"><option value="8">8 days</option><option value="14">14 days</option></select>
      <button type="button" class="primary small" id="lab-test-start">Start the test</button></div>`;
    return;
  }
  const L = LAB[x.kind], days = labTestDays(x), today = labDay(new Date()), idx = days.findIndex((d) => d.key === today);
  const read = new Set(trendPts.map((p) => labDay(new Date(p.at * 1000))));
  const over = Date.now() > days[days.length - 1].d.getTime() + 86400000 - 1 || idx === -1 && Date.now() > new Date(x.start).getTime();
  const r = labTestResult(x), [cls, conf] = r.t == null ? ["early", ""] : Math.abs(r.t) >= 2 && r.on >= 3 && r.off >= 3 ? ["clear", "Clear result"] : Math.abs(r.t) >= 1.2 ? ["likely", "Likely"] : ["early", "Not clear"];
  const res = r.diff == null ? `<p>Results show once you have at least one ON and one OFF day with a reading.</p>`
    : `<div class="lab-card"><div class="head"><span class="ic">${L.ic}</span><strong>${over ? "Result" : "So far"}</strong><span class="muted">${r.on} ON · ${r.off} OFF days</span><span class="pill ${cls}">${conf}</span></div>
      <p class="verdict">On ${L.name.toLowerCase()} days your brain score was <b class="${r.diff >= 3 ? "up" : r.diff <= -3 ? "down" : ""}">${sign(r.diff)}</b> ${r.diff >= 0 ? "higher" : "lower"} than on days without (focus ${sign(r.focus)}).${Math.abs(r.diff) < 3 ? ` <b>It barely matters for you.</b>` : ""}</p></div>`;
  body.innerHTML = `${idx >= 0 ? `<div class="lab-today"><b>Day ${idx + 1} of ${days.length} · ${days[idx].on ? `ON day: have ${L.what} as usual.` : `OFF day: skip ${L.what} today.`}</b><br><span class="muted">${read.has(today) ? "Today's reading is in. ✓" : "Take one reading today, around the same time as other days."}</span></div>` : over ? `<p><b>Test finished.</b></p>` : ""}
    <div class="lab-days">${days.map((d, i) => `<span class="${d.on ? "on" : ""} ${d.key === today ? "today" : ""} ${read.has(d.key) ? "done" : ""}">D${i + 1}<br>${d.on ? "ON" : "OFF"}</span>`).join("")}</div>
    ${res}<div class="row"><button type="button" class="ghost small" id="lab-test-stop">${over ? "Start a new test" : "Stop the test"}</button></div>`;
}
$("lab-test-body")?.addEventListener("click", async (e) => {
  if (e.target.id === "lab-test-start") {
    const n = Number($("lab-test-len").value) || 8, plan = [];
    for (let i = 0; i < n / 2; i++) plan.push(...(crypto.getRandomValues(new Uint8Array(1))[0] & 1 ? [true, false] : [false, true]));
    const s = new Date(); s.setHours(0, 0, 0, 0);
    checkins._test = { kind: $("lab-test-kind").value, start: s.getTime(), plan };
    await saveCheckins(); renderLabTest(); status("Test started. Check here each day for ON or OFF.");
  } else if (e.target.id === "lab-test-stop") { delete checkins._test; await saveCheckins(); renderLabTest(); }
});

// ---------- right now: heart (camera), brain waves (headband), mood, coach ----------
// Heart: photoplethysmography. A fingertip over the camera and flash turns red;
// each heartbeat pushes blood in and the red dims slightly. Beats -> heart rate
// and RMSSD (the HRV number wearables use). Camera PPG on phones is validated
// against ECG for heart rate and short-term HRV at rest (e.g. Plews 2017,
// Coppetti 2017). Brain waves: Muse headbands stream raw EEG over Bluetooth;
// we compute band power and the classic engagement index beta/(alpha+theta)
// (Pope 1995, NASA). Everything stays on this device, encrypted.
const FRESH = 3 * 3600 * 1000;
const lastOf = (list, ms = FRESH) => { const x = (checkins[list] || []).at(-1); return x && Date.now() - x.at < ms ? x : null; };
// ----- heart -----
function ppgAnalyze(samples) {
  // samples: [{t (ms), v (red brightness), ok (finger on)}]
  const okFrac = samples.length ? samples.filter((s) => s.ok).length / samples.length : 0;
  const S2 = samples.filter((s) => s.ok);
  if (S2.length < 60) return { quality: "none", okFrac };
  const t = S2.map((s) => s.t), y = S2.map((s) => -s.v); // blood in = darker red, so flip
  const smooth = (arr, ms) => arr.map((_, i) => { let s = 0, n = 0; for (let j = i; j >= 0 && t[i] - t[j] <= ms; j--) { s += arr[j]; n++; } for (let j = i + 1; j < arr.length && t[j] - t[i] <= ms; j++) { s += arr[j]; n++; } return s / n; });
  const trend = smooth(y, 750), d = y.map((v, i) => v - trend[i]), z = smooth(d, 70);
  const peaks = [];
  for (let i = 1; i < z.length - 1; i++) {
    if (!(z[i] > 0 && z[i] >= z[i - 1] && z[i] > z[i + 1])) continue;
    let top = true; for (let j = i - 1; j >= 0 && t[i] - t[j] < 280; j--) if (z[j] > z[i]) top = false;
    for (let j = i + 1; j < z.length && t[j] - t[i] < 280; j++) if (z[j] > z[i]) top = false;
    if (!top) continue;
    // parabolic fit through 3 points for sub-frame beat timing (30 fps is coarse for HRV)
    const a = z[i - 1], b = z[i], c = z[i + 1], den = a - 2 * b + c, off = den ? 0.5 * (a - c) / den : 0;
    const dt = off >= 0 ? t[i + 1] - t[i] : t[i] - t[i - 1];
    peaks.push(t[i] + Math.max(-0.5, Math.min(0.5, off)) * dt);
  }
  const rr = peaks.slice(1).map((p, i) => p - peaks[i]).filter((x) => x > 330 && x < 1500);
  if (rr.length < 8) return { quality: "none", okFrac, beats: peaks.length };
  const med = [...rr].sort((a, b) => a - b)[rr.length >> 1];
  const good = rr.map((x) => Math.abs(x - med) <= 0.22 * med);
  const clean = rr.filter((_, i) => good[i]);
  const diffs = []; for (let i = 1; i < rr.length; i++) if (good[i] && good[i - 1]) diffs.push(rr[i] - rr[i - 1]);
  const bpm = Math.round(60000 / avg(clean)), rmssd = diffs.length >= 5 ? Math.round(Math.sqrt(avg(diffs.map((x) => x * x)))) : null;
  const frac = clean.length / rr.length;
  const quality = okFrac >= 0.9 && frac >= 0.85 && clean.length >= 30 ? "good" : okFrac >= 0.75 && frac >= 0.7 && clean.length >= 15 ? "ok" : "poor";
  return { bpm, rmssd, quality, beats: clean.length, okFrac, frac };
}
let hr = null;
async function hrStart() {
  if (!navigator.mediaDevices?.getUserMedia) return status("This browser can't use the camera.", true);
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 30 } }, audio: false }); }
  catch { return status("Camera blocked. Allow the camera for this site and try again.", true); }
  const track = stream.getVideoTracks()[0];
  try { await track.applyConstraints({ advanced: [{ torch: true }] }); } catch { /* no flash control (e.g. iPhone): room light through the finger still works */ }
  const v = $("hr-video"); v.srcObject = stream; await v.play().catch(() => {});
  const cv = document.createElement("canvas"); cv.width = 32; cv.height = 24; const cx = cv.getContext("2d", { willReadFrequently: true });
  hr = { stream, samples: [], t0: null, done: false, DUR: 60000 };
  show("hr-pad", true); $("hr-bpm").textContent = "--"; $("hr-pad").scrollIntoView({ block: "nearest" });
  const frame = (now) => {
    if (!hr || hr.done) return;
    cx.drawImage(v, 0, 0, 32, 24);
    const px = cx.getImageData(0, 0, 32, 24).data; let r = 0, g = 0, b = 0;
    for (let i = 0; i < px.length; i += 4) { r += px[i]; g += px[i + 1]; b += px[i + 2]; }
    const n = px.length / 4; r /= n; g /= n; b /= n;
    const ok = r > 60 && r > 1.6 * g && r > 1.6 * b;
    if (ok && hr.t0 == null) hr.t0 = now;
    if (hr.t0 != null) hr.samples.push({ t: now, v: r, ok });
    hrDraw(ok);
    const el = hr.t0 == null ? 0 : now - hr.t0;
    $("hr-prog").style.width = `${Math.min(100, (el / hr.DUR) * 100)}%`;
    if (el >= hr.DUR) return hrFinish();
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback((n2) => frame(n2)); else requestAnimationFrame(frame);
  };
  if (v.requestVideoFrameCallback) v.requestVideoFrameCallback((n2) => frame(n2)); else requestAnimationFrame(frame);
}
function hrDraw(ok) {
  const c = $("hr-wave"), x = c.getContext("2d"), s = hr.samples.slice(-150);
  x.clearRect(0, 0, c.width, c.height);
  if (!ok) { $("hr-msg").textContent = "Cover the camera (and flash) completely with a fingertip. Press lightly and keep still."; return; }
  $("hr-msg").textContent = "Got your pulse. Keep still…";
  if (s.length < 10) return;
  const ys = s.map((p) => -p.v), lo = Math.min(...ys), hi = Math.max(...ys), span = hi - lo || 1;
  x.strokeStyle = "#ecebe6"; x.lineWidth = 2; x.beginPath();
  ys.forEach((y, i) => { const px = (i / (ys.length - 1)) * c.width, py = c.height - 8 - ((y - lo) / span) * (c.height - 16); i ? x.lineTo(px, py) : x.moveTo(px, py); });
  x.stroke();
  if (hr.samples.length % 30 === 0 && hr.samples.length > 150) { const a = ppgAnalyze(hr.samples.slice(-450)); if (a.bpm) $("hr-bpm").textContent = a.bpm; }
}
function hrStop() { if (!hr) return; hr.done = true; hr.stream.getTracks().forEach((t) => t.stop()); $("hr-video").srcObject = null; hr = null; show("hr-pad", false); }
async function hrFinish() {
  const a = ppgAnalyze(hr.samples); hrStop();
  if (a.quality === "none" || a.quality === "poor") return status("Couldn't get a clean pulse. Cover the camera and flash fully, rest your hand on a table, and try again.", true);
  (checkins._hr ||= []).push({ at: Date.now(), bpm: a.bpm, rmssd: a.rmssd, q: a.quality });
  if (checkins._hr.length > 1000) checkins._hr.splice(0, checkins._hr.length - 1000);
  await saveCheckins(); renderNow();
  status(`Heart: ${a.bpm} bpm${a.rmssd ? `, HRV ${a.rmssd} ms` : ""}. Saved, encrypted.`);
  hrCheckShow();
}
// Accuracy you can see: compare the camera with your own pulse count.
function hrCheckSummary() {
  const c = (checkins._hrCheck || []).slice(-20);
  if (!c.length) return "";
  const ok = c.filter((x) => Math.abs(x.cam - x.count) <= 5).length, off = Math.round(avg(c.map((x) => Math.abs(x.cam - x.count))));
  return `Matched your own count ${ok} of ${c.length} time${c.length === 1 ? "" : "s"} (off by ${off} bpm on average).`;
}
function hrCheckShow() {
  if (!$("hr-check")) return;
  $("hr-count").value = ""; $("hr-check-msg").textContent = hrCheckSummary(); show("hr-check", true);
}
$("hr-check-go")?.addEventListener("click", async () => {
  const h = (checkins._hr || []).at(-1), n = Number($("hr-count").value);
  if (!h) return;
  if (!(n >= 15 && n <= 110)) { $("hr-check-msg").textContent = "Type how many beats you counted in 30 seconds (usually 25 to 50)."; return; }
  const count = n * 2, diff = h.bpm - count;
  (checkins._hrCheck ||= []).push({ at: Date.now(), cam: h.bpm, count });
  if (checkins._hrCheck.length > 200) checkins._hrCheck.splice(0, checkins._hrCheck.length - 200);
  await saveCheckins();
  const good = Math.abs(diff) <= 5;
  $("hr-check-msg").innerHTML = `${good ? "✅" : "⚠️"} Camera <b>${h.bpm}</b> vs your count <b>${count}</b> bpm: ${good ? "a match." : `off by ${Math.abs(diff)}. Try again with the flash fully covered and your hand resting still.`} <span class="muted">${esc(hrCheckSummary())}</span>`;
});
// ----- Study mode: catches lucky guesses -----
// Multiple-choice quizzes. A right answer given with hesitation counts as a
// lucky guess and comes back sooner. Hesitation, compared with your own normal:
//  - a long pause before answering (mouse-tracking and response-time research:
//    Freeman & Ambady 2010; Yamauchi et al. 2019);
//  - the pointer drifting into another answer, or a curved path to the one
//    chosen (path curvature peaks at moderate uncertainty, AMCIS 2015).
// It only nudges the schedule; it never grades you.
const ST_BOX_DAYS = [0, 1, 3, 7, 16, 35]; // Leitner boxes
const ST_SESSION = 20, ST_NORM_MIN = 8;
const ST_SAMPLE = { name: "World capitals (sample)", cards: [["Capital of Australia", "Canberra"], ["Capital of Canada", "Ottawa"], ["Capital of Brazil", "Brasília"], ["Capital of Turkey", "Ankara"], ["Capital of Switzerland", "Bern"], ["Capital of Nigeria", "Abuja"], ["Capital of New Zealand", "Wellington"], ["Capital of Morocco", "Rabat"], ["Capital of Vietnam", "Hanoi"], ["Capital of Pakistan", "Islamabad"], ["Capital of Kazakhstan", "Astana"], ["Capital of Myanmar", "Naypyidaw"]] };
const stId = () => Math.random().toString(36).slice(2, 10);
const stData = () => (checkins._study ||= { decks: [], log: [] });
let ST = null, stEditing = null;

function stParse(text) {
  const cards = [];
  for (const line of String(text).split("\n")) {
    const i = line.search(/\s*(=|\t|\s-\s|\|)\s*/);
    if (i < 0) continue;
    const m = line.slice(i).match(/^\s*(=|\t|\s-\s|\|)\s*/);
    const q = line.slice(0, i).trim().slice(0, 200), a = line.slice(i + m[0].length).trim().slice(0, 120);
    if (q && a) cards.push([q, a]);
  }
  return cards;
}
function stNorms() {
  // Your own normal, from your last 60 right answers.
  const ok = stData().log.filter((l) => l.ok).slice(-60);
  const lr = ok.map((l) => Math.log(Math.max(200, l.rt - (l.read || 0))));
  const cv = ok.filter((l) => l.curve != null).map((l) => l.curve);
  if (lr.length < ST_NORM_MIN) return null;
  const m = median(lr), mad = median(lr.map((x) => Math.abs(x - m))) * 1.4826;
  return { m, sd: Math.max(mad, 0.15), curve: cv.length >= ST_NORM_MIN ? median(cv) : null, n: lr.length };
}
// Was a right answer hesitant? Returns the reasons (empty = sure).
function stHesitation(a, norms) {
  const why = [], rt = Math.max(200, a.rt - (a.read || 0));
  if (norms) { if (Math.log(rt) > norms.m + 2 * norms.sd) why.push("long pause"); }
  else if (rt > 9000) why.push("long pause");
  if (a.visited >= 2) why.push("went to other answers");
  else if (a.visited === 1 && a.curve != null && a.curve > 0.35) why.push("went to another answer");
  if (a.curve != null && a.visited === 0 && a.curve > Math.max(0.6, ((norms && norms.curve) || 0.2) + 0.45)) why.push("wobbly mouse path");
  return why;
}
// Does the lucky-guess call hold up? Right answers flagged unsure vs sure:
// how often was that card right the next time.
function stAccuracy() {
  const log = stData().log, next = { sure: [0, 0], lucky: [0, 0] };
  const byCard = new Map();
  for (const l of log) { if (!byCard.has(l.c)) byCard.set(l.c, []); byCard.get(l.c).push(l); }
  for (const ls of byCard.values()) for (let i = 0; i + 1 < ls.length; i++) {
    if (!ls[i].ok) continue;
    const g = next[ls[i].sure ? "sure" : "lucky"]; g[0]++; if (ls[i + 1].ok) g[1]++;
  }
  return next;
}
function stAccText() {
  const a = stAccuracy();
  if (a.lucky[0] < 5 || a.sure[0] < 5) return "Check it yourself: after you've studied a few times, this shows whether its lucky-guess calls were right (did you miss those cards more next time?).";
  const pl = Math.round(100 * a.lucky[1] / a.lucky[0]), ps = Math.round(100 * a.sure[1] / a.sure[0]);
  return `Is it right? Cards it called lucky guesses: you got ${pl}% right next time (${a.lucky[0]} cards). Cards you were sure of: ${ps}% (${a.sure[0]}). ${pl < ps - 5 ? "So yes, its calls match you." : "No clear difference yet, so trust it less for now."}`;
}
function renderStudy() {
  if (!$("study-panel") || ST) return;
  const d = stData(), now = Date.now();
  $("st-decks").innerHTML = d.decks.length ? d.decks.map((k) => {
    const due = k.cards.filter((c) => (c.due || 0) <= now).length, shaky = k.cards.filter((c) => c.lucky).length;
    return `<div class="st-deck"><div><b>${esc(k.name)}</b><p class="hint">${k.cards.length} cards · ${due ? `<b>${due} due now</b>` : "nothing due"}${shaky ? ` · ${shaky} lucky guess${shaky === 1 ? "" : "es"} to fix` : ""}</p></div><div class="row"><button type="button" class="primary" data-st-go="${k.id}">Study</button><button type="button" class="ghost" data-st-share="${k.id}">Share</button><button type="button" class="ghost" data-st-edit="${k.id}">Edit</button></div></div>`;
  }).join("") : `<p class="hint">No decks yet. Make one for your next test, or try the sample.</p>`;
  $("st-sample").hidden = d.decks.some((k) => k.sample);
  $("st-acc").textContent = d.log.length ? stAccText() : "";
  for (const f of ["st-edit", "st-quiz", "st-done"]) show(f, false);
  show("st-home", true);
  stInRender();
}
function stEdit(deck) {
  stEditing = deck ? deck.id : null;
  $("st-name").value = deck ? deck.name : "";
  $("st-cards").value = deck ? deck.cards.map((c) => `${c.q} = ${c.a}`).join("\n") : "";
  $("st-edit-msg").textContent = ""; $("st-del").hidden = !deck;
  show("st-home", false); show("st-edit", true); $("st-name").focus();
}
$("st-new")?.addEventListener("click", () => stEdit(null));
$("st-edit-cancel")?.addEventListener("click", renderStudy);
$("st-sample")?.addEventListener("click", async () => {
  stData().decks.push({ id: stId(), name: ST_SAMPLE.name, sample: true, cards: ST_SAMPLE.cards.map(([q, a]) => ({ id: stId(), q, a, box: 0, due: 0 })) });
  await saveCheckins(); renderStudy();
});
$("st-edit")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const cards = stParse($("st-cards").value), name = $("st-name").value.trim() || "My deck", msg = $("st-edit-msg");
  if (cards.length < 4) { msg.textContent = `Found ${cards.length} card${cards.length === 1 ? "" : "s"}. Write at least 4, one per line, like: Capital of France = Paris`; return; }
  if (new Set(cards.map((c) => c[1].toLowerCase())).size < 4) { msg.textContent = "Needs at least 4 different answers, so each question can have 4 choices."; return; }
  if (cards.length > 500) { msg.textContent = "Up to 500 cards per deck."; return; }
  const d = stData(), old = d.decks.find((k) => k.id === stEditing);
  const keep = new Map((old ? old.cards : []).map((c) => [c.q, c]));
  const list = cards.map(([q, a]) => { const c = keep.get(q); return c ? { ...c, a } : { id: stId(), q, a, box: 0, due: 0 }; });
  if (old) { old.name = name; old.cards = list; delete old.sample; } else d.decks.push({ id: stId(), name, cards: list });
  await saveCheckins(); renderStudy(); status(`Saved "${name}", ${list.length} cards, encrypted.`);
});
$("st-del")?.addEventListener("click", async () => {
  const d = stData(), k = d.decks.find((x) => x.id === stEditing);
  if (!k) return;
  if ($("st-del").dataset.sure !== "1") { $("st-del").dataset.sure = "1"; $("st-del").textContent = "Tap again to delete"; return; }
  delete $("st-del").dataset.sure; $("st-del").textContent = "Delete deck";
  const ids = new Set(k.cards.map((c) => c.id));
  d.decks = d.decks.filter((x) => x !== k); d.log = d.log.filter((l) => !ids.has(l.c));
  await saveCheckins(); renderStudy();
});
$("st-decks")?.addEventListener("click", (e) => {
  const go = e.target.closest("[data-st-go]"), ed = e.target.closest("[data-st-edit]"), sh = e.target.closest("[data-st-share]"), d = stData();
  if (sh) stShare(d.decks.find((k) => k.id === sh.dataset.stShare));
  if (ed) stEdit(d.decks.find((k) => k.id === ed.dataset.stEdit));
  if (go) stStart(d.decks.find((k) => k.id === go.dataset.stGo));
});

function stStart(deck) {
  if (!deck) return;
  const now = Date.now();
  let due = deck.cards.filter((c) => (c.due || 0) <= now);
  if (!due.length) due = [...deck.cards].sort((a, b) => (a.due || 0) - (b.due || 0)); // nothing due: study the soonest
  due = due.sort(() => Math.random() - 0.5).sort((a, b) => (a.due || 0) - (b.due || 0)).slice(0, ST_SESSION);
  ST = { deck, queue: due.map((c) => c.id), res: [], cur: null, again: new Set() };
  for (const f of ["st-home", "st-edit", "st-done"]) show(f, false);
  show("st-quiz", true);
  stShow();
}
let stPtr = { x: null, y: null, mouse: false };
document.addEventListener("pointermove", (e) => {
  stPtr = { x: e.clientX, y: e.clientY, mouse: e.pointerType === "mouse" };
  if (ST && ST.cur && !ST.cur.done && e.pointerType === "mouse") ST.cur.path.push([e.clientX, e.clientY]);
}, { passive: true });
function stShow() {
  const id = ST.queue.shift();
  if (!id) return stFinish();
  const card = ST.deck.cards.find((c) => c.id === id);
  if (!card) return stShow();
  const pool = [...new Set(ST.deck.cards.filter((c) => c.a.toLowerCase() !== card.a.toLowerCase()).map((c) => c.a))].sort(() => Math.random() - 0.5).slice(0, 3);
  const opts = [card.a, ...pool].sort(() => Math.random() - 0.5);
  const done = ST.res.length, left = ST.queue.length + 1;
  $("st-prog").textContent = `${ST.deck.name} · card ${done + 1} of ${done + left}`;
  $("st-q").textContent = card.q;
  $("st-opts").innerHTML = opts.map((o, i) => `<button type="button" data-i="${i}"><span class="k">${i + 1}</span>${esc(o)}</button>`).join("");
  $("st-fb").textContent = ""; $("st-fb").className = "st-fb"; show("st-next", false);
  ST.cur = { card, opts, t0: performance.now(), start: stPtr.x != null && stPtr.mouse ? [stPtr.x, stPtr.y] : null, path: [], visited: new Set(), done: false,
    read: Math.min(4000, 30 * (card.q.length + opts.join("").length)) };
}
$("st-opts")?.addEventListener("pointerover", (e) => {
  const b = e.target.closest("[data-i]");
  if (b && ST && ST.cur && !ST.cur.done && e.pointerType === "mouse") ST.cur.visited.add(Number(b.dataset.i));
});
$("st-opts")?.addEventListener("click", (e) => { const b = e.target.closest("[data-i]"); if (b) stAnswer(Number(b.dataset.i), e); });
document.addEventListener("keydown", (e) => {
  if (!ST || !ST.cur || $("st-quiz").hidden) return;
  if (e.target.closest && e.target.closest("input, textarea")) return;
  if (!ST.cur.done && /^[1-4]$/.test(e.key) && Number(e.key) <= ST.cur.opts.length) { e.preventDefault(); stAnswer(Number(e.key) - 1, null); }
  else if (ST.cur.done && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); $("st-next").click(); }
});
function stCurve(start, end, path) {
  if (!start || !end) return null;
  const vx = end[0] - start[0], vy = end[1] - start[1], L = Math.hypot(vx, vy);
  if (L < 60 || path.length < 4) return null;
  let max = 0;
  for (const [x, y] of path) max = Math.max(max, Math.abs(vx * (y - start[1]) - vy * (x - start[0])) / L);
  return Math.round(1000 * max / L) / 1000;
}
async function stAnswer(i, e) {
  const c = ST.cur;
  if (!c || c.done) return;
  c.done = true;
  const rt = Math.round(performance.now() - c.t0), ok = c.opts[i] === c.card.a;
  const viaMouse = e && e.pointerType === "mouse" || (e && e.detail > 0 && stPtr.mouse);
  const end = viaMouse ? [e.clientX, e.clientY] : null;
  const curve = viaMouse ? stCurve(c.start, end, c.path) : null;
  c.visited.delete(i);
  const visited = viaMouse ? c.visited.size : 0;
  const a = { rt, read: c.read, curve, visited };
  const why = ok ? stHesitation(a, stNorms()) : [];
  const sure = ok && !why.length, card = c.card, day = 86400000;
  if (!ok) { card.box = 0; card.due = Date.now(); card.lucky = false; if (!ST.again.has(card.id)) { ST.again.add(card.id); ST.queue.splice(Math.min(3, ST.queue.length), 0, card.id); } }
  else if (!sure) { card.box = 1; card.due = Date.now() + day; card.lucky = true; }
  else { card.box = Math.min(ST_BOX_DAYS.length - 1, (card.box || 0) + 1); card.due = Date.now() + ST_BOX_DAYS[card.box] * day; card.lucky = false; }
  const d = stData();
  d.log.push({ at: Date.now(), c: card.id, ok, sure, rt, read: c.read, curve, visited, why });
  if (d.log.length > 3000) d.log.splice(0, d.log.length - 3000);
  ST.res.push({ card, ok, sure, why });
  [...$("st-opts").children].forEach((b, j) => { b.disabled = true; if (c.opts[j] === card.a) b.classList.add("right"); else if (j === i) b.classList.add("wrong"); });
  const fb = $("st-fb");
  if (!ok) { fb.className = "st-fb no"; fb.textContent = `Not quite. It's ${card.a}. This one comes back in a few cards.`; }
  else if (!sure) { fb.className = "st-fb lucky"; fb.textContent = `Right, but it looked like a guess (${why.join(", ")}). It comes back tomorrow instead of later.`; }
  else { fb.className = "st-fb ok"; fb.textContent = `Right, and you were sure. Next time: ${ST_BOX_DAYS[card.box]} day${ST_BOX_DAYS[card.box] === 1 ? "" : "s"}.`; }
  show("st-next", true); $("st-next").focus({ preventScroll: true });
  await saveCheckins();
}
$("st-next")?.addEventListener("click", () => { if (ST) stShow(); });
$("st-stop")?.addEventListener("click", () => { if (ST) stFinish(); });
function stFinish() {
  const r = ST ? ST.res : [];
  const first = new Map();
  for (const x of r) if (!first.has(x.card.id)) first.set(x.card.id, x);
  const f = [...first.values()], right = f.filter((x) => x.ok), lucky = right.filter((x) => !x.sure), wrong = f.filter((x) => !x.ok);
  ST = null;
  show("st-quiz", false); show("st-done", true);
  if (!f.length) { renderStudy(); return; }
  $("st-sum").innerHTML = `<div class="st-stats"><div><b>${f.length}</b>cards</div><div><b>${right.length - lucky.length}</b>right and sure</div><div class="lucky"><b>${lucky.length}</b>lucky guesses</div><div><b>${wrong.length}</b>missed</div></div>`
    + (lucky.length ? `<p>A normal flashcard app would think you know these ${lucky.length}. You hesitated, so they come back <b>tomorrow</b>:</p><ul>${lucky.map((x) => `<li><b>${esc(x.card.q)}</b> = ${esc(x.card.a)} <span class="muted">(${esc(x.why.join(", "))})</span></li>`).join("")}</ul>` : `<p>No lucky guesses this time.</p>`)
    + (wrong.length ? `<p class="hint">Missed: ${wrong.map((x) => esc(x.card.q)).join(", ")}. They're due again right away.</p>` : "")
    + `<p class="hint">${esc(stAccText())}</p>`;
}
$("st-back")?.addEventListener("click", renderStudy);
function stReset() { ST = null; stEditing = null; if ($("study-panel")) { $("st-decks").innerHTML = ""; $("st-sum").innerHTML = ""; $("st-acc").textContent = ""; $("st-opts").innerHTML = ""; for (const f of ["st-edit", "st-quiz", "st-done", "st-share", "st-in"]) show(f, false); show("st-home", true); } stInNote(); }

// ----- Share a deck by link -----
// The deck (questions and answers only, never your progress) is compressed
// into the part of the link after "#". Browsers never send that part to any
// server, so the deck goes straight from your link to your friend's browser.
const ST_IN_KEY = "brainvault.incoming.v1";
const b64url = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64url = (s) => { const b = atob(s.replace(/-/g, "+").replace(/_/g, "/")); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
async function stPack(deck) {
  const json = JSON.stringify({ v: 1, n: deck.name.replace(/ \(sample\)$/, ""), c: deck.cards.map((c) => [c.q, c.a]) });
  const z = new Uint8Array(await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
  return `${location.origin}${location.pathname}#deck=${b64url(z)}`;
}
async function stUnpack(data) {
  if (!data || data.length > 60000) throw new Error("too long");
  const out = new Blob([unb64url(data)]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const parts = []; let size = 0;
  for (;;) { const { done, value } = await out.read(); if (done) break; size += value.length; if (size > 300000) throw new Error("too big"); parts.push(value); }
  const o = JSON.parse(new TextDecoder().decode(await new Blob(parts).arrayBuffer()));
  const cards = (Array.isArray(o.c) ? o.c : []).filter((c) => Array.isArray(c) && typeof c[0] === "string" && typeof c[1] === "string")
    .map(([q, a]) => [q.trim().slice(0, 200), a.trim().slice(0, 120)]).filter(([q, a]) => q && a).slice(0, 500);
  if (cards.length < 4 || new Set(cards.map((c) => c[1].toLowerCase())).size < 4) throw new Error("not enough cards");
  return { name: String(o.n || "Shared deck").trim().slice(0, 60) || "Shared deck", cards };
}
let stIncoming = null;
try { stIncoming = JSON.parse(sessionStorage.getItem(ST_IN_KEY) || "null"); } catch { stIncoming = null; }
function stInNote() {
  const n = $("st-locked-note"); if (!n) return;
  n.hidden = !stIncoming;
  if (stIncoming) n.innerHTML = `📚 Someone shared a study deck with you: <b>${esc(stIncoming.name)}</b> (${stIncoming.cards.length} cards). Unlock or create your vault and it will be waiting in Study mode.`;
}
const stInClear = () => { stIncoming = null; try { sessionStorage.removeItem(ST_IN_KEY); } catch { /* blocked */ } stInNote(); };
async function stReadHash() {
  const m = location.hash.match(/^#deck=([A-Za-z0-9_-]+)$/);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search); // keep the address clean
  try {
    stIncoming = await stUnpack(m[1]);
    try { sessionStorage.setItem(ST_IN_KEY, JSON.stringify(stIncoming)); } catch { /* blocked */ }
  } catch { stIncoming = { bad: true }; }
  if (stIncoming.bad) { stIncoming = null; status("That deck link is broken or cut off. Ask for the link again.", true); try { $("unlock-msg").textContent = "That study deck link is broken or cut off. Ask for the link again."; } catch { /* no page */ } return; }
  if (/study deck link is broken/.test($("unlock-msg").textContent)) $("unlock-msg").textContent = "";
  stInNote();
  if (S.dataKey) { renderStudy(); }
}
window.addEventListener("hashchange", stReadHash);
stReadHash();
let stInShown = false;
function stInRender() {
  if (!$("st-in")) return;
  show("st-in", !!stIncoming);
  if (!stIncoming) return;
  $("st-in-text").innerHTML = `📚 Shared with you: <b>${esc(stIncoming.name)}</b>, ${stIncoming.cards.length} cards. Only the questions and answers came with the link. Your answers and lucky guesses stay private.`;
  if (!stInShown) { stInShown = true; setTimeout(() => $("st-in").scrollIntoView({ block: "center", behavior: "smooth" }), 300); }
}
$("st-in-no")?.addEventListener("click", () => { stInClear(); show("st-in", false); });
$("st-in-add")?.addEventListener("click", async () => {
  if (!stIncoming || !S.dataKey) return;
  const d = stData(), key = (cs) => cs.map(([q, a]) => q + "\u0000" + a).sort().join("\u0001");
  const same = d.decks.find((k) => key(k.cards.map((c) => [c.q, c.a])) === key(stIncoming.cards));
  if (same) { stInClear(); renderStudy(); status(`You already have this deck: "${same.name}".`); return; }
  let name = stIncoming.name;
  if (d.decks.some((k) => k.name === name)) name = `${name} (shared)`.slice(0, 60);
  d.decks.push({ id: stId(), name, cards: stIncoming.cards.map(([q, a]) => ({ id: stId(), q, a, box: 0, due: 0 })) });
  stInClear(); await saveCheckins(); renderStudy(); status(`Added "${name}". Tap Study to start.`);
});
let stShareDeck = null;
async function stShare(deck) {
  stShareDeck = deck;
  const url = await stPack(deck);
  $("st-share-url").value = url;
  $("st-share-text").innerHTML = `Send this link to a friend. They get <b>${esc(deck.name)}</b> (${deck.cards.length} cards), not your answers or progress.`;
  $("st-share-msg").textContent = url.length > 8000 ? "This is a very long link. Some chat apps cut long links, so if it doesn't work, split the deck." : "";
  $("st-share-native").hidden = !navigator.share;
  show("st-share", true); $("st-share").scrollIntoView({ block: "nearest" });
}
$("st-share-copy")?.addEventListener("click", async () => {
  const u = $("st-share-url");
  try { await navigator.clipboard.writeText(u.value); $("st-share-msg").textContent = "Copied. Paste it in a text or chat."; }
  catch { u.select(); $("st-share-msg").textContent = "Selected. Press Ctrl+C (or ⌘C) to copy."; }
});
$("st-share-native")?.addEventListener("click", () => { navigator.share({ title: `Study deck: ${stShareDeck ? stShareDeck.name : ""}`, text: "Study this with me in Brain Data Vault. It catches lucky guesses.", url: $("st-share-url").value }).catch(() => {}); });
$("st-share-close")?.addEventListener("click", () => show("st-share", false));

// ----- simple view -----
const MODE_KEY = "brainvault.view.v1";
const isFull = () => { try { return localStorage.getItem(MODE_KEY) === "full"; } catch { return false; } };
function applyMode() {
  const full = isFull();
  $("app").classList.toggle("simple", !full);
  $("mode-title").textContent = full ? "All features" : "Simple view";
  $("mode-text").textContent = full ? "Everything is showing. Switch back to see only your score, a reading, what to do now, your check-up and study mode." : "Showing the 5 things that matter most. Brain Weather, Experiments, Think-First writing, your trend and more are one tap away.";
  $("mode-toggle").textContent = full ? "Back to simple view" : "Show all features";
}
$("mode-toggle")?.addEventListener("click", () => {
  const full = !isFull();
  try { localStorage.setItem(MODE_KEY, full ? "full" : "simple"); } catch {}
  applyMode();
  if (full) $("wx-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
});
applyMode();
// HRV and heart rate against your own history (falls back to broad adult ranges).
function heartState(h) {
  if (!h) return null;
  const past = (checkins._hr || []).filter((x) => x !== h && x.rmssd).slice(-30);
  const z = (k) => { const xs = past.map((x) => x[k]); if (xs.length < 3) return null; const m = avg(xs), sd = Math.sqrt(avg(xs.map((x) => (x - m) ** 2))) || 1; return (h[k] - m) / Math.max(sd, k === "bpm" ? 4 : 6); };
  const zr = h.rmssd ? z("rmssd") : null, zb = z("bpm");
  const stressed = zr != null ? zr <= -0.8 || (zb ?? 0) >= 1.2 : (h.rmssd != null && h.rmssd < 20) || h.bpm >= 95;
  const calm = zr != null ? zr >= -0.3 && (zb ?? 0) < 0.8 : (h.rmssd ?? 0) >= 30 && h.bpm < 85;
  return { stressed, calm, own: zr != null, zr, zb };
}
// ----- brain waves (Muse) -----
const MUSE = { svc: 0xfe8d, ctrl: "273e0001-4c4d-454d-96be-f03bac821358", eeg: ["273e0003-4c4d-454d-96be-f03bac821358", "273e0004-4c4d-454d-96be-f03bac821358", "273e0005-4c4d-454d-96be-f03bac821358", "273e0006-4c4d-454d-96be-f03bac821358"], hz: 256 };
function museDecode(bytes) { // 2-byte index then 12 samples x 12 bits -> microvolts
  const out = [];
  for (let i = 2; i + 2 < 20; i += 3) { out.push((bytes[i] << 4) | (bytes[i + 1] >> 4)); out.push(((bytes[i + 1] & 0xf) << 8) | bytes[i + 2]); }
  return out.map((x) => 0.48828125 * (x - 0x800));
}
function bandPowers(x) { // 256 samples at 256 Hz -> 1 Hz bins
  const N = 256, m = avg(x), re = x.map((v, i) => (v - m) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)))), im = new Array(N).fill(0);
  for (let i = 1, j = 0; i < N; i++) { let bit = N >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; } }
  for (let len = 2; len <= N; len <<= 1) { const ang = (-2 * Math.PI) / len; for (let i = 0; i < N; i += len) for (let k = 0; k < len / 2; k++) {
    const wr = Math.cos(ang * k), wi = Math.sin(ang * k), a = i + k, b = a + len / 2, tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
    re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti; } }
  const p = (lo, hi) => { let s = 0; for (let f = lo; f < hi; f++) s += re[f] ** 2 + im[f] ** 2; return s; };
  return { theta: p(4, 8), alpha: p(8, 13), beta: p(13, 30) };
}
let eeg = null;
const EEG_SECS = 120, EEG_CAL = 30;
async function eegStart(dev) {
  if (!navigator.bluetooth) return status("Headbands need Chrome on a computer or Android. iPhone browsers can't connect to Bluetooth headbands.", true);
  let server;
  try {
    const device = dev || await navigator.bluetooth.requestDevice({ filters: [{ services: [MUSE.svc] }] });
    server = await device.gatt.connect();
    const svc = await server.getPrimaryService(MUSE.svc), ctrl = await svc.getCharacteristic(MUSE.ctrl);
    const cmd = (c) => { const e = new TextEncoder().encode("X" + c + "\n"); e[0] = e.length - 1; return ctrl.writeValue(e); };
    eeg = { server, cmd, buf: [[], [], [], []], n: 0, cal: [], vals: [], device };
    show("eeg-pad", true); $("eeg-msg").textContent = "Sit still, eyes open, relax your face. Learning your normal for 30 seconds…";
    renderEegBars(null);
    for (let ch = 0; ch < 4; ch++) {
      const c = await svc.getCharacteristic(MUSE.eeg[ch]);
      c.addEventListener("characteristicvaluechanged", (e) => eegData(ch, new Uint8Array(e.target.value.buffer)));
      await c.startNotifications();
    }
    await cmd("h"); await cmd("p21"); await cmd("s"); await cmd("d");
    status("Headband connected. Reading your brain waves.");
  } catch (err) { eegStop(); if (err?.name !== "NotFoundError") status("Couldn't connect to the headband. Turn it on, wear it, and try again.", true); }
}
function eegData(ch, bytes) {
  if (!eeg) return;
  eeg.buf[ch].push(...museDecode(bytes));
  if (ch !== 3) return;
  eeg.n += 12; // samples per channel so far (time comes from sample count, not the clock)
  if (eeg.n % 128 !== 0 || eeg.buf[1].length < 256) return;
  const win = [1, 2].map((c) => eeg.buf[c].slice(-256)); // AF7 + AF8, forehead
  for (const c of eeg.buf) if (c.length > 1024) c.splice(0, c.length - 512);
  if (win.some((w) => Math.max(...w) - Math.min(...w) > 300)) { $("eeg-msg").textContent = "Blink or movement. Stay still…"; return; }
  const bp = win.map(bandPowers), th = avg(bp.map((b) => b.theta)), al = avg(bp.map((b) => b.alpha)), be = avg(bp.map((b) => b.beta));
  // drowsy = slow theta up while fast beta falls (alpha drops when you focus too, so it can't be in the denominator alone)
  const v = { focus: be / (al + th), calm: al / (al + be + th), drowsy: th / (al + be) };
  const secs = eeg.n / MUSE.hz;
  $("eeg-prog").style.width = `${Math.min(100, (secs / EEG_SECS) * 100)}%`;
  if (secs <= EEG_CAL) { eeg.cal.push(v); return; }
  if (!eeg.base) { eeg.base = Object.fromEntries(["focus", "calm", "drowsy"].map((k) => [k, avg(eeg.cal.map((c) => c[k])) || 1e-9])); $("eeg-msg").textContent = "Live. 50 = your normal from the first 30 seconds."; }
  const sc = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pct(50 + 25 * Math.log2(Math.max(1e-6, x) / eeg.base[k]))]));
  eeg.vals.push(sc); renderEegBars(sc);
  if (secs >= EEG_SECS) eegFinish();
}
function renderEegBars(sc) {
  $("eeg-bars").innerHTML = [["focus", "Focus"], ["calm", "Calm"], ["drowsy", "Drowsy"]].map(([k, n]) => `<div class="eeg-bar"><span>${n}</span><span class="track"><i style="width:${sc ? sc[k] : 50}%"></i></span><b>${sc ? sc[k] : "–"}</b></div>`).join("");
}
function eegStop() { if (!eeg) return; try { eeg.cmd("h"); eeg.server.disconnect(); } catch {} eeg = null; show("eeg-pad", false); }
async function eegFinish() {
  const vals = eeg.vals.slice(); eegStop();
  if (vals.length < 10) return status("Not enough clean brain-wave data. Try again sitting still.", true);
  // a headband session is compared with your earlier sessions too, not just its own first 30 s
  const r = Object.fromEntries(["focus", "calm", "drowsy"].map((k) => [k, Math.round(avg(vals.map((v) => v[k])))]));
  (checkins._eeg ||= []).push({ at: Date.now(), ...r, secs: EEG_SECS });
  await saveCheckins(); renderNow();
  status(`Brain waves: focus ${r.focus}, calm ${r.calm}, drowsy ${r.drowsy}. Saved, encrypted.`);
}
// ----- mood (a mood meter: energy x pleasantness, from emotion research at Yale) -----
const MOODS = [["Stressed", "red", -1, 1], ["Excited", "yellow", 1, 1], ["Annoyed", "red", -1, 0.6], ["Motivated", "yellow", 1, 0.6], ["Down", "blue", -1, -1], ["Calm", "green", 1, -0.6], ["Drained", "blue", -0.6, -1], ["Content", "green", 1, -1]];
async function moodTap(word) {
  const m = MOODS.find((x) => x[0] === word); if (!m) return;
  (checkins._mood ||= []).push({ at: Date.now(), word, v: m[2], e: m[3] });
  if (checkins._mood.length > 2000) checkins._mood.splice(0, checkins._mood.length - 2000);
  await saveCheckins(); renderNow();
}
// ----- what to do now -----
const NOW_ACTS = {
  deep: { do: "Do your hardest task now", t: "deep", sci: "You're sharp: hard work goes best at your peaks, and peaks are short." },
  sigh: { do: "5 minutes of cyclic sighing", t: "sigh", sci: "Two breaths in, one long breath out. In a Stanford trial (Balban 2023) 5 minutes a day lowered stress and lifted mood more than meditation." },
  walk: { do: "Take a 10-minute walk outside", t: "walk", sci: "A short walk in nature cuts rumination and restores attention (Bratman 2015)." },
  nap: { do: "Take a 10-minute nap", t: "nap", sci: "A 10-minute nap gives the fastest boost in alertness with no grogginess (Brooks & Lack 2006)." },
  dump: { do: "2-minute brain dump", t: "dump", sci: "Writing down every open loop quiets the mind: people who wrote a to-do list before bed fell asleep faster (Scullin 2018)." },
  easy: { do: "Switch to easy tasks", t: "sprint", sci: "Low-focus moments are for email and admin. Save hard thinking for later." },
  talk: { do: "Message someone you like", t: null, sci: "Even brief social contact lifts low mood; it's one of the most reliable mood boosters there is." },
  body: { do: "Body first: water, food, no more caffeine", t: null, sci: "Your body is stressed but your head isn't: that's usually caffeine, poor sleep, hunger or getting ill, not your work." },
  move: { do: "2 minutes of movement", t: "move", sci: "Short bursts of movement (stairs, squats) raise energy and alertness fast." },
  wind: { do: "Wind down: no new tasks tonight", t: null, sci: "Late stress and screens delay sleep, which makes tomorrow's focus worse." },
  sprint: { do: "Do a 10-minute sprint", t: "sprint", sci: "When nothing stands out, a short timed burst gets you moving." },
};
function nowState() {
  const tp = trendPts.at(-1), typing = tp && Date.now() - tp.at * 1000 < FRESH ? tp : null;
  const heart = lastOf("_hr"), mood = lastOf("_mood", 2 * 3600 * 1000), brain = lastOf("_eeg"), hs = heartState(heart), alert = lastOf("_pvt");
  const hour = new Date().getHours();
  const mind = { stressed: (typing && typing.stress >= 58) || (mood && mood.v < 0 && mood.e > 0) || (brain && brain.calm <= 38), tired: (alert && alert.alert <= 40) || (typing && typing.fatigue >= 58) || (mood && mood.e <= -1 && mood.v < 0) || (brain && brain.drowsy >= 62), sharp: (alert && alert.alert >= 62) || (typing && typing.focus >= 58 && typing.fatigue < 58) || (mood && mood.v > 0 && mood.e > 0) || (brain && brain.focus >= 60), low: mood && mood.v < 0 && mood.e < 0 };
  return { typing, heart, mood, brain, hs, hour, mind, alert, any: Boolean(typing || heart || mood || brain || alert) };
}
function nowLearned(key) { // how your brain score moved after you did this, from the next typing reading
  const ds = (checkins._now || []).filter((r) => r.key === key && r.before != null).map((r) => { const a = trendPts.find((p) => p.at * 1000 > r.at + 5 * 60000 && p.at * 1000 < r.at + 3 * 3600 * 1000); return a ? brainOf(a) - r.before : null; }).filter((x) => x != null);
  return ds.length ? { d: Math.round(avg(ds)), n: ds.length } : null;
}
function nowPick(st) {
  const { mind, hs, hour } = st, body = hs?.stressed, sc = {};
  const add = (k, v) => { sc[k] = Math.max(sc[k] || 0, v); };
  if (mind.sharp && !mind.tired && !mind.stressed) add("deep", 3 + (hour < 13 ? 0.5 : 0));
  if (mind.stressed && body) add("sigh", 4);
  if (body && !mind.stressed) add("body", 3.6);
  if (mind.stressed && !body) add("dump", hour >= 20 ? 4 : 3.2), add("walk", hour < 20 ? 3.1 : 0), add("sigh", 2.6);
  if (mind.low) add("talk", 3.5), add("walk", 3.2);
  if (mind.tired) add("nap", hour >= 12 && hour < 17 ? 3.5 : 0.8), add("move", 2.4), add("easy", 2.2), add("walk", hour < 18 ? 2.3 : 0);
  if (hour >= 22 && (mind.tired || mind.stressed)) add("wind", 3.8);
  if (!Object.keys(sc).length) add(mind.sharp ? "deep" : "sprint", 1.5), add("walk", 1.2);
  for (const k of Object.keys(sc)) { const L = nowLearned(k); if (L && L.n >= 2) sc[k] += Math.max(-2, Math.min(2, L.d / 5)); } // learn what works for you
  return Object.entries(sc).sort((a, b) => b[1] - a[1]).map(([k]) => k);
}
function renderNow() {
  if (!$("now-panel")) return;
  const st = nowState();
  $("mood-grid").innerHTML = MOODS.map(([w, c]) => `<button type="button" class="${c}${st.mood?.word === w ? " on" : ""}" data-mood="${w}"><i></i>${w}</button>`).join("");
  $("in-mood").classList.toggle("fresh", Boolean(st.mood));
  $("in-heart").classList.toggle("fresh", Boolean(st.heart));
  $("in-brain").classList.toggle("fresh", Boolean(st.brain));
  const ago = (x) => { const m = Math.round((Date.now() - x.at) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
  const h = (checkins._hr || []).at(-1), b = (checkins._eeg || []).at(-1);
  $("hr-last").innerHTML = h ? `<b>${h.bpm}</b> bpm${h.rmssd ? ` · HRV <b>${h.rmssd}</b> ms` : ""} · ${ago(h)}` : "Fingertip on your phone's back camera.";
  $("hr-start").textContent = h ? "Measure again" : "Measure heart";
  $("eeg-last").innerHTML = b ? `Focus <b>${b.focus}</b> · calm <b>${b.calm}</b> · ${ago(b)}` : navigator.bluetooth ? "Connect a Muse headband to read your brain waves live." : "Needs a Muse headband and Chrome on a computer or Android.";
  $("eeg-start").hidden = !navigator.bluetooth;
  const pv = (checkins._pvt || []).at(-1);
  $("in-alert").classList.toggle("fresh", Boolean(st.alert));
  $("pvt-last").innerHTML = pv ? `Alertness <b>${pv.alert}</b> · ${pv.med} ms · ${ago(pv)}${pv.own ? "" : " · rough until 3 tests"}` : "The reaction test NASA uses on astronauts to catch tiredness.";
  $("pvt-start").textContent = pv ? "Test again" : "Astronaut test";
  // head or body?
  const head = st.typing || st.mood || st.brain || st.alert;
  if (st.heart && head) {
    const hs = st.hs, ms = st.mind.stressed;
    const [title, line] = hs.stressed && ms ? ["Both: head and body", "Your body and your mind are both stressed. Calm the body first: breathing reaches both."]
      : hs.stressed ? ["It's your body, not your head", "Your mind is fine, but your heart says stressed. Usually caffeine, poor sleep, hunger or a bug coming on. Don't blame your work."]
      : ms ? ["It's your head, not your body", "Your body is calm, but your mind is overloaded. Rest won't fix it: get the thoughts out or move."]
      : ["Head and body both calm", "A good moment to use. Nothing is fighting you right now."];
    $("now-split").innerHTML = `<span class="k">Head or body?</span><strong>${title}</strong>
      <div class="sides"><div class="side ${ms ? "hot" : "ok"}"><span>Head</span><b>${ms ? "Stressed" : st.mind.tired ? "Tired" : "OK"}</b><span>${[st.typing && `typing stress ${st.typing.stress}`, st.mood && `you said ${st.mood.word.toLowerCase()}`, st.brain && `brain calm ${st.brain.calm}`].filter(Boolean).join(" · ")}</span></div>
      <div class="side ${hs.stressed ? "hot" : "ok"}"><span>Body</span><b>${hs.stressed ? "Stressed" : hs.calm ? "Calm" : "OK"}</b><span>${st.heart.bpm} bpm${st.heart.rmssd ? ` · HRV ${st.heart.rmssd} ms` : ""}${hs.own ? " vs your usual" : ""}</span></div></div><p>${line}</p>`;
    show("now-split", true);
  } else show("now-split", false);
  // recommendation
  if (!st.any) { $("now-rec").innerHTML = `<span class="k">What to do now</span><p class="because">Tap how you feel, measure your heart, or take a reading. I'll tell you the one thing to do next, and learn what actually works for you.</p>`; return; }
  const order = nowPick(st), k = order[0], A = NOW_ACTS[k], L = nowLearned(k);
  const why = [];
  if (st.typing) why.push(`typing: focus ${st.typing.focus}, tired ${st.typing.fatigue}, stress ${st.typing.stress}`);
  if (st.mood) why.push(`you feel ${st.mood.word.toLowerCase()}`);
  if (st.heart) why.push(`heart ${st.hs.stressed ? "stressed" : "calm"} (HRV ${st.heart.rmssd ?? "–"})`);
  if (st.brain) why.push(`brain focus ${st.brain.focus}`);
  if (st.alert) why.push(`alertness ${st.alert.alert}`);
  $("now-rec").innerHTML = `<span class="k">What to do now</span><div class="do">${A.do}</div>
    <div class="chips">${why.map((w) => `<span>${esc(w)}</span>`).join("")}</div>
    <p class="sci">${A.sci}</p>
    ${L ? `<p class="learned${L.d < 2 ? " no" : ""}">${L.d >= 2 ? `Works for you: brain score ${sign(L.d)} after, on average (${L.n}×).` : `Hasn't helped you much so far (${sign(L.d)}, ${L.n}×). Trying others too.`}</p>` : ""}
    <div class="row"><button type="button" class="primary small" data-now="${k}">${A.t ? "Start" : "I'll do it"}</button></div>
    ${order.length > 1 ? `<div class="alts">Or: ${order.slice(1, 3).map((o) => `<button type="button" class="ghost small" data-now="${o}">${NOW_ACTS[o].do}</button>`).join("")}</div>` : ""}`;
}
async function nowDo(key) {
  const st = nowState(), A = NOW_ACTS[key];
  (checkins._now ||= []).push({ key, at: Date.now(), before: st.typing ? brainOf(st.typing) : null });
  if (checkins._now.length > 1000) checkins._now.splice(0, checkins._now.length - 1000);
  await saveCheckins();
  if (A.t && COACH[A.t]) startCoach(A.t);
  status(`${A.do}. Take a reading afterwards so it can learn if this works for you.`);
  renderNow();
}
$("mood-grid")?.addEventListener("click", (e) => { const b = e.target.closest("[data-mood]"); if (b) moodTap(b.dataset.mood).catch((err) => status(errText(err), true)); });
$("hr-start")?.addEventListener("click", () => hrStart().catch((err) => { hrStop(); status(errText(err), true); }));
$("hr-stop")?.addEventListener("click", hrStop);
$("eeg-start")?.addEventListener("click", () => eegStart());
$("eeg-stop")?.addEventListener("click", () => { if (eeg && eeg.vals.length >= 10) eegFinish(); else eegStop(); });
$("now-rec")?.addEventListener("click", (e) => { const b = e.target.closest("[data-now]"); if (b) nowDo(b.dataset.now).catch((err) => status(errText(err), true)); });
setInterval(() => { if (S.dataKey) renderNow(); }, 60000);

// ---------- astronaut alertness test (brief psychomotor vigilance test) ----------
// NASA and sleep labs use the PVT to measure tiredness: a number appears at
// random moments and you react as fast as you can. Speed (mean 1/RT) and slow
// responses are the measures most sensitive to sleep loss (Basner & Dinges
// 2011; brief 3-minute version validated in Basner, Mollicone & Dinges 2011).
const PVT_SECS = 90, PVT_SLOW = 500;
let pvt = null;
function pvtStart() {
  stopPvt();
  pvt = { t0: performance.now(), rts: [], early: 0, shownAt: null, timer: null, raf: null };
  show("pvt-pad", true); $("pvt-pad").focus(); $("pvt-pad").scrollIntoView({ block: "center" });
  $("pvt-stim").className = "pvt-stim"; $("pvt-stim").textContent = "Wait…";
  pvtNext();
  const tick = () => { if (!pvt) return; const el = (performance.now() - pvt.t0) / 1000; $("pvt-prog").style.width = `${Math.min(100, (el / PVT_SECS) * 100)}%`; pvt.prog = requestAnimationFrame(tick); };
  tick();
}
function pvtNext() {
  if (!pvt) return;
  if ((performance.now() - pvt.t0) / 1000 >= PVT_SECS) return pvtFinish();
  const wait = 2000 + Math.random() * 3000;
  pvt.timer = setTimeout(() => {
    if (!pvt) return;
    requestAnimationFrame((ts) => {
      if (!pvt) return;
      pvt.shownAt = ts; $("pvt-stim").className = "pvt-stim go";
      const run = (t) => { if (!pvt || pvt.shownAt == null) return; $("pvt-stim").textContent = Math.round(t - pvt.shownAt); pvt.raf = requestAnimationFrame(run); };
      $("pvt-stim").textContent = "0"; pvt.raf = requestAnimationFrame(run);
      pvt.miss = setTimeout(() => { if (pvt && pvt.shownAt != null) pvtHit(pvt.shownAt + 5000); }, 5000);
    });
  }, wait);
}
function pvtHit(now) {
  if (!pvt) return;
  if (pvt.shownAt == null) { // too early
    pvt.early++; clearTimeout(pvt.timer);
    $("pvt-stim").className = "pvt-stim early"; $("pvt-stim").textContent = "Too early!";
    return pvtNext();
  }
  const rt = now - pvt.shownAt; pvt.shownAt = null; cancelAnimationFrame(pvt.raf); clearTimeout(pvt.miss);
  if (rt < 100) { pvt.early++; } else pvt.rts.push(rt); // under 100 ms is anticipation, not reaction
  $("pvt-stim").className = "pvt-stim"; $("pvt-stim").textContent = `${Math.round(rt)} ms`;
  pvtNext();
}
function pvtScore(rts, early) {
  const sorted = [...rts].sort((a, b) => a - b), med = sorted[sorted.length >> 1];
  const speed = avg(rts.map((r) => 1000 / r)), slow = rts.filter((r) => r > PVT_SLOW).length;
  const past = (checkins._pvt || []).slice(-20);
  let alert, own = false;
  if (past.length >= 3) { const m = avg(past.map((p) => p.speed)), sd = Math.max(0.15, Math.sqrt(avg(past.map((p) => (p.speed - m) ** 2)))); alert = pct(50 + 15 * (speed - m) / sd - 3 * Math.max(0, slow - avg(past.map((p) => p.slow)))); own = true; }
  else alert = pct(50 + (speed - 3.2) * 40 - 4 * slow - 2 * early); // rough adult range in a browser until it knows you
  return { med: Math.round(med), speed: Math.round(speed * 100) / 100, slow, early, n: rts.length, alert, own };
}
async function pvtFinish() {
  const p = pvt; stopPvt();
  if (!p || p.rts.length < 8) return status("Not enough taps to score. Try again and react to every number.", true);
  const r = pvtScore(p.rts, p.early);
  (checkins._pvt ||= []).push({ at: Date.now(), ...r });
  if (checkins._pvt.length > 1000) checkins._pvt.splice(0, checkins._pvt.length - 1000);
  await saveCheckins(); renderNow();
  status(`Alertness ${r.alert}${r.own ? " (vs your usual)" : ""}: typical reaction ${r.med} ms, ${r.slow} slow, ${r.early} too early.`);
}
function stopPvt() { if (!pvt) return; clearTimeout(pvt.timer); clearTimeout(pvt.miss); cancelAnimationFrame(pvt.raf); cancelAnimationFrame(pvt.prog); pvt = null; show("pvt-pad", false); }
$("pvt-start")?.addEventListener("click", pvtStart);
$("pvt-stop")?.addEventListener("click", (e) => { e.stopPropagation(); stopPvt(); });
$("pvt-pad")?.addEventListener("pointerdown", (e) => { if (e.target.closest("#pvt-stop")) return; e.preventDefault(); pvtHit(e.timeStamp || performance.now()); });
// Any key counts while the test runs, wherever focus has gone (a status message or a toast can't eat your reaction).
document.addEventListener("keydown", (e) => { if (!pvt || e.repeat || e.key === "Tab" || e.metaKey || e.ctrlKey) return; if (e.key === "Escape") return stopPvt(); e.preventDefault(); pvtHit(e.timeStamp || performance.now()); }, true);

// ---------- brain weather: an hour-by-hour forecast of your brain ----------
// From your own readings: a time-of-day curve (smoothed across nearby hours,
// recent weeks count more), a weekday effect, and what-ifs that use your own
// Brain Experiments results when you have them. Its accuracy is checked on
// your past days, each forecast made without that day's data.
const WX_HOURS = Array.from({ length: 15 }, (_, i) => i + 8); // 8:00 to 22:00
const WX_MIN = 8;
let wxDay = 1, wxIf = { coffee: false, drink: false, short: false };
function wxModel(pts, nowS = Date.now() / 1000) {
  const rows = pts.map((p) => ({ h: hourOf(p.at), d: new Date(p.at * 1000).getDay(), x: brainOf(p) - 50, w: Math.pow(0.5, Math.max(0, nowS - p.at) / (14 * 86400)) }));
  const hourEff = (h) => { let s = 0, ws = 0; for (const r of rows) { const w = r.w * Math.exp(-((hourGap(r.h, h) / 1.5) ** 2)); s += w * r.x; ws += w; } return { e: s / (ws + 1), ws }; };
  const all = avg(rows.map((r) => r.x));
  const dayEff = (d) => { const xs = rows.filter((r) => r.d === d).map((r) => r.x - all); return xs.length ? (xs.reduce((a, b) => a + b, 0) / (xs.length + 3)) : 0; };
  return { hourEff, dayEff };
}
const WX_DEFAULT = { coffee: [[0, 1, 4], [1, 3, 6], [3, 6, -4]], drink: [-8, -5], short: [-10, -7, -5] };
function wxIfEffect(h, day) {
  let d = 0; const notes = [];
  const personal = (key) => (checkins._tags || []).some((t) => labKeyOf(t) === key) && trendPts.length ? labEffect(key, trendPts) : null;
  if (wxIf.coffee) {
    const eff = personal("coffee"), dh = h - 9;
    const w = eff?.wins.find((x) => x.a >= 0 && dh >= x.a && dh < x.b && x.n >= 2);
    if (w) d += w.brain; else { const z = WX_DEFAULT.coffee.find(([a, b]) => dh >= a && dh < b); if (z) d += z[2]; }
    notes.push(eff?.wins.some((x) => x.n >= 2) ? "coffee: your own curve" : "coffee: typical effect until you log it");
  }
  if (wxIf.drink && day === 1) {
    const eff = personal("alcohol"), nd = eff?.wins.find((x) => x.label === "Next day" && x.n >= 2);
    d += nd ? nd.brain : h < 14 ? WX_DEFAULT.drink[0] : WX_DEFAULT.drink[1];
    notes.push(nd ? "drink: your own next-day effect" : "drink: typical next-day effect until you log it");
  }
  if (wxIf.short) {
    const eff = personal("badsleep"), part = h < 11 ? 0 : h < 16 ? 1 : 2, w = eff?.wins[part];
    d += w && w.n >= 2 ? w.brain : WX_DEFAULT.short[part];
    notes.push(w && w.n >= 2 ? "short night: your own effect" : "short night: typical effect until you log it");
  }
  return { d, notes };
}
function wxForecast(pts, day) {
  const m = wxModel(pts), target = new Date(); target.setDate(target.getDate() + day);
  const de = m.dayEff(target.getDay());
  // a drink logged this evening is applied to tomorrow automatically
  const autoDrink = day === 1 && (checkins._tags || []).some((t) => t.kind === "alcohol" && Date.now() - t.at < 12 * 3600 * 1000);
  const keep = wxIf.drink; if (autoDrink) wxIf.drink = true;
  const out = WX_HOURS.map((h) => { const he = m.hourEff(h), fx = wxIfEffect(h, day); return { h, v: Math.round(50 + he.e + de + fx.d), sure: he.ws >= 0.8, notes: fx.notes }; });
  wxIf.drink = keep;
  return { hours: out, target, autoDrink };
}
function wxAccuracy(pts) { // leave-one-day-out
  const days = {}; for (const p of pts) (days[new Date(p.at * 1000).toDateString()] ||= []).push(p);
  const errs = [], naive = [];
  for (const [k, ps] of Object.entries(days)) {
    const rest = pts.filter((p) => new Date(p.at * 1000).toDateString() !== k);
    if (rest.length < WX_MIN) continue;
    const m = wxModel(rest, ps[0].at);
    for (const p of ps) { const pred = 50 + m.hourEff(hourOf(p.at)).e + m.dayEff(new Date(p.at * 1000).getDay()); errs.push(Math.abs(pred - brainOf(p))); naive.push(Math.abs(50 - brainOf(p))); }
  }
  return errs.length >= 5 ? { mae: Math.round(avg(errs)), naive: Math.round(avg(naive)), n: errs.length } : null;
}
const wxIcon = (v) => (v >= 58 ? ["☀️", "sharp"] : v >= 52 ? ["🌤", "good"] : v >= 46 ? ["⛅", "normal"] : v >= 40 ? ["🌥", "dull"] : ["🌧", "slump"]);
const hh = (h) => `${h % 12 || 12} ${h < 12 ? "am" : "pm"}`;
let wxPeak = null;
function renderWeather() {
  if (!$("wx-panel")) return;
  document.querySelectorAll("#wx-tabs [data-wx-day]").forEach((b) => b.classList.toggle("on", Number(b.dataset.wxDay) === wxDay));
  $("wx-ifs").innerHTML = [["coffee", "☕ Coffee at 9 am"], ["drink", "🍷 A drink tonight"], ["short", "😴 A short night"]].filter(([k]) => wxDay === 1 || k === "coffee")
    .map(([k, n]) => `<button type="button" class="ghost small${wxIf[k] ? " on" : ""}" data-wx-if="${k}">${n}</button>`).join("");
  const pts = trendPts, hours = new Set(pts.map((p) => Math.floor(hourOf(p.at) / 3)));
  if (pts.length < WX_MIN || hours.size < 3) {
    const need = Math.max(0, WX_MIN - pts.length);
    $("wx-head").innerHTML = `<strong>Forecast unlocks soon</strong><p>${need ? `${need} more reading${need === 1 ? "" : "s"}, ` : ""}at different times of day (morning, afternoon, evening). Then you get your brain's weather for every hour, like a weather app.</p>`;
    $("wx-strip").innerHTML = WX_HOURS.filter((h) => h % 2 === 0).map((h) => `<div class="wx-h unsure"><span class="t">${hh(h)}</span><span class="i">?</span><b>–</b></div>`).join("");
    $("wx-plan").innerHTML = ""; $("wx-acc").textContent = ""; $("wx-if-note").textContent = ""; wxPeak = null;
    return;
  }
  const f = wxForecast(pts, wxDay), hrs = f.hours;
  // best 2-hour block and the low point
  let best = 0; for (let i = 1; i < hrs.length - 1; i++) if (hrs[i].v + hrs[i + 1].v > hrs[best].v + hrs[best + 1].v) best = i;
  const dip = hrs.reduce((m, x, i) => (x.v < hrs[m].v ? i : m), 0);
  wxPeak = { start: hrs[best].h, end: hrs[best].h + 2, target: f.target };
  const nowH = new Date().getHours(), dayName = wxDay ? WEEKDAYS[f.target.getDay()] : "Today";
  const avgV = Math.round(avg(hrs.map((x) => x.v))), [ic, word] = wxIcon(avgV);
  $("wx-head").innerHTML = `<strong>${ic} ${dayName}: ${word}, ${avgV} on average</strong><p>Sharpest <b>${hh(hrs[best].h)}–${hh(hrs[best].h + 2)}</b>. Slump around <b>${hh(hrs[dip].h)}</b>.${f.autoDrink && !wxIf.drink ? " Includes the drink you logged tonight." : ""}</p>`;
  $("wx-strip").innerHTML = hrs.map((x, i) => { const [i2] = wxIcon(x.v); return `<div class="wx-h${i === best || i === best + 1 ? " peak" : ""}${i === dip ? " dip" : ""}${!wxDay && x.h === nowH ? " now" : ""}${x.sure ? "" : " unsure"}" title="${x.sure ? "" : "Few readings at this hour: rough guess"}"><span class="t">${hh(x.h)}</span><span class="i">${i2}</span><span class="bar"><i style="height:${Math.max(4, Math.min(100, x.v))}%"></i></span><b>${x.v}</b></div>`; }).join("");
  const notes = [...new Set(hrs.flatMap((x) => x.notes))];
  if (Object.values(wxIf).some(Boolean)) {
    const saved = { ...wxIf }; wxIf = { coffee: false, drink: false, short: false };
    const plain = wxForecast(pts, wxDay).hours; wxIf = saved;
    const diff = Math.round(avg(hrs.map((x, i) => x.v - plain[i].v)));
    $("wx-if-note").textContent = `That changes your ${wxDay ? "day" : "rest of today"} by ${diff > 0 ? "+" : ""}${diff} on average. Based on ${notes.join("; ")}.`;
  } else $("wx-if-note").textContent = "Tap one to see how it changes your forecast.";
  $("wx-plan").innerHTML = `<span class="k">Plan ${wxDay ? "tomorrow" : "today"}</span>
    <p><b>${hh(hrs[best].h)}–${hh(hrs[best].h + 2)}:</b> your hardest work. Block it now.</p>
    <p><b>Around ${hh(hrs[dip].h)}:</b> meetings, email, a walk. Don't plan deep work here.</p>
    <div class="row"><button type="button" class="primary small" id="wx-cal">Add focus block to calendar</button></div>`;
  const acc = wxAccuracy(pts);
  $("wx-acc").textContent = acc ? `Checked on your past days: the forecast was off by ${acc.mae} points on average (guessing "normal" every time: ${acc.naive}). It gets sharper with every reading.` : "Accuracy check appears after a few more days of readings.";
}
$("wx-tabs")?.addEventListener("click", (e) => { const b = e.target.closest("[data-wx-day]"); if (b) { wxDay = Number(b.dataset.wxDay); renderWeather(); } });
$("wx-ifs")?.addEventListener("click", (e) => { const b = e.target.closest("[data-wx-if]"); if (b) { wxIf[b.dataset.wxIf] = !wxIf[b.dataset.wxIf]; renderWeather(); } });
$("wx-plan")?.addEventListener("click", (e) => {
  if (e.target.id !== "wx-cal" || !wxPeak) return;
  const d = new Date(wxPeak.target); d.setHours(wxPeak.start, 0, 0, 0); const end = new Date(d); end.setHours(wxPeak.end);
  const p2 = (n) => String(n).padStart(2, "0"), local = (x) => `${x.getFullYear()}${p2(x.getMonth() + 1)}${p2(x.getDate())}T${p2(x.getHours())}${p2(x.getMinutes())}00`, stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Brain Data Vault//EN", "BEGIN:VEVENT", `UID:brainvault-focus-${Date.now()}@brain-vault`, `DTSTAMP:${stamp}`, `DTSTART:${local(d)}`, `DTEND:${local(end)}`,
    "SUMMARY:Focus block (your brain's peak)", `DESCRIPTION:Brain Weather says this is your sharpest time. Hardest task only. ${SITE}`, "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Focus block starts", "TRIGGER:-PT5M", "END:VALARM", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([ics], { type: "text/calendar" })); a.download = "focus-block.ics"; document.body.appendChild(a); a.click(); a.remove();
  status(`Focus block ${hh(wxPeak.start)}–${hh(wxPeak.end)} ready. Open the file to add it to your calendar.`);
});

// ---------- brain wrapped: your week as a story ----------
function wrappedData() {
  const nowS = Date.now() / 1000, week = trendPts.filter((p) => p.at > nowS - 7 * 86400), pts = week.length >= 3 ? week : trendPts;
  if (!pts.length) return null;
  const m = wxModel(trendPts), peakH = WX_HOURS.reduce((b, h) => (m.hourEff(h).e > m.hourEff(b).e ? h : b), WX_HOURS[0]);
  const vals = pts.map(brainOf), sd = Math.sqrt(avg(vals.map((v) => (v - avg(vals)) ** 2)));
  const type = peakH < 11 ? ["🚀", "Morning Rocket", "You launch early. Your brain is at its best before most people finish their coffee."]
    : peakH < 15 ? ["⚙️", "Midday Machine", "You warm up, then run hot through the middle of the day."]
    : peakH < 19 ? ["🏄", "Afternoon Surfer", "You catch your wave late. While others slump after lunch, you rise."]
    : ["🦉", "Night Owl", "Your brain comes alive when the world goes quiet."];
  const style = sd < 6 ? "Steady as a rock: your brain barely swings." : sd > 12 ? "A wild ride: big highs, big lows. Your best moments are really good." : "A healthy rhythm of ups and downs.";
  const day = bestOf(trendPts, (p) => WEEKDAYS[new Date(p.at * 1000).getDay()], brainOf);
  const keys = [...new Set((checkins._tags || []).map(labKeyOf))];
  let lab = null;
  for (const k of keys) { const e = labEffect(k, trendPts), v = labVerdict(e), [cls] = labConfidence(v.peak); if (v.peak && cls !== "early" && Math.abs(v.peak.brain) >= LAB_MIN && (!lab || Math.abs(v.peak.brain) > Math.abs(lab.d))) lab = { k, d: v.peak.brain, L: labLabel(k), when: v.peak.label }; }
  let act = null; for (const k of Object.keys(NOW_ACTS)) { const L = nowLearned(k); if (L && L.n >= 2 && (!act || L.d > act.d)) act = { k, ...L }; }
  const ws = (checkins._w || []).slice(-10), own = ws.length ? Math.round(avg(ws.map((x) => x.share))) : null;
  const sw = (checkins._sw || []).filter((x) => x.ok && x.at > Date.now() - 7 * 86400000), cost = sw.length ? Math.round(avg(sw.map((x) => x.cost)) / 1000) : null;
  return { n: pts.length, avg: Math.round(avg(vals)), best: Math.round(Math.max(...vals)), peakH, type, style, day, lab, act, own, cost, sw: sw.length };
}
let wr = null;
function wrappedSlides(D) {
  const S2 = [];
  S2.push(`<span class="k">Brain Wrapped · this week</span><div class="big">${D.n}</div><p>readings of your brain. Here's what they say about you.</p>`);
  S2.push(`<span class="k">Your peak hour</span><div class="big">${hh(D.peakH)}</div><p>That's when your brain is sharpest.${D.day ? ` Best day: <b>${D.day[0]}</b>.` : ""}</p>`);
  S2.push(`<span class="k">Your brain type</span><div class="emoji">${D.type[0]}</div><div class="mid">${D.type[1]}</div><p>${D.type[2]} ${D.style}</p>`);
  if (D.lab) S2.push(`<span class="k">Your biggest discovery</span><div class="emoji">${D.lab.L.ic}</div><div class="mid">${esc(D.lab.L.name)} ${D.lab.d > 0 ? "lifts" : "drops"} you ${D.lab.d > 0 ? "+" : ""}${D.lab.d}</div><p>${D.lab.when === "Next day" ? "The next day." : `${D.lab.when} after.`} Measured on you, not on average people.</p>`);
  if (D.act) S2.push(`<span class="k">What works for you</span><div class="mid">${esc(NOW_ACTS[D.act.k].do)}</div><p>Your brain score goes <b>+${D.act.d}</b> after it, on average (${D.act.n} times).</p>`);
  if (D.own != null || D.cost != null) S2.push(`<span class="k">You vs the internet</span>${D.own != null ? `<div class="mid">${D.own}% written by you</div><p>Not by AI. That's your thinking, and you'll remember it.</p>` : ""}${D.cost != null ? `<p>Each distraction cost you <b>${D.cost} s</b> to get your focus back (${D.sw} switches).</p>` : ""}`);
  S2.push(`<span class="k">Your week in one line</span><div class="mid">${D.type[0]} ${D.type[1]}, peak ${hh(D.peakH)}, best ${D.best}</div><p>All of this stayed encrypted on your device.</p><button type="button" class="primary share" id="wr-share">Share my card</button>`);
  return S2;
}
function wrShow(i) {
  if (!wr) return;
  wr.i = Math.max(0, Math.min(wr.slides.length - 1, i));
  $("wr-slide").className = `wr-slide s${wr.i % 5}`; $("wr-slide").innerHTML = wr.slides[wr.i];
  $("wr-bars").innerHTML = wr.slides.map((_, j) => `<i class="${j < wr.i ? "done" : j === wr.i ? "cur" : ""}"><b></b></i>`).join("");
  clearTimeout(wr.t); if (wr.i < wr.slides.length - 1) wr.t = setTimeout(() => wrShow(wr.i + 1), 6000);
}
function wrOpen() { const D = wrappedData(); if (!D) return; wr = { D, slides: wrappedSlides(D), i: 0 }; show("wrapped", true); document.body.style.overflow = "hidden"; wrShow(0); }
function wrClose() { if (wr) clearTimeout(wr.t); wr = null; show("wrapped", false); document.body.style.overflow = ""; }
async function wrCard(D) { // a 1080x1350 image to post anywhere
  const c = document.createElement("canvas"); c.width = 1080; c.height = 1350; const x = c.getContext("2d");
  const g = x.createLinearGradient(0, 0, 1080, 1350); g.addColorStop(0, "#2a0f12"); g.addColorStop(0.5, "#0b0d12"); g.addColorStop(1, "#0e1a33"); x.fillStyle = g; x.fillRect(0, 0, 1080, 1350);
  const glow = (cx, cy, r, col) => { const rg = x.createRadialGradient(cx, cy, 0, cx, cy, r); rg.addColorStop(0, col); rg.addColorStop(1, "transparent"); x.fillStyle = rg; x.fillRect(0, 0, 1080, 1350); };
  glow(200, 220, 600, "rgba(255,90,74,0.35)"); glow(900, 1150, 650, "rgba(122,167,255,0.35)");
  x.fillStyle = "rgba(236,235,230,0.7)"; x.font = "500 34px ui-monospace, Menlo, monospace"; x.fillText("BRAIN WRAPPED · MY WEEK", 90, 150);
  x.font = "160px system-ui, sans-serif"; x.fillText(D.type[0], 90, 400);
  x.fillStyle = "#ecebe6"; x.font = "700 96px system-ui, sans-serif"; x.fillText(D.type[1], 90, 530);
  const rows = [["Peak hour", hh(D.peakH)], ["Best day", D.day ? D.day[0] : "–"], ["Readings", String(D.n)], ["Best score", String(D.best)]];
  if (D.lab) rows.push([`${D.lab.L.name}`, `${D.lab.d > 0 ? "+" : ""}${D.lab.d}`]);
  if (D.own != null) rows.push(["Written by me", `${D.own}%`]);
  rows.slice(0, 6).forEach(([k, v], i) => { const y = 680 + i * 95; x.fillStyle = "rgba(236,235,230,0.65)"; x.font = "400 44px system-ui, sans-serif"; x.fillText(k, 90, y); x.fillStyle = "#ecebe6"; x.font = "600 52px ui-monospace, Menlo, monospace"; x.textAlign = "right"; x.fillText(v, 990, y); x.textAlign = "left"; });
  x.fillStyle = "rgba(236,235,230,0.6)"; x.font = "400 30px system-ui, sans-serif"; x.fillText("Read from how I type. My data stays mine.", 90, 1270);
  return new Promise((r) => c.toBlob(r, "image/png"));
}
$("wr-open")?.addEventListener("click", wrOpen);
$("wr-close")?.addEventListener("click", wrClose);
$("wr-prev")?.addEventListener("click", () => wrShow(wr.i - 1));
$("wr-next")?.addEventListener("click", () => { if (wr.i >= wr.slides.length - 1) return; wrShow(wr.i + 1); });
$("wrapped")?.addEventListener("keydown", (e) => { if (e.key === "Escape") wrClose(); if (e.key === "ArrowRight") wrShow(wr.i + 1); if (e.key === "ArrowLeft") wrShow(wr.i - 1); });
$("wrapped")?.addEventListener("click", async (e) => {
  if (e.target.id !== "wr-share" || !wr) return;
  const blob = await wrCard(wr.D), file = new File([blob], "brain-wrapped.png", { type: "image/png" });
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], text: `My brain type: ${wr.D.type[1]} ${wr.D.type[0]} ${SITE}` }); return; } catch { /* cancelled */ } }
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "brain-wrapped.png"; document.body.appendChild(a); a.click(); a.remove();
  status("Card saved. Post it anywhere.");
});


// ---------- brain check-up ----------
// A slow, careful look at months of typing, not one day. Each measure comes
// from published research. Your recent weeks are compared with your own
// earlier normal, and a change is reported only if it is large, statistically
// clear, and shows up in each of the last two weeks (so one bad week, a cold
// or a hangover cannot raise it). Readings right after alcohol or a bad night
// you tagged are left out. Not a diagnosis, and it says so.
const HC = [
  { k: "hold", name: "Finger timing", unit: "ms", what: "How long each key stays down.", why: "Slower, longer key presses show up with sleep loss and with changes in movement control (Giancardo 2015, 2016).", bad: +1, fmt: (v) => `${Math.round(v)} ms` },
  { k: "holdVar", name: "Finger steadiness", unit: "", what: "How even your key presses are.", why: "Uneven hold times were the clearest typing sign of early Parkinson's in the neuroQWERTY study (Giancardo 2016).", bad: +1, fmt: (v) => v.toFixed(2) },
  { k: "gap", name: "Thinking speed", unit: "ms", what: "Time between keys while you type.", why: "Typing slows with tiredness, low mood and changes in thinking (Zulueta 2018, Van Waes 2017).", bad: +1, fmt: (v) => `${Math.round(v)} ms` },
  { k: "pauses", name: "Hesitation", unit: "/100 keys", what: "Pauses over 1 second, per 100 keys.", why: "More pauses go with harder thinking and with memory problems (Van Waes 2017).", bad: +1, fmt: (v) => v.toFixed(1) },
  { k: "errors", name: "Corrections", unit: "%", what: "Share of keys that were Backspace.", why: "Corrections rise with tiredness and with mood swings (Zulueta 2018).", bad: +1, fmt: (v) => `${(v * 100).toFixed(1)}%` },
  { k: "pvt", name: "Alertness", unit: "ms", what: "Your Astronaut test reaction time.", why: "The NASA PVT is the standard test for tiredness from lost sleep (Basner 2011).", bad: +1, fmt: (v) => `${Math.round(v)} ms` },
  { k: "rmssd", name: "Heart recovery (HRV)", unit: "ms", what: "Heart rate variability from the camera reading.", why: "Lower HRV over weeks goes with stress and poor recovery (Shaffer 2017).", bad: -1, fmt: (v) => `${Math.round(v)} ms` },
];
const HC_FLOOR = { hold: 6, holdVar: 0.04, gap: 12, pauses: 0.6, errors: 0.012, pvt: 15, rmssd: 6 };
const HC_DAY = 86400, HC_RECENT = 14 * HC_DAY, HC_GAP = 14 * HC_DAY;
const HC_BASE_MIN = 10, HC_RECENT_MIN = 6;
const tstat = (a, b) => { const va = std(a) ** 2, vb = std(b) ** 2, se = Math.sqrt(va / Math.max(1, a.length) + vb / Math.max(1, b.length)); return se ? (avg(a) - avg(b)) / se : 0; };
// Points for each measure: [{at (s), v}], from typing rows plus the PVT and heart logs.
function hcSeries(rows, pvt, hr, tags) {
  const skip = (tags || []).filter((t) => t.kind === "alcohol" || t.kind === "badsleep").map((t) => [t.at / 1000, t.at / 1000 + (t.kind === "alcohol" ? 30 : 24) * 3600]);
  const clean = (at) => !skip.some(([a, b]) => at >= a && at <= b);
  const out = {};
  for (const m of HC) out[m.k] = [];
  for (const r of rows) if (clean(r.at)) for (const k of ["hold", "holdVar", "gap", "pauses", "errors"]) { const v = r.x[k]; if (v || k === "errors" || k === "pauses") out[k].push({ at: r.at, v }); }
  for (const p of pvt || []) if (p.med && p.n >= 10 && clean(p.at / 1000)) out.pvt.push({ at: p.at / 1000, v: p.med });
  for (const h of hr || []) if (h.rmssd && h.q !== "poor" && clean(h.at / 1000)) out.rmssd.push({ at: h.at / 1000, v: h.rmssd });
  return out;
}
function hcMeasure(m, pts, now) {
  const recent = pts.filter((p) => p.at > now - HC_RECENT), base = pts.filter((p) => p.at <= now - HC_RECENT - HC_GAP && p.at > now - 365 * HC_DAY); // a 2-week gap, so a change that began a while ago can't hide in "usual"
  const span = base.length ? (Math.max(...base.map((p) => p.at)) - Math.min(...base.map((p) => p.at))) / HC_DAY : 0;
  const r = { m, n: pts.length, nBase: base.length, nRecent: recent.length };
  if (base.length < HC_BASE_MIN || span < 6) { r.state = "learning"; r.need = Math.max(HC_BASE_MIN - base.length, 0); r.needDays = Math.max(0, Math.ceil(7 - span)); return r; }
  if (recent.length < HC_RECENT_MIN) { r.state = "need-recent"; r.need = HC_RECENT_MIN - recent.length; return r; }
  const bv = base.map((p) => p.v), rv = recent.map((p) => p.v), sd = Math.max(std(bv), HC_FLOOR[m.k]);
  const w1 = recent.filter((p) => p.at > now - 7 * HC_DAY).map((p) => p.v), w2 = recent.filter((p) => p.at <= now - 7 * HC_DAY).map((p) => p.v);
  r.base = avg(bv); r.sd = sd; r.now = avg(rv);
  r.d = (r.now - r.base) / sd; r.t = tstat(rv, bv);
  // Each of the two weeks must show the change on its own (size and t-test),
  // so one sick or sleepless week cannot raise it.
  r.dW = [w2, w1].map((w) => (w.length >= 3 ? (avg(w) - r.base) / sd : null));
  // Week test uses your usual spread, not the week's own (3 or 4 points can look
  // falsely tight).
  r.tW = [w2, w1].map((w) => (w.length >= 2 ? ((avg(w) - r.base) / sd) * Math.sqrt(w.length) : 0));
  const worse = m.bad * r.d, same = r.dW.every((x, i) => x !== null && Math.sign(x) === Math.sign(r.d) && Math.abs(x) >= 0.7 && Math.abs(r.tW[i]) >= 3);
  r.state = Math.abs(r.d) >= 0.8 && Math.abs(r.t) >= 3 && same ? (worse > 0 ? "worse" : "better") : "steady";
  return r;
}
function hcAnalyze(rows, pvt, hr, tags, now = Date.now() / 1000) {
  const ser = hcSeries(rows, pvt, hr, tags);
  const res = HC.map((m) => ({ ...hcMeasure(m, ser[m.k], now), pts: ser[m.k] }));
  const ready = res.filter((r) => ["worse", "better", "steady"].includes(r.state));
  const worse = res.filter((r) => r.state === "worse"), better = res.filter((r) => r.state === "better");
  const motor = worse.filter((r) => r.m.k === "hold" || r.m.k === "holdVar").length;
  let level = res.some((r) => r.state === "need-recent") ? "recent" : "learning";
  if (ready.length >= 2) level = worse.length >= 2 || motor === 2 ? "lasting" : worse.length === 1 ? "watch" : "steady";
  return { res, ready, worse, better, level, now };
}
const HC_HEAD = {
  recent: ["⏳", "Knows your normal, needs fresh readings", "Take a few readings this week (or keep the Chrome sensor on) so it can compare now with your normal."],
  learning: ["🧭", "Learning your normal", "It needs about a month of readings to know your normal. Keep taking readings (or use the Chrome sensor so it learns from your everyday typing)."],
  steady: ["✅", "Steady", "Nothing has changed in a lasting way compared with your normal."],
  watch: ["👀", "One thing changed", "One measure has stayed different for two weeks. Usually it's sleep, stress, a cold, a new medicine or a sore hand. It re-checks every week."],
  lasting: ["🩺", "Several things changed", "More than one measure has been different from your normal for two weeks in a row. If it lasts another two weeks, or you've noticed other changes in yourself, it's worth showing this report to a doctor."],
};
function hcChart(r, w = 300, h = 70) {
  const pts = r.pts.filter((p) => p.at > r.now0 - 84 * HC_DAY);
  if (pts.length < 3) return "";
  const t0 = r.now0 - 84 * HC_DAY, wk = [];
  for (let i = 0; i < 12; i++) { const a = t0 + i * 7 * HC_DAY, ws = pts.filter((p) => p.at > a && p.at <= a + 7 * HC_DAY).map((p) => p.v); if (ws.length) wk.push([i, avg(ws)]); }
  const vals = wk.map((x) => x[1]).concat(r.base != null ? [r.base - r.sd, r.base + r.sd] : []);
  const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1;
  const X = (i) => 8 + (i / 11) * (w - 16), Y = (v) => h - 8 - ((v - lo) / span) * (h - 16);
  const band = r.base != null ? `<rect x="0" y="${Y(r.base + r.sd)}" width="${w}" height="${Math.max(1, Y(r.base - r.sd) - Y(r.base + r.sd))}" class="hc-band"/>` : "";
  const line = wk.map(([i, v], j) => `${j ? "L" : "M"}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join("");
  return `<svg viewBox="0 0 ${w} ${h}" class="hc-chart" role="img" aria-label="${esc(r.m.name)}, weekly, last 12 weeks">${band}<path d="${line}" class="hc-line ${r.state}"/>${wk.map(([i, v]) => `<circle cx="${X(i).toFixed(1)}" cy="${Y(v).toFixed(1)}" r="2.6" class="hc-dot ${r.state}"/>`).join("")}</svg>`;
}
function hcChange(r) {
  if (r.state === "learning") return `Learning · ${r.need ? `${r.need} more reading${r.need === 1 ? "" : "s"}` : ""}${r.need && r.needDays ? " and " : ""}${r.needDays ? `${r.needDays} more day${r.needDays === 1 ? "" : "s"}` : ""}`;
  if (r.state === "need-recent") return `Need ${r.need} more reading${r.need === 1 ? "" : "s"} in the last 2 weeks`;
  const pctCh = r.base ? Math.round(((r.now - r.base) / r.base) * 100) : 0;
  const word = r.state === "worse" ? "Changed" : r.state === "better" ? "Better" : "Steady";
  return `${word} · ${r.m.fmt(r.now)} vs your usual ${r.m.fmt(r.base)}${Math.abs(pctCh) >= 1 ? ` (${pctCh > 0 ? "+" : ""}${pctCh}%)` : ""}`;
}
let hcLast = null;
function renderCheckup(rows) {
  if (!$("hc-panel")) return;
  const a = hcAnalyze(rows || [], checkins._pvt, checkins._hr, checkins._tags);
  hcLast = a;
  for (const r of a.res) r.now0 = a.now;
  const [ic, title, text] = HC_HEAD[a.level];
  $("hc-head").innerHTML = `<div class="hc-ic">${ic}</div><div><b>${title}</b><p>${text}</p></div>`;
  $("hc-head").className = `hc-head ${a.level}`;
  if (a.level === "learning") {
    const need = Math.min(...a.res.map((r) => r.need || 0).filter((x) => x > 0), HC_BASE_MIN);
    $("hc-list").innerHTML = `<p class="hint hc-wait">Tracks 7 things: ${a.res.map((r) => esc(r.m.name.toLowerCase())).join(", ")}. About ${need} more readings and a few weeks to go. Each one is from published research.</p>`;
  } else $("hc-list").innerHTML = a.res.map((r) => `<div class="hc-row ${r.state}"><div class="hc-top"><b>${esc(r.m.name)}</b><span class="hc-state">${esc(hcChange(r))}</span></div>${hcChart(r)}<p class="hint">${esc(r.m.what)} ${esc(r.m.why)}</p></div>`).join("");
  $("hc-print-btn").disabled = !a.ready.length;
  $("hc-foot").textContent = a.ready.length ? `Based on ${a.res.reduce((s, r) => s + r.n, 0)} measurements. Readings within a day of alcohol or a bad night you tagged are left out.` : "The report unlocks once at least one measure knows your normal.";
}
function hcReportHtml(a) {
  const d = new Date(a.now * 1000), when = d.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  const [, title, text] = HC_HEAD[a.level];
  const row = (r) => `<tr><td><b>${esc(r.m.name)}</b><br><span class="sm">${esc(r.m.what)}</span></td><td>${r.base != null ? esc(r.m.fmt(r.base)) : "–"}</td><td>${r.now != null ? esc(r.m.fmt(r.now)) : "–"}</td><td>${r.d != null ? (r.d > 0 ? "+" : "") + r.d.toFixed(1) : "–"}</td><td>${esc(r.state === "learning" || r.state === "need-recent" ? "not enough data" : r.state === "worse" ? "changed" : r.state)}</td><td>${r.nBase} / ${r.nRecent}</td></tr><tr class="ch"><td colspan="6">${hcChart(r, 640, 80)}</td></tr>`;
  return `<h1>Brain check-up report</h1>
<p class="sm">Made ${esc(when)} by Brain Data Vault, from the owner's own typing, reaction tests and camera heart readings. The owner chose to share it.</p>
<div class="box"><b>${esc(title)}.</b> ${esc(text)}</div>
<table><thead><tr><th>Measure</th><th>Usual</th><th>Last 2 weeks</th><th>Change (SD)</th><th>Status</th><th>Readings (usual / recent)</th></tr></thead><tbody>${a.res.map(row).join("")}</tbody></table>
<h2>How it is worked out</h2>
<ul class="sm">
<li>"Usual" is the average from 4 weeks to 12 months ago (a 2-week gap keeps a slow change from hiding in it). "Last 2 weeks" is the average since. Change is in units of the person's own normal spread (SD).</li>
<li>A measure is marked changed only if the change is at least 0.8 SD, Welch t ≥ 3, and each of the last two weeks on its own is at least 0.7 SD off in the same direction (z ≥ 3 against the usual spread).</li>
<li>Readings within 30 h of tagged alcohol, or 24 h of a tagged bad night, are excluded.</li>
<li>Typing measures use key timing only. The letters typed are never recorded.</li>
<li>Chart: weekly averages over 12 weeks; the shaded band is the usual ± 1 SD.</li>
</ul>
<h2>Research behind each measure</h2>
<ul class="sm">
<li>Giancardo L, et al. Computer keyboard interaction as an indicator of early Parkinson's disease. <i>Scientific Reports</i> 2016;6:34468.</li>
<li>Giancardo L, et al. Psychomotor impairment detection via finger interactions with a computer keyboard during natural typing. <i>Scientific Reports</i> 2015;5:9678.</li>
<li>Zulueta J, et al. Predicting mood disturbance severity with mobile phone keystroke metadata: a BiAffect digital phenotyping study. <i>J Med Internet Res</i> 2018;20(7):e241.</li>
<li>Van Waes L, Leijten M, Mariën P, Engelborghs S. Typing competencies in Alzheimer's disease: an exploration of copy tasks. <i>Computers in Human Behavior</i> 2017;73:311–319.</li>
<li>Basner M, Dinges DF. Maximizing sensitivity of the psychomotor vigilance test (PVT) to sleep loss. <i>Sleep</i> 2011;34(5):581–591.</li>
<li>Shaffer F, Ginsberg JP. An overview of heart rate variability metrics and norms. <i>Frontiers in Public Health</i> 2017;5:258.</li>
</ul>
<p class="warn"><b>Not a diagnosis.</b> This is a personal wellness record, not a medical device, and it has not been reviewed by the FDA. Typing changes have many everyday causes (sleep, stress, illness, a new keyboard or phone, hand injury, medicines). It can only show that something changed compared with this person's own normal, not why.</p>`;
}
$("hc-print-btn")?.addEventListener("click", () => {
  if (!hcLast || !hcLast.ready.length) return;
  $("hc-print").innerHTML = hcReportHtml(hcLast);
  document.body.classList.add("hc-printing");
  const done = () => { document.body.classList.remove("hc-printing"); $("hc-print").innerHTML = ""; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  setTimeout(() => window.print(), 50);
});

// ---------- think-first writing ----------
// Watches how a piece is written (typed vs pasted, rewrites, leaving the page)
// and never stores what is written. The draft itself stays in this browser,
// encrypted with your data key. On finish it gives a writer type and a receipt
// signed with your vault key, bound to the exact text by its SHA-256 hash.
// Writer types follow a 2026 keystroke study of student writing with ChatGPT
// (Lead Author, Collaborator, Drafter, Vibe Writer; arXiv 2604.07344).
const W = { typed: 0, pasted: 0, pastes: 0, biggestPaste: 0, revisions: 0, leaves: 0, leavesEarly: 0, startAt: null, lastAt: null, active: 0, pasteAfterLeave: 0, leftAt: null, composing: false };
let wOn = false, wResult = null;
const wordsOf = (t) => (t.trim().match(/\S+/g) || []).length;
const wDraftKey = () => `brainvault.draft.v1:${S.cfg.chainId}:${S.address.toLowerCase()}`;
async function wSaveDraft() {
  if (!S.dataKey) return;
  const iv = crypto.getRandomValues(new Uint8Array(12)), body = JSON.stringify({ text: $("w-text").value, W });
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, S.dataKey, new TextEncoder().encode(body)));
  try { localStorage.setItem(wDraftKey(), JSON.stringify({ iv: ethers.encodeBase64(iv), ct: ethers.encodeBase64(ct) })); } catch {}
}
async function wLoadDraft() {
  try {
    const raw = JSON.parse(localStorage.getItem(wDraftKey()) || "null"); if (!raw) return false;
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ethers.decodeBase64(raw.iv) }, S.dataKey, ethers.decodeBase64(raw.ct));
    const d = JSON.parse(new TextDecoder().decode(plain)); $("w-text").value = d.text || ""; Object.assign(W, d.W || {}); return Boolean(d.text);
  } catch { return false; }
}
function wReset() { Object.assign(W, { typed: 0, pasted: 0, pastes: 0, biggestPaste: 0, revisions: 0, leaves: 0, leavesEarly: 0, startAt: null, lastAt: null, active: 0, pasteAfterLeave: 0, leftAt: null }); $("w-text").value = ""; try { localStorage.removeItem(wDraftKey()); } catch {} }
const wShare = () => (W.typed + W.pasted ? W.typed / (W.typed + W.pasted) : 1);
function wTouch() {
  const now = Date.now();
  if (W.startAt == null) W.startAt = now;
  if (W.lastAt != null && now - W.lastAt < 60000) W.active += now - W.lastAt; // count gaps under a minute as working
  W.lastAt = now;
}
function wRenderLive() {
  const t = $("w-text").value, sh = wShare(), tot = W.typed + W.pasted;
  $("w-live").innerHTML = `<span><b>${wordsOf(t)}</b> words</span><span><b>${Math.round(sh * 100)}%</b> typed by you</span><span><b>${W.pastes}</b> paste${W.pastes === 1 ? "" : "s"}</span><span><b>${W.revisions}</b> rewrite${W.revisions === 1 ? "" : "s"}</span><span><b>${Math.round(W.active / 60000)}</b> min writing</span>`
    + `<span class="w-meter" title="typed vs pasted"><i class="typed" style="width:${tot ? sh * 100 : 0}%"></i><i class="pasted" style="width:${tot ? (1 - sh) * 100 : 0}%"></i></span>`;
}
function wNudge(text) { $("w-nudge-text").textContent = text; show("w-nudge", true); clearTimeout(wNudge.t); wNudge.t = setTimeout(() => show("w-nudge", false), 15000); }
const wta = $("w-text");
wta?.addEventListener("beforeinput", (e) => {
  if (!wOn) return;
  const it = e.inputType || "";
  if (it === "insertFromPaste" || it === "insertFromDrop" || it === "insertFromYank") return; // counted in paste/drop
  if (it.startsWith("delete")) { W.revisions++; wTouch(); return; }
  if (it === "insertCompositionText") return; // counted when composition ends
  if (it.startsWith("insert")) { W.typed += (e.data || "\n").length; wTouch(); }
});
wta?.addEventListener("compositionend", (e) => { if (wOn) { W.typed += (e.data || "").length; wTouch(); } });
const wPaste = (n) => {
  if (!n) return;
  W.pasted += n; W.pastes++; W.biggestPaste = Math.max(W.biggestPaste, n); wTouch();
  const fresh = W.leftAt && Date.now() - W.leftAt < 5 * 60000;
  if (fresh) W.pasteAfterLeave += n;
  if (n >= 200 && wordsOf($("w-text").value) < 80) wNudge("Big paste before your own draft. Try writing your first version yourself: people who draft first keep the ideas as their own.");
  else if (n >= 400 && fresh) wNudge(`You came back from another tab with ${n} characters. Fine for quotes and notes. If it's AI text, rewrite it in your own words so you remember it.`);
};
wta?.addEventListener("paste", (e) => { if (wOn) { wPaste((e.clipboardData?.getData("text") || "").length); setTimeout(() => { wRenderLive(); wSaveDraft(); }, 0); } });
wta?.addEventListener("drop", (e) => { if (wOn) wPaste((e.dataTransfer?.getData("text") || "").length); });
wta?.addEventListener("input", () => { if (!wOn) return; wRenderLive(); clearTimeout(wta.t); wta.t = setTimeout(wSaveDraft, 800); });
const wLeave = () => { if (!wOn || !wta.value) return; if (W.leftAt && Date.now() - W.leftAt < 1500) return; W.leaves++; W.leftAt = Date.now(); if (wordsOf(wta.value) < 50) W.leavesEarly++; };
addEventListener("blur", wLeave);
document.addEventListener("visibilitychange", () => { if (document.hidden) wLeave(); });
function writerType() {
  const sh = wShare(), edits = W.revisions / Math.max(1, W.pasted / 5); // rewrites per pasted word
  if (sh >= 0.85) return ["lead", "Lead Author", "You wrote this yourself. The ideas are yours and you'll remember them."];
  if (sh >= 0.6) return ["collab", "Collaborator", "Mostly your own writing, with some pasted parts. A healthy mix."];
  if (sh >= 0.3 || edits >= 0.5) return ["drafter", "Drafter", "A lot was pasted in, then you reworked it. Try writing the first draft yourself next time."];
  return ["vibe", "Vibe Writer", "Most of this was pasted, with few changes of your own. The research says this is when people stop feeling it's theirs and forget what it says."];
}
async function wFinish() {
  const text = $("w-text").value;
  if (wordsOf(text) < 20) return status("Write at least 20 words first.", true);
  wOn = false;
  const [cls, name, line] = writerType();
  const sh = wShare();
  $("w-type").className = "w-type " + cls;
  $("w-type").innerHTML = `<span class="k">Your writer type for this piece</span><strong>${name}</strong><p>${esc(line)}</p><p><b>${Math.round(sh * 100)}%</b> typed by you · ${W.pastes} paste${W.pastes === 1 ? "" : "s"} (biggest ${W.biggestPaste} characters) · ${W.revisions} rewrite${W.revisions === 1 ? "" : "s"} · ${Math.max(1, Math.round(W.active / 60000))} min writing · left the page ${W.leaves} time${W.leaves === 1 ? "" : "s"}</p>`;
  wResult = { text, share: sh, type: name, cls };
  show("w-pad", false); show("w-done", true); show("w-recall", true); show("w-receipt", false);
  status("Done. Answer the recall check to get your receipt.");
}
async function wReceipt(recall) {
  if (!wResult) return;
  const doc = ethers.sha256(ethers.toUtf8Bytes(wResult.text));
  const body = {
    receipt: "Brain Data Vault writing receipt", version: 1,
    writer: S.address, signedAt: new Date().toISOString(), textSha256: doc, words: wordsOf(wResult.text),
    typedByMePercent: Math.round(wResult.share * 100), typedChars: W.typed, pastedChars: W.pasted, pastes: W.pastes,
    biggestPaste: W.biggestPaste, rewrites: W.revisions, minutesWriting: Math.max(1, Math.round(W.active / 60000)),
    spanMinutes: W.startAt ? Math.max(1, Math.round((W.lastAt - W.startAt) / 60000)) : 0, leftPage: W.leaves, writerType: wResult.type,
  };
  const message = JSON.stringify(body);
  const signature = await S.owner.signMessage(message);
  const receipt = JSON.stringify({ ...body, signature }, null, 2);
  $("w-receipt-text").textContent = receipt;
  show("w-recall", false); show("w-receipt", true);
  (checkins._w ||= []).push({ at: Date.now(), share: Math.round(wResult.share * 100), type: wResult.type, words: body.words, minutes: body.minutesWriting, recall });
  if (checkins._w.length > 500) checkins._w.splice(0, checkins._w.length - 500);
  await saveCheckins();
  try { localStorage.removeItem(wDraftKey()); } catch {}
  renderAuthor();
  status(recall === "no" ? "Receipt ready. Tip: if you can't explain it without looking, read it once more and say the main point out loud." : "Receipt ready. It's signed with your vault key.");
}
function renderAuthor() {
  const box = $("w-author"); if (!box) return;
  const ws = checkins._w || [], ext = Object.entries(checkins._ext || {}).sort().slice(-7);
  const extLine = (() => {
    const t = ext.reduce((a, [, x]) => ({ typed: a.typed + x.typed, pasted: a.pasted + x.pasted, pastes: a.pastes + x.pastes, aiTyped: a.aiTyped + x.aiTyped, aiVisits: a.aiVisits + x.aiVisits }), { typed: 0, pasted: 0, pastes: 0, aiTyped: 0, aiVisits: 0 });
    if (t.typed + t.pasted + t.aiTyped < 200) return "";
    const own = Math.round((t.typed / Math.max(1, t.typed + t.pasted)) * 100), prompt = Math.round((t.aiTyped / Math.max(1, t.typed + t.aiTyped)) * 100);
    return `<p><b>Across the web this week</b> (Chrome sensor): ${own}% of what went into your writing was typed by you, ${t.pastes} paste${t.pastes === 1 ? "" : "s"}. ${prompt}% of your typing went into AI chats${t.aiVisits ? ` over ${t.aiVisits} visit${t.aiVisits === 1 ? "" : "s"}` : ""}.${prompt >= 50 ? " You're now typing more to AI than writing yourself." : ""}</p>`;
  })();
  if (!ws.length) { box.innerHTML = extLine ? `<span class="k">You as an author</span>${extLine}` : ""; box.hidden = !extLine; return; }
  const recent = ws.slice(-10), avgShare = Math.round(avg(recent.map((x) => x.share)));
  const counts = {}; for (const x of recent) counts[x.type] = (counts[x.type] || 0) + 1;
  const half = Math.floor(recent.length / 2), drift = recent.length >= 4 ? avg(recent.slice(half).map((x) => x.share)) - avg(recent.slice(0, half).map((x) => x.share)) : 0;
  const recallNo = recent.filter((x) => x.recall === "no").length, vibeNo = recent.filter((x) => x.type === "Vibe Writer" && x.recall !== "yes").length;
  const lines = [`Across your last ${recent.length} piece${recent.length === 1 ? "" : "s"} you typed <b>${avgShare}%</b> yourself. ${Object.entries(counts).map(([k, v]) => `${v} × ${esc(k)}`).join(", ")}.`];
  if (drift <= -15) lines.push(`<b>You're drifting toward AI doing the writing</b> (down ${Math.round(-drift)} points). Next piece: write a messy first draft before opening any AI.`);
  else if (drift >= 15) lines.push(`<b>You're writing more of your own work</b> (up ${Math.round(drift)} points). Keep it up.`);
  if (vibeNo) lines.push(`${vibeNo} time${vibeNo === 1 ? "" : "s"} you mostly pasted and then couldn't fully explain the point. That's the pattern linked to forgetting your own work.`);
  else if (recallNo) lines.push(`${recallNo} time${recallNo === 1 ? "" : "s"} you couldn't explain your point from memory. Reading it out loud once helps.`);
  box.innerHTML = `<span class="k">You as an author</span><p>${lines.join(" ")}</p>${extLine}`;
  box.hidden = false;
}
$("w-start")?.addEventListener("click", async () => {
  wOn = true; show("w-intro", false); show("w-done", false); show("w-pad", true);
  const had = await wLoadDraft(); wRenderLive(); wta.focus();
  status(had ? "Your draft is back. Keep going." : "Write here. Only how you write is measured, never what.");
});
$("w-finish")?.addEventListener("click", wFinish);
$("w-clear")?.addEventListener("click", () => { wReset(); wRenderLive(); wta.focus(); });
$("w-recall")?.addEventListener("click", (e) => { const b = e.target.closest("[data-recall]"); if (b) wReceipt(b.dataset.recall).catch((err) => status(errText(err), true)); });
$("w-copy")?.addEventListener("click", async () => { try { await navigator.clipboard.writeText($("w-receipt-text").textContent); status("Receipt copied."); } catch { status("Select the receipt text and copy it.", true); } });
$("w-download")?.addEventListener("click", () => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([$("w-receipt-text").textContent], { type: "application/json" })); a.download = "writing-receipt.json"; document.body.appendChild(a); a.click(); a.remove(); });
$("w-again")?.addEventListener("click", () => { wReset(); wResult = null; show("w-done", false); show("w-intro", true); });
$("w-show")?.addEventListener("click", () => { if (!wResult) return; wOn = true; show("w-done", false); show("w-pad", true); wRenderLive(); status("Your text is back. Keep editing, then finish again for a new receipt."); });

// ---------- live mode ----------
// Reads your rhythm while you write in the notepad: scores update as you type
// and each stretch of typing is encrypted and saved without a click.
let live = null;
async function startLive() {
  if (live || S.busy || !S.owner) return;
  const ta = $("live-text"), rec = recorder();
  live = { rec, ta, base: await baseline(-1), saved: 0, timer: setInterval(tickLive, 1000) };
  ftStart(ta);
  listen(ta, rec, true);
  ta.value = "";
  show("live-pad", true);
  hideScores();
  drawMessage("Live: start writing below", "--muted"); label("live", "fail");
  status("Live mode is on. Just write; sessions save themselves when you pause.");
  render();
  ta.focus();
}
function stopLive(note) {
  if (!live) return;
  const { rec, ta, timer, saved } = live;
  clearInterval(timer);
  ftStop();
  listen(ta, rec, false);
  const rest = S.owner && !S.busy && !note && rec.keys >= LIVE_MIN_KEYS ? rec.take() : null;
  live = null;
  ta.value = "";
  show("live-pad", false);
  if (!S.owner) return;
  const done = () => {
    if (S.sessions.length) select(S.sessions[S.sessions.length - 1].id);
    else { drawMessage("No readings yet", "--muted"); label("idle", "pending"); render(); }
    if (note) status(note, true); else status(`Live mode stopped. ${saved + (rest ? 1 : 0)} session${saved + (rest ? 1 : 0) === 1 ? "" : "s"} saved.`);
  };
  if (rest) act(() => store(rest)).then(done); else done();
}
function tickLive() {
  if (!live) return;
  ftFlowTick();
  const { rec } = live, n = rec.keys;
  if (n >= MIN_KEYS) {
    const d = rec.peek();
    drawWave(normalize(d.flight)); label("live", "fail");
    const sc = renderScores(d, live.base, `Live reading from your last ${n} keys. `);
    // Nudge at most every 20 minutes when you look tired or stressed.
    if ((sc.fatigue >= 70 || sc.stress >= 70) && performance.now() - (live.nudged ?? -1e9) > 20 * 60000) {
      live.nudged = performance.now();
      renderAdvice(sc, live.base.n < BASELINE_MIN);
      status(`Live mode: ${sc.stress >= 70 ? "your stress is up" : "you're getting tired"}. See the suggestion above, or keep writing.`);
    }
  }
  const quiet = rec.last === null ? 0 : performance.now() - rec.last;
  if (!S.busy && (n >= LIVE_KEYS || (n >= LIVE_MIN_KEYS && quiet > LIVE_PAUSE_MS))) saveLive(rec.take());
}
function saveLive(d) {
  act(async () => {
    try {
      const { id, kept, block } = await store(d);
      if (!live) return;
      live.saved++;
      live.base = await baseline(-1);
      status(kept ? `Live mode: ${sessionName(id)} saved by itself in block ${block}. Keep writing.` : `Live mode: ${sessionName(id)} is on chain, but this browser blocks local storage.`, !kept);
    } catch (err) {
      stopLive(`Live mode stopped: ${errText(err)}`);
    }
  });
}

// ---------- browser sensor (optional extension) ----------
// The extension in extension/ measures typing rhythm on other pages and keeps
// the recordings until this page, unlocked, collects them. What arrives is
// treated as untrusted: it is rebuilt field by field before it is stored.
const sensor = { seen: false, total: 0, paused: false };
const toPage = (type) => window.postMessage({ source: "brainvault-page", type }, location.origin);
const pullSensor = () => { if (S.owner && !S.busy && !live) toPage("pull"); };
function cleanRecording(r) {
  const int = (v, max) => (Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v) : null);
  const list = (xs, max) => (Array.isArray(xs) && xs.length <= 5000 ? xs.map((v) => int(v, max)) : [null]);
  if (!r || typeof r !== "object" || !r.mouse) return null;
  const d = {
    v: 1, kind: "typing", source: "extension", at: int(r.at, Date.now() + 60000),
    keys: int(r.keys, 5000), backspaces: int(r.backspaces, 5000), durationMs: int(r.durationMs, 3600000),
    flight: list(r.flight, 3600000), dwell: list(r.dwell, 60000),
    mouse: { dist: int(r.mouse.dist, 1e9), turns: int(r.mouse.turns, 1e7) },
  };
  const all = [d.at, d.keys, d.backspaces, d.durationMs, d.mouse.dist, d.mouse.turns, ...d.flight, ...d.dwell];
  if (all.includes(null) || d.keys < MIN_KEYS || d.backspaces > d.keys || d.flight.length < MIN_KEYS - 1) return null;
  d.scores = score(d);
  return d;
}
function renderSensor() {
  if (!sensor.seen) $("s-sensor").innerHTML = `<a href="sensor.html">get it free</a>`;
  else $("s-sensor").textContent = (sensor.paused ? "paused" : "on") + (sensor.total > 0 ? ` · ${sensor.total} waiting` : "");
}
window.addEventListener("message", (e) => {
  if (e.source !== window || e.origin !== location.origin || !e.data || e.data.source !== "brainvault-ext" || e.data.type !== "pending") return;
  sensor.seen = true; sensor.total = Number(e.data.total) || 0; sensor.paused = Boolean(e.data.paused);
  renderSensor();
  // Daily writing tallies from other sites (counts only), kept encrypted with your check-ins.
  if (e.data.tallies && typeof e.data.tallies === "object" && S.dataKey) {
    const clean = {}, n = (v) => Math.max(0, Math.min(1e7, Math.round(Number(v) || 0)));
    for (const [day, t] of Object.entries(e.data.tallies).slice(-60)) if (/^\d{4}-\d\d-\d\d$/.test(day) && t) clean[day] = { typed: n(t.typed), pasted: n(t.pasted), pastes: n(t.pastes), aiTyped: n(t.aiTyped), aiVisits: n(t.aiVisits) };
    if (JSON.stringify(clean) !== JSON.stringify(checkins._ext || {})) { checkins._ext = clean; saveCheckins(); renderAuthor(); }
  }
  const items = Array.isArray(e.data.items) ? e.data.items.slice(0, 10) : [];
  if (!items.length || !S.owner || S.busy || live) return;
  act(async () => {
    let saved = 0;
    for (const raw of items) {
      const d = cleanRecording(raw);
      if (d) { await store(d); saved++; }
      toPage("ack"); // stored or unusable: either way the sensor can forget it
      sensor.total = Math.max(0, sensor.total - 1);
      renderSensor();
      if (!S.owner) return;
    }
    if (saved && S.selected == null) select(S.sessions[S.sessions.length - 1].id);
    if (saved) status(`Browser sensor: ${saved} session${saved === 1 ? "" : "s"} from your typing on other pages encrypted and saved.`);
    if (sensor.total > 0) setTimeout(pullSensor, 1000);
  });
});
setInterval(pullSensor, 15000);

// ---------- lock / unlock ----------
function renderLocked() {
  stopCoach(false); if ($("checkin")) show("checkin", false);
  hrStop(); eegStop(); stopPvt(); wrClose(); if ($("wr-open")) $("wr-open").hidden = true; if ($("wx-strip")) { $("wx-strip").innerHTML = ""; $("wx-head").innerHTML = ""; $("wx-plan").innerHTML = ""; $("wx-acc").textContent = ""; } if ($("now-rec")) { $("now-rec").innerHTML = ""; show("now-split", false); $("hr-last").textContent = ""; $("eeg-last").textContent = ""; }
  labPick = null; clearInterval(labTimer); if ($("lab-next")) { show("lab-next", false); show("lab-when", false); $("lab-results").innerHTML = ""; $("lab-recent").innerHTML = ""; }
  if ($("hr-check")) { show("hr-check", false); $("hr-check-msg").textContent = ""; }
  stReset();
  hcLast = null; if ($("hc-list")) { $("hc-list").innerHTML = ""; $("hc-head").innerHTML = ""; $("hc-foot").textContent = ""; }
  if ($("w-pad")) { wOn = false; wResult = null; $("w-text").value = ""; Object.assign(W, { typed: 0, pasted: 0, pastes: 0, biggestPaste: 0, revisions: 0, leaves: 0, leavesEarly: 0, startAt: null, lastAt: null, active: 0, pasteAfterLeave: 0, leftAt: null }); show("w-pad", false); show("w-done", false); show("w-intro", true); }
  const wasLive = live; live = null;
  if (wasLive) { clearInterval(wasLive.timer); listen(wasLive.ta, wasLive.rec, false); wasLive.ta.value = ""; show("live-pad", false); }
  Object.assign(S, { owner: null, address: null, vault: null, dataKey: null, apps: [], sessions: [], events: [], selected: null, tampered: null, busy: false });
  clearTimeout(idle);
  redraw = () => {};
  show("notice", false); show("app", false); show("locked", true);
  const has = !!readKeystore();
  show("f-unlock", has); show("f-create", !has); for (const f of ["f-recover", "f-startover", "f-words"]) if ($(f)) show(f, false);
  if ($("sw-list")) { $("sw-list").innerHTML = ""; $("sw-list").hidden = true; $("sw-msg").textContent = ""; }
  $("locked-title").textContent = has ? "Unlock your vault" : "Create your vault";
  $("unlock-msg").className = "hint";
  $("unlock-msg").textContent = "";
}

// The vault key is a standard 12-word recovery phrase (BIP-39). The words
// rebuild the exact same key, so they restore the vault with a new password,
// on this device or a new one. They are shown once at creation and again
// only after typing the password.
const lockForms = (id) => { for (const f of ["f-unlock", "f-create", "f-recover", "f-startover", "f-words"]) show(f, f === id); $("unlock-msg").textContent = ""; $("unlock-msg").className = "hint"; };
const putWords = (ol, phrase) => { ol.innerHTML = phrase.split(" ").map((w) => `<li>${esc(w)}</li>`).join(""); ol.hidden = false; };
let pendingWallet = null;
$("f-create").addEventListener("submit", async (e) => {
  e.preventDefault();
  const m = $("unlock-msg"), pw = $("create-pw").value;
  const fail = (text) => { m.className = "hint err"; m.textContent = text; };
  if (pw !== $("create-pw2").value) return fail("The two passwords do not match.");
  try {
    const w = ethers.Wallet.createRandom();
    const json = await w.encrypt(pw, (p) => { m.className = "hint"; m.textContent = `Encrypting key… ${Math.round(p * 100)}%`; });
    try { localStorage.setItem(KEYSTORE, json); } catch { throw new Error("This browser blocks local storage, so the key cannot be kept. Use a normal (non-private) window."); }
    $("create-pw").value = $("create-pw2").value = "";
    pendingWallet = w;
    putWords($("words-list"), w.mnemonic.phrase);
    $("words-ok").checked = false; $("words-go").disabled = true;
    lockForms("f-words"); $("locked-title").textContent = "One last thing";
  } catch (err) {
    fail(errText(err));
  }
});
$("words-ok")?.addEventListener("change", () => { $("words-go").disabled = !$("words-ok").checked; });
$("words-copy")?.addEventListener("click", async () => { if (!pendingWallet) return; try { await navigator.clipboard.writeText(pendingWallet.mnemonic.phrase); $("unlock-msg").className = "hint"; $("unlock-msg").textContent = "Copied. Paste them into your password manager, then clear your clipboard."; } catch { $("unlock-msg").textContent = "Copy blocked: write them down instead."; } });
$("words-go")?.addEventListener("click", async () => {
  if (!pendingWallet || !$("words-ok").checked) return;
  const w = pendingWallet; pendingWallet = null; $("words-list").innerHTML = "";
  try { await start(new ethers.Wallet(w.privateKey)); } catch (err) { $("unlock-msg").className = "hint err"; $("unlock-msg").textContent = errText(err); }
});
$("forgot")?.addEventListener("click", () => { $("rec-msg").textContent = ""; $("recover-intro").textContent = "Type the 12 recovery words you saved when you made your vault, in order. Then pick a new password."; lockForms("f-recover"); $("locked-title").textContent = "Forgot your password"; $("rec-words").focus(); });
$("have-vault")?.addEventListener("click", () => { $("rec-msg").textContent = ""; $("recover-intro").textContent = "Moving to a new phone or browser? Type your 12 recovery words to bring your vault here, then pick a password for this device."; lockForms("f-recover"); $("locked-title").textContent = "Restore your vault"; $("rec-words").focus(); });
$("rec-back")?.addEventListener("click", () => renderLocked());
$("start-over")?.addEventListener("click", () => { lockForms("f-startover"); $("locked-title").textContent = "Start over"; });
$("so-no")?.addEventListener("click", () => renderLocked());
$("so-yes")?.addEventListener("click", () => {
  const old = readKeystore();
  if (old) { try { localStorage.setItem(`brainvault.keystore.old.${Date.now()}`, old); localStorage.removeItem(KEYSTORE); } catch {} }
  renderLocked();
  $("unlock-msg").className = "hint"; $("unlock-msg").textContent = "Your old vault is put aside. Make a new one, and save the recovery words this time.";
});
$("f-recover")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const m = $("rec-msg"), fail = (t) => { m.className = "hint err"; m.textContent = t; };
  if (!$("rec-words").value.trim()) return fail("Type your 12 recovery words first. Don't have them? Tap \"Start a new vault\" below.");
  const phrase = $("rec-words").value.toLowerCase().replace(/[^a-z\s]/g, " ").trim().split(/\s+/).join(" ");
  const pw = $("rec-pw").value;
  const n = phrase ? phrase.split(" ").length : 0;
  if (n !== 12 && n !== 24) return fail(`That's ${n} word${n === 1 ? "" : "s"}. You need all 12, in order.`);
  let w;
  try { w = ethers.Wallet.fromPhrase(phrase); } catch { return fail("Those words don't work. Check the spelling and the order."); }
  if (pw.length < 10) return fail("The words are right. Now pick a new password, at least 10 characters.");
  if (pw !== $("rec-pw2").value) return fail("The two new passwords do not match.");
  try {
    const json = await w.encrypt(pw, (p) => { m.className = "hint"; m.textContent = `Locking with your new password… ${Math.round(p * 100)}%`; });
    const old = readKeystore();
    let other = false;
    if (old) { try { other = JSON.parse(old).address?.toLowerCase() !== w.address.slice(2).toLowerCase(); } catch { other = true; } if (other) localStorage.setItem(`brainvault.keystore.old.${Date.now()}`, old); }
    localStorage.setItem(KEYSTORE, json);
    $("rec-words").value = $("rec-pw").value = $("rec-pw2").value = "";
    await start(new ethers.Wallet(w.privateKey));
    status(other ? "Restored the vault those words belong to. The vault that was on this device before is kept aside." : "Vault restored with your new password. Everything's back.");
  } catch (err) { fail(errText(err)); }
});
$("f-showwords")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const m = $("sw-msg");
  try {
    const w = await ethers.Wallet.fromEncryptedJson(readKeystore(), $("sw-pw").value, (p) => { m.textContent = `Checking… ${Math.round(p * 100)}%`; });
    $("sw-pw").value = "";
    if (!w.mnemonic) { m.textContent = "This vault was made before recovery words existed, so it has none. Keep your password safe."; return; }
    putWords($("sw-list"), w.mnemonic.phrase); m.textContent = "Write them down, then close this page section. They hide again when you lock.";
  } catch (err) { m.textContent = /(invalid|incorrect) password/i.test(err.message) ? "Wrong password." : errText(err); }
});

$("f-unlock").addEventListener("submit", async (e) => {
  e.preventDefault();
  const m = $("unlock-msg");
  try {
    const w = await ethers.Wallet.fromEncryptedJson(readKeystore(), $("unlock-pw").value, (p) => { m.className = "hint"; m.textContent = `Decrypting… ${Math.round(p * 100)}%`; });
    $("unlock-pw").value = "";
    m.textContent = "";
    await start(w);
  } catch (err) {
    m.className = "hint err";
    m.textContent = /(invalid|incorrect) password/i.test(err.message) ? "Wrong password." : errText(err);
  }
});

async function start(wallet) {
  S.owner = wallet.connect(S.provider);
  S.address = await S.owner.getAddress();
  S.vault = new ethers.Contract(S.cfg.address, ABI, S.owner);
  const seed = await S.owner.signMessage(SEED_MSG); // deterministic for a local key
  const derive = (tag) => ethers.keccak256(ethers.concat([seed, ethers.toUtf8Bytes(tag)]));
  S.dataKey = await crypto.subtle.importKey("raw", ethers.getBytes(derive("data-key")), "AES-GCM", false, ["encrypt", "decrypt"]);
  S.apps = APPS.map((a) => ({ ...a, wallet: new ethers.Wallet(derive("demo-app:" + a.id), S.provider), granted: false }));
  show("locked", false); show("app", true);
  label("idle", "pending");
  status(HINT);
  await loadCheckins();
  await refresh();
  if (S.sessions.length) {
    const lastS = S.sessions[S.sessions.length - 1];
    select(lastS.id);
    // Show your latest reading right away instead of the encrypted scramble.
    if (lastS.local) { try { await reveal(lastS); label("your last reading", "ok"); status("Welcome back. This is your last reading. Take a new one to see how you are now."); } catch { /* altered copy stays shown as altered */ } }
  } else drawMessage("No readings yet", "--muted");
  bumpIdle();
  renderSensor();
  pullSensor();
  autoFund();
}

function bumpIdle() {
  clearTimeout(idle);
  if (S.owner) idle = setTimeout(renderLocked, IDLE_LOCK_MS);
}
for (const ev of ["pointerdown", "keydown"]) document.addEventListener(ev, bumpIdle, { passive: true });

// ---------- chain state ----------
async function refresh() {
  const v = S.vault, me = S.address, local = readLocal();
  const [count, balance, latest, price, earned, ...grants] = await Promise.all([
    v.sessionCount(me), S.provider.getBalance(me), S.provider.getBlockNumber(), v.price(me), v.credit(me),
    ...S.apps.map((a) => v.canRead(me, a.wallet.address)),
  ]);
  S.apps.forEach((a, i) => { a.granted = grants[i]; });
  S.balance = balance; S.price = price; S.earned = earned;
  const rows = await Promise.all(Array.from({ length: Number(count) }, (_, i) => v.session(me, i)));
  S.sessions = rows.map((r, id) => ({ id, fingerprint: r.fingerprint, storedAt: Number(r.storedAt), local: local[id] || null }));

  S.eventsFrom = Math.max(Number(S.cfg.deployBlock) || 0, latest - LOG_WINDOW);
  const logs = await S.provider.getLogs({ address: S.cfg.address, fromBlock: S.eventsFrom, toBlock: latest, topics: [null, ethers.zeroPadValue(me, 32)] });
  S.events = logs.map((l) => ({ log: l, ev: v.interface.parseLog(l) })).filter((e) => e.ev).reverse();
  render();
  await loadTrend();
}

function render() {
  $("s-owner").textContent = short(S.address, 6); $("s-owner").title = S.address;
  $("s-balance").innerHTML = `${fmtCoin(S.balance, 4)} <small>${esc(NET.symbol)}</small>`;
  $("s-contract").textContent = short(S.cfg.address, 6); $("s-contract").title = S.cfg.address;
  const low = S.balance < FUND_BELOW;
  $("fund").hidden = !low || !NET.local; $("fund").disabled = S.busy;
  show("coins", low && !NET.local && !S.funding);
  $("coins-addr").textContent = S.address;
  $("s-count").textContent = S.sessions.length;
  if ($("pay")) {
    if (document.activeElement !== $("price-in")) $("price-in").value = S.price ? ethers.formatEther(S.price) : "";
    $("earned").textContent = fmtCoin(S.earned, 6);
    $("withdraw").disabled = S.busy || S.earned === 0n;
    $("price-set").disabled = S.busy;
  }

  const sel = S.sessions.find((s) => s.id === S.selected);
  for (const id of ["rec", "dec", "tamper"]) $(id).disabled = S.busy;
  if (!sel || !sel.local) $("dec").disabled = $("tamper").disabled = true;
  if (live) $("rec").disabled = $("dec").disabled = $("tamper").disabled = true;
  $("live").disabled = S.busy && !live;
  $("live").textContent = live ? "Stop live mode" : "Start live mode";
  $("tamper").textContent = sel && S.tampered === sel.id ? "Undo tampering" : "Tamper with local copy";
  const emptyDec = $("empty-dec"); // absent if a cached older page loaded this script
  if (emptyDec) { emptyDec.hidden = $("dec").disabled; emptyDec.textContent = sel ? `Decrypt ${sessionName(sel.id)}` : "Decrypt"; }

  $("apps").innerHTML = S.apps.map((a) => `
    <div class="app-card${a.granted ? " on" : ""}" style="--c:var(${a.color})">
      <span class="app-avatar" aria-hidden="true">${esc(a.name[0])}</span>
      <div class="app-info"><strong>${esc(a.name)}</strong><span>${esc(a.desc)} · <span class="mono">${short(a.wallet.address, 4)}</span></span></div>
      <button type="button" class="switch" role="switch" aria-checked="${a.granted}" aria-label="Allow ${esc(a.name)}" title="${a.granted ? "Revoke" : "Grant"} access" data-toggle="${a.id}" ${S.busy ? "disabled" : ""}><span></span></button>
      <div class="app-foot"><span class="ev ${a.granted ? "ok" : "bad"}">${a.granted ? "Allowed" : "Blocked"}</span>
        <button type="button" class="ghost small" data-request="${a.id}" ${S.busy ? "disabled" : ""}>Request data</button></div>
    </div>`).join("");

  $("sessions").innerHTML = S.sessions.length ? S.sessions.slice().reverse().map((s) => `
    <tr class="pick ${s.id === S.selected ? "sel" : ""}" data-session="${s.id}">
      <td>${sessionName(s.id)}</td><td>${ago(s.storedAt)}</td><td>${short(s.fingerprint, 8)}</td>
      <td>${!s.local ? `<span class="muted">not stored here</span>` : matchesChain(s) ? `<span class="ev ok">Verified</span>` : `<span class="ev bad">Altered</span>`}</td>
    </tr>`).join("") : `<tr><td colspan="4" class="empty">No sessions yet. Record one to write its fingerprint to the chain.</td></tr>`;

  const appName = (addr) => S.apps.find((a) => a.wallet.address === addr)?.name || (addr === S.address ? "you" : short(addr, 4));
  const detail = ({ name, args }) => {
    if (name === "SessionStored") return `${sessionName(Number(args.sessionId))} · ${short(args.fingerprint, 6)}`;
    if (name === "AccessGranted" || name === "AccessRevoked") return esc(appName(args.app));
    if (name === "PriceSet") return `${fmtCoin(args.price, 6)} ${esc(NET.symbol)} per read`;
    if (name === "Withdrawn") return `${fmtCoin(args.amount, 6)} ${esc(NET.symbol)} to you`;
    if (name === "ReadPaid") return `${esc(appName(args.app))} paid ${fmtCoin(args.amount, 6)} ${esc(NET.symbol)}`;
    return `${esc(appName(args.app))} · ${sessionName(Number(args.sessionId))}`;
  };
  $("events-note").textContent = `since block ${S.eventsFrom.toLocaleString("en-US")}`;
  $("events").innerHTML = S.events.length ? S.events.map(({ log, ev }) => `
    <tr><td><span class="ev ${ev.name === "ReadDenied" || ev.name === "AccessRevoked" ? "bad" : ev.name === "SessionStored" || ev.name === "PriceSet" ? "info" : "ok"}">${EVENT_LABEL[ev.name] || ev.name}</span></td>
      <td>${detail(ev)}</td>
      <td>${log.blockNumber.toLocaleString("en-US")}</td>
      <td title="${log.transactionHash}">${short(log.transactionHash, 5)}</td></tr>`).join("")
    : `<tr><td colspan="4" class="empty">Nothing recorded for this account in this range.</td></tr>`;
}

function select(id) {
  const s = S.sessions.find((x) => x.id === id);
  if (!s) return;
  S.selected = id;
  if (!s.local) {
    drawMessage("Encrypted copy is not on this device", "--muted"); label("fingerprint only", "pending");
    status(`${sessionName(id)} was recorded in another browser. The chain has its fingerprint; the data stays where it was recorded.`);
  } else if (matchesChain(s)) {
    drawNoise(cipherOf(s)); label("encrypted", "pending");
    status(`${sessionName(id)}: this scramble is what anyone without your key sees. It matches the fingerprint on chain.`);
  } else {
    drawNoise(cipherOf(s)); label("altered", "fail");
    status(`${sessionName(id)}: the local copy no longer matches the fingerprint on chain, so it has been changed.`, true);
  }
  render();
}

// Run one user action at a time; refresh chain state afterwards.
async function act(fn) {
  if (S.busy || !S.owner) return;
  S.busy = true; render();
  try {
    await fn();
  } catch (err) {
    status(errText(err), true);
  } finally {
    S.busy = false;
    if (S.owner) await refresh().catch((err) => status(errText(err), true));
  }
}
async function mined(txPromise, what) {
  status(`${what}: waiting for the block…`);
  const tx = await txPromise;
  const r = await tx.wait(1, NET.local ? 60000 : 240000); // public test chains can take a while
  if (r.status !== 1) throw new Error(`${what}: included in block ${r.blockNumber} but failed.`);
  return r;
}
const eventIn = (receipt, name) => receipt.logs.map((l) => S.vault.interface.parseLog(l)).find((e) => e && e.name === name);

// ---------- free test coins ----------
// On the public test chain a new vault asks the Drip contract for its first
// coins, using the sponsor key published in vault.public.json. That key is
// public on purpose; the contract limits what it can do. If the drip is
// refused (already used, hourly limit, empty), the faucet steps show instead.
async function autoFund() {
  const d = S.cfg.drip;
  if (NET.local || S.balance >= FUND_BELOW || !d || !ethers.isAddress(d.address) || !/^0x[0-9a-fA-F]{64}$/.test(d.sponsorKey || "")) return;
  S.funding = true;
  const me = S.address;
  await act(async () => {
    const sponsor = new ethers.Wallet(d.sponsorKey, S.provider);
    const drip = new ethers.Contract(d.address, ["function drip(address to)", "error AlreadyFunded()", "error RateLimited()", "error Empty()", "error NotSponsor()"], sponsor);
    for (let attempt = 1; ; attempt++) {
      try {
        // The sponsor's top-up depends on its balance after gas is reserved, which
        // the estimate cannot see, so give it room.
        const gasLimit = (await drip.drip.estimateGas(me)) * 13n / 10n + 60000n;
        await mined(drip.drip(me, { gasLimit }), "Getting your free test coins (about 15 seconds)");
        if (S.address === me) status("Free test coins arrived. You're all set: record a session.");
        return;
      } catch (err) {
        // Two visitors at once can collide on the sponsor's nonce; one retry fixes that.
        const why = err.revert?.name || err.shortMessage || "";
        if (attempt < 2 && !/AlreadyFunded|RateLimited|Empty/.test(why)) { await new Promise((r) => setTimeout(r, 4000)); continue; }
        if (S.address === me) status(/RateLimited/.test(why) ? "Lots of new vaults this hour, so the free coins are paused. Use the faucet steps above, or try again later."
          : /Empty/.test(why) ? "The free-coin pot is empty right now. Use the faucet steps above."
          : "Couldn't get free coins automatically. Use the faucet steps above.", true);
        return;
      }
    }
  }).finally(() => { S.funding = false; if (S.owner) render(); });
}

// ---------- actions ----------
// Encrypts a recording, writes its fingerprint to the chain and keeps the
// ciphertext in this browser.
async function store(data, onCipher = () => {}) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, S.dataKey, new TextEncoder().encode(JSON.stringify(data))));
  onCipher(cipher);
  const r = await mined(S.vault.storeSession(ethers.sha256(cipher)), "Writing the fingerprint");
  const id = Number(eventIn(r, "SessionStored").args.sessionId);
  const kept = writeLocal(id, iv, cipher);
  await refresh();
  return { id, kept, block: r.blockNumber };
}
$("rec").addEventListener("click", () => act(async () => {
  label("recording", "fail");
  drawMessage("Start typing below", "--muted");
  status(`Type anything for ${CAPTURE_MS / 1000} seconds. The clock starts on your first key.`);
  const data = await capture();
  if (!data || data.tooShort) {
    if (S.selected != null) select(S.selected);
    else { drawMessage("No readings yet", "--muted"); label("idle", "pending"); }
    return status(data ? `Too short to read: type at least ${MIN_KEYS} keys.` : "Recording cancelled. Nothing was saved.", Boolean(data));
  }
  const { id, kept, block } = await store(data, (cipher) => { drawNoise(cipher); label("encrypted", "pending"); });
  select(id);
  const saved = S.sessions.find((x) => x.id === id);
  if (kept && saved?.local) { try { await reveal(saved); label("your reading", "ok"); } catch { /* shown as altered by select */ } }
  askCheckin(id);
  linkAfter(id);
  status(kept ? `Saved and encrypted on this device. Your reading is above.`
    : `${sessionName(id)} is on chain in block ${block}, but this browser blocks local storage, so the encrypted copy was not kept.`, !kept);
}));

$("dec").addEventListener("click", async () => {
  const s = S.sessions.find((x) => x.id === S.selected);
  if (!s || !s.local) return;
  try {
    await reveal(s); label("decrypted by owner", "ok");
    status(`${sessionName(s.id)} decrypted with your key. Nothing was sent anywhere.`);
  } catch {
    drawMessage("Decryption refused: data was altered", "--bad"); label("altered", "fail");
    status("AES-GCM rejects ciphertext that has been changed, so altered data cannot be passed off as real.", true);
  }
});

$("empty-dec")?.addEventListener("click", () => $("dec").click());

$("tamper").addEventListener("click", () => {
  if (S.selected == null) return;
  S.tampered = S.tampered === S.selected ? null : S.selected;
  select(S.selected);
  loadTrend(); // an altered copy drops out of the trend
});

$("lock").addEventListener("click", renderLocked);
// Share the public site, never a local address.
$("report-copy")?.addEventListener("click", async () => {
  const b = $("report-copy");
  try { await navigator.clipboard.writeText(reportText); b.textContent = "Copied"; } catch { b.textContent = "Copy failed"; }
  setTimeout(() => (b.textContent = "Copy report"), 2000);
});
$("share").addEventListener("click", async () => {
  const b = $("share"), data = { title: "Brain Data Vault", text: "Your keyboard is a brain scanner. Type for under a minute and see your focus, fatigue and stress.", url: SITE };
  try {
    if (navigator.share) await navigator.share(data);
    else { await navigator.clipboard.writeText(SITE); b.textContent = "Link copied"; setTimeout(() => (b.textContent = "Share"), 2000); }
  } catch (err) { if (err.name !== "AbortError") { b.textContent = "Copy failed"; setTimeout(() => (b.textContent = "Share"), 2000); } }
});
$("coins-copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(S.address); $("coins-copy").textContent = "Copied"; }
  catch { $("coins-copy").textContent = "Select and copy it"; }
});
// While the vault waits for test coins, look for them without a reload.
setInterval(() => { if (S.owner && !S.busy && !live && !NET.local && S.balance < FUND_BELOW) refresh().catch(() => {}); }, 8000);
$("live").addEventListener("click", () => (live ? stopLive() : startLive()));

// Local dev chains (anvil, hardhat) can set a balance directly; real chains cannot.
$("fund").addEventListener("click", () => act(async () => {
  try {
    await S.provider.send("anvil_setBalance", [S.address, ethers.toQuantity(ethers.parseEther("10"))]);
    await S.provider.send("evm_mine", []); // so the new balance shows without waiting for the next block
    status(`Added 10 test ${NET.symbol}.`);
  } catch {
    status(`This chain has no test-coin shortcut. Send some ${NET.symbol} to ${S.address} to pay for transactions.`, true);
  }
}));

$("sessions").addEventListener("click", (e) => {
  const row = e.target.closest("[data-session]");
  if (row && !live) { if (S.tampered !== Number(row.dataset.session)) S.tampered = null; select(Number(row.dataset.session)); }
});

$("apps").addEventListener("click", (e) => {
  const el = e.target.closest("[data-toggle], [data-request]");
  if (!el) return;
  const { toggle, request } = el.dataset;
  const app = S.apps.find((a) => a.id === (toggle || request));
  if (!app) return;
  if (toggle) act(async () => {
    const r = await mined(app.granted ? S.vault.revoke(app.wallet.address) : S.vault.grant(app.wallet.address), `${app.granted ? "Revoking" : "Granting"} ${app.name}`);
    status(`${app.name} ${app.granted ? "revoked" : "granted"} in block ${r.blockNumber}.`);
  });
  else act(() => requestRead(app));
});

async function requestRead(app) {
  const s = S.sessions.find((x) => x.id === S.selected);
  if (!s) return status("Select a session first.", true);
  // Like a real app, it checks first and only pays when it is allowed to read.
  const pay = (await S.vault.canRead(S.address, app.wallet.address)) ? await S.vault.price(S.address) : 0n;
  if ((await S.provider.getBalance(app.wallet.address)) < APP_MIN + pay) {
    const send = APP_FLOAT + pay;
    const need = send + APP_MIN / 4n; // plus this transfer's own fee
    if (S.balance < need) throw new Error(`Not enough test coins: sending ${app.name} its fees${pay ? " and your price" : ""} takes about ${fmtCoin(need, 6)} ${NET.symbol}, and you have ${fmtCoin(S.balance, 6)}.`);
    await mined(S.owner.sendTransaction({ to: app.wallet.address, value: send }), `Sending ${app.name} ${fmtCoin(send, 6)} ${NET.symbol} for fees${pay ? " and your price" : ""}`);
  }
  const r = await mined(S.vault.connect(app.wallet).requestRead(S.address, s.id, { value: pay }), `${app.name} is asking the contract${pay ? ` and paying ${fmtCoin(pay, 6)} ${NET.symbol}` : ""}`);
  const paid = pay ? ` and paid you ${fmtCoin(pay, 6)} ${NET.symbol}` : "";
  if (!eventIn(r, "ReadAllowed")) {
    drawMessage(`ACCESS DENIED: ${app.name}`, "--bad"); label("denied", "fail");
    return status(`The contract denied ${app.name} in block ${r.blockNumber}. The attempt is on chain.`);
  }
  if (!s.local) {
    drawMessage("Allowed, but the data is not on this device", "--muted"); label("allowed", "ok");
    return status(`The contract allowed ${app.name} in block ${r.blockNumber}${paid}.`);
  }
  try {
    await reveal(s); label(`shared with ${app.name}`, "ok");
    status(`The contract allowed ${app.name} to read ${sessionName(s.id)} in block ${r.blockNumber}${paid}.`);
  } catch {
    drawMessage("Allowed, but the local copy was altered", "--bad"); label("altered", "fail");
    status(`The contract allowed ${app.name}, but the local copy fails its integrity check.`, true);
  }
}

// ---------- price and earnings ----------
$("pay")?.addEventListener("submit", (e) => {
  e.preventDefault();
  let wei;
  try { wei = ethers.parseEther(($("price-in").value || "0").trim()); } catch { return status("Enter a price like 0.0001.", true); }
  if (wei < 0n) return status("The price cannot be negative.", true);
  act(async () => {
    const r = await mined(S.vault.setPrice(wei), "Setting your price");
    status(wei ? `Apps now pay ${fmtCoin(wei, 6)} ${NET.symbol} per read (block ${r.blockNumber}). Only apps you allow can pay and read.` : `Reads are free again (block ${r.blockNumber}).`);
  });
});
$("withdraw")?.addEventListener("click", () => act(async () => {
  const amount = S.earned;
  const r = await mined(S.vault.withdraw(), "Withdrawing your earnings");
  status(`${fmtCoin(amount, 6)} ${NET.symbol} moved to your vault account in block ${r.blockNumber}.`);
}));

// ---------- boot ----------
new ResizeObserver(() => { if (!S.busy) redraw(); }).observe($("cv"));
new ResizeObserver(() => { if (S.owner) drawTrend(); }).observe($("trend-panel"));

(async function boot() {
  // The local page reads the address deploy.sh wrote; the public site reads the
  // committed public test chain settings.
  let cfg = null;
  try { const r = await fetch(LOCAL_PAGE ? "vault.config.json" : "vault.public.json", { cache: "no-store" }); if (r.ok) cfg = await r.json(); } catch { /* not deployed */ }
  if (!cfg || !ethers.isAddress(cfg.address)) return notice(LOCAL_PAGE
    ? `The vault contract is not deployed yet. Run <span class="mono">make chain</span>, then <span class="mono">make deploy</span>, then reload.`
    : `The vault is not live yet. Its contract is still being put on the public test chain. Check back soon.`);
  const local = Number(cfg.chainId) === 31337;
  NET = { ...NET, local, chainId: Number(cfg.chainId), evmRpc: cfg.rpc || NET.evmRpc, name: cfg.name || NET.name, symbol: cfg.symbol || NET.symbol };
  if (!local) {
    LOG_WINDOW = Number(cfg.logWindow) || LOG_WINDOW;
    if (/^https:\/\//.test(cfg.faucet || "")) $("coins-faucet").href = cfg.faucet;
  }
  S.provider = new ethers.JsonRpcProvider(NET.evmRpc, NET.chainId, { staticNetwork: true, pollingInterval: local ? 500 : 4000 });
  const fix = local ? ` Start it with <span class="mono">make chain</span>, run <span class="mono">make deploy</span>, then reload.` : ` Try again in a minute.`;
  let chainId;
  try { chainId = Number(await S.provider.send("eth_chainId", [])); }
  catch {
    setConn(false);
    if (!navigator.onLine) { addEventListener("online", () => location.reload(), { once: true }); return notice("You're offline. Your data is safe on this device. Connect to the internet and this page will reload by itself."); }
    return notice(`Cannot reach the chain at <span class="mono">${esc(NET.evmRpc)}</span>.${fix}`);
  }
  if (chainId !== NET.chainId) { setConn(false); return notice(`The chain at <span class="mono">${esc(NET.evmRpc)}</span> is chain ${chainId}, but the vault was deployed to chain ${esc(NET.chainId)}.`); }
  setConn(true);
  if (!local) {
    // Public test chains are nearly idle, yet ethers would offer a 1 gwei tip and
    // reserve far more test coins per transaction than a new vault holds. Offer a
    // small tip over the current base fee instead; twice the base fee still
    // covers several blocks of fee rises.
    S.provider.getFeeData = async () => {
      const base = (await S.provider.getBlock("latest"))?.baseFeePerGas ?? 0n, tip = 10000000n; // 0.01 gwei
      return new ethers.FeeData(null, base * 2n + tip, tip);
    };
    // Size the amounts from that fee. A save reserves about 300k gas, an app's
    // read about 150k; each costs well under half of what it reserves. Ask for coins only below what the free drip gives, so a
    // freshly funded vault never sees the faucet box.
    const fee = (await S.provider.getFeeData().catch(() => ({}))).maxFeePerGas ?? 0n;
    const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
    const drip = ethers.parseEther("0.002"); // Drip.AMOUNT
    FUND_BELOW = clamp(fee * 300000n * 2n, ethers.parseEther("0.0002"), drip * 9n / 10n);
    APP_MIN = clamp(fee * 150000n, ethers.parseEther("0.00002"), drip / 4n);
    APP_FLOAT = APP_MIN; // enough to reserve one read; the unspent part carries over
  }
  if ((await S.provider.getCode(cfg.address)) === "0x") return notice(`No contract at <span class="mono">${esc(cfg.address)}</span>.${local ? " The chain was probably restarted. Run <span class=\"mono\">make deploy</span>, then reload." : ""}`);
  S.cfg = cfg;
  renderLocked();
})();
