// Steady Hands: the scoring core, shared by the page script and the background
// worker. It learns how you normally point and click, and spots shakier days.
// Per click it measures (positions only, never what you clicked):
//  - corrections: direction reversals of the pointer close to where you clicked
//    (small corrective sub-movements; PointAssist, Hurst et al., found these
//    separate adults with pointing trouble);
//  - near misses: a click on nothing, then a click on a button or link right
//    next to it within 1.5 seconds.
// A day is "shaky" when your recent clicks are clearly above your own normal.
(function (root) {
  "use strict";
  const NEAR = 80;          // px around the click point that count as "homing in"
  const WINDOW_MS = 1200;   // pointer samples this long before the click
  const RECENT = 40;        // clicks that make up "right now"
  const BASE_DAYS = 14, BASE_MIN = 150, BASE_DAYS_MIN = 3;
  const day = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

  // samples: [[t, x, y], ...] oldest first; (cx, cy, ct): the click.
  function corrections(samples, cx, cy, ct) {
    let n = 0, pdx = 0, pdy = 0, lx = null, ly = null;
    for (const [t, x, y] of samples) {
      if (ct - t > WINDOW_MS || Math.hypot(x - cx, y - cy) > NEAR) { lx = null; pdx = pdy = 0; continue; } // left the area: start over
      if (lx !== null) {
        const dx = x - lx, dy = y - ly;
        if (Math.hypot(dx, dy) < 1.5) continue; // ignore sensor noise
        if (dx * pdx + dy * pdy < 0) n++;
        pdx = dx; pdy = dy;
      }
      lx = x; ly = y;
    }
    return Math.min(n, 12);
  }
  const clickScore = (corr, nearMiss) => corr + (nearMiss ? 3 : 0);

  const fresh = () => ({ days: {}, recent: [], on: false, helped: {} });
  // Adds one click score; returns the updated state.
  function addClick(st, s, now) {
    st = Object.assign(fresh(), st || {});
    const k = day(now), d = st.days[k] || { n: 0, sum: 0, sq: 0 };
    d.n++; d.sum += s; d.sq += s * s; st.days[k] = d;
    st.recent = (st.recent || []).concat([s]).slice(-RECENT);
    for (const key of Object.keys(st.days).sort().slice(0, -60)) delete st.days[key];
    st.on = decide(st, now).shaky;
    return st;
  }
  // Your normal: clicks from the 14 days before today.
  function baseline(st, now) {
    const today = day(now), cut = day(now - BASE_DAYS * 86400000);
    let n = 0, sum = 0, sq = 0, days = 0;
    for (const [k, d] of Object.entries(st.days || {})) if (k < today && k >= cut && d.n) { n += d.n; sum += d.sum; sq += d.sq; days++; }
    if (n < BASE_MIN || days < BASE_DAYS_MIN) return { ready: false, n, days };
    const mean = sum / n, sd = Math.sqrt(Math.max(0, sq / n - mean * mean));
    return { ready: true, n, days, mean, sd };
  }
  function decide(st, now) {
    const b = baseline(st, now), r = st.recent || [];
    if (!b.ready || r.length < RECENT) return { shaky: false, ready: b.ready, base: b, recent: r.length };
    const m = r.reduce((a, x) => a + x, 0) / r.length;
    // Clearly above normal: by at least 0.6 corrections a click, and 3 standard errors.
    const shaky = m - b.mean >= Math.max(0.6, 3 * b.sd / Math.sqrt(r.length));
    return { shaky, ready: true, base: b, recent: r.length, now: m };
  }
  // mode: "auto" (help on shaky days), "on" or "off"; kept in its own storage key.
  const helpOn = (st, mode) => mode === "on" || (mode !== "off" && Boolean(st && st.on));
  root.SteadyCore = { corrections, clickScore, addClick, baseline, decide, helpOn, fresh, day, RECENT, BASE_MIN };
})(typeof globalThis !== "undefined" ? globalThis : this);
