// Shared by both pages. Talks to Supabase over plain fetch, so there is no SDK or build step.
const C = window.CONFIG;
const token = () => { try { return sessionStorage.getItem('odour_token') || ''; } catch { return ''; } };
// With DEMO_DATA on there is no database: answers come from a saved simulated snapshot, moved to the present.
let demo = null;
function loadDemo() {
  return demo || (demo = new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'demo-data.js'; s.onload = () => ok(window.DEMO_SNAPSHOT); s.onerror = no; document.head.append(s); }));
}
async function demoRpc(fn, a) {
  const D = await loadDemo(), shift = Date.now() - new Date(D.at).getTime();
  const near = () => { const d = a.p_days || Math.round((new Date(a.p_to) - new Date(a.p_from)) / 864e5); return `${a.p_location ?? null}|${[7, 30, 90].reduce((x, y) => Math.abs(y - d) < Math.abs(x - d) ? y : x)}`; };
  const pick = { get_status: () => D.status, get_trend: () => D.trend[a.p_location] || [], get_hourly: () => D.hourly[near()], get_summary: () => D.summary[near()],
    get_events: () => D.events[near()].slice(0, a.p_limit || 100), admin_overview: () => D.overview, admin_calibration: () => D.calibration, admin_reliability: () => D.reliability, admin_readings: () => [] }[fn];
  if (!pick) throw new Error('Changes are not saved in this demonstration.');
  const move = v => typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(new Date(v).getTime() + shift).toISOString()
    : Array.isArray(v) ? v.map(move) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, move(x)])) : v;
  return move(pick());
}
async function rpc(fn, args = {}, auth = false) {
  if (C.DEMO_DATA) return demoRpc(fn, args);
  const res = await fetch(`${C.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: C.SUPABASE_KEY,
      Authorization: 'Bearer ' + (auth && token() ? token() : C.SUPABASE_KEY) },
    body: JSON.stringify(args),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) { const e = new Error(body?.message || 'Request failed'); e.status = res.status; throw e; }
  return body;
}
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TZ = 'Asia/Kuala_Lumpur';
const fmtTime = t => t ? new Date(t).toLocaleTimeString('en-MY', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ }) : '–';
const fmtDate = t => t ? new Date(t).toLocaleDateString('en-MY', { day: 'numeric', month: 'short', timeZone: TZ }) : '–';
const LEVELS = ['Normal', 'Noticeable', 'Strong'];
const LOGO = `<img class="logo l" src="assets/logo-light-mark.png" alt="Smart Odour"><img class="logo d" src="assets/logo-dark-mark.png" alt="Smart Odour">`;
// Light and dark. Follows the device until the visitor chooses.
function themeNow() { const t = document.documentElement.dataset.theme; return t || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); }
function themeButton(el) {
  const label = () => { el.textContent = themeNow() === 'dark' ? 'Light mode' : 'Dark mode'; };
  // Pin the current look first, so "auto" never flips the logo on its own after this.
  document.documentElement.dataset.theme = themeNow();
  label();
  el.onclick = () => { const n = themeNow() === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = n; try { localStorage.setItem('odour_theme', n); } catch {} label(); };
}
const hourLabel = h => String(h).padStart(2, '0') + ':00';
const klHour = d => Number(new Date(d).toLocaleString('en-GB', { hour: '2-digit', hour12: false, timeZone: TZ })) % 24;

// Hour-of-day bars: minutes of noticeable and strong odour, stacked.
function hoursChart(el, rows) {
  const total = rows.reduce((n, r) => n + Number(r.noticeable_min) + Number(r.strong_min), 0);
  if (!total) { el.innerHTML = '<div class="empty">No odour recorded in this period.</div>'; return; }
  const W = 720, H = 170, B = 20, T = 6, max = Math.max(...rows.map(r => Number(r.noticeable_min) + Number(r.strong_min)));
  const bw = W / 24, y = v => (v / max) * (H - B - T);
  let s = `<svg class="hours" viewBox="0 0 ${W} ${H}" role="img" aria-label="Minutes of odour for each hour of the day">`;
  [[0, 7], [19, 24]].forEach(([a, b]) => { s += `<rect x="${a * bw}" y="0" width="${(b - a) * bw}" height="${H - B}" fill="var(--night)" opacity=".5"/>`; });
  rows.forEach(r => {
    const x = r.hour * bw + 3, w = bw - 6, n = y(Number(r.noticeable_min)), st = y(Number(r.strong_min));
    s += `<g><title>${hourLabel(r.hour)}: ${r.noticeable_min} min noticeable, ${r.strong_min} min strong</title>`;
    s += `<rect x="${x}" y="${H - B - n}" width="${w}" height="${n}" fill="var(--noticeable)"/><rect x="${x}" y="${H - B - n - st}" width="${w}" height="${st}" fill="var(--strong)"/></g>`;
    if (r.hour % 3 === 0) s += `<text x="${r.hour * bw + bw / 2}" y="${H - 5}" text-anchor="middle" font-size="12" fill="var(--soft)">${String(r.hour).padStart(2, '0')}</text>`;
  });
  el.innerHTML = s + '</svg>';
}

// Lines over time (or over sample number) on one shared axis. series: [{ name, points: [[x, y], ...] }], x in ms or a count.
// Each sensor keeps its colour whichever page it is on. Point at the chart to read every value at that moment.
function lineChart(el, series, { x: [x0, x1], gap = Infinity, unit = '', digits = 2, time = true, label = '', marks = [], cap = Infinity }) {
  const all = series.flatMap(s => s.points.map(p => p[1]));
  if (!all.length) { el.innerHTML = '<div class="empty">No readings in this period.</div>'; return; }
  const W = Math.max(300, el.clientWidth || 720), H = W < 520 ? 230 : 290, L = 48, R = 12, T = marks.length ? 26 : 12, B = 28;
  let lo = Math.min(...all), hi = Math.min(Math.max(...all), cap); lo = Math.min(lo, hi); const pad = (hi - lo || Math.abs(hi) * .1 || 1) * .08; lo -= pad; hi += pad;
  const raw = (hi - lo) / 6, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map(k => k * mag).find(k => k >= raw);
  const dp = Math.max(0, -Math.floor(Math.log10(step)) + (step / mag === 2.5 ? 1 : 0)), X = v => L + (v - x0) / (x1 - x0) * (W - L - R), Y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="${esc(label)}"><clipPath id="lcclip"><rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}"/></clipPath>`;
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) s += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--rule)"/><text x="${L - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="12" fill="var(--soft)">${v.toFixed(dp)}</text>`;
  const n = W < 520 ? 3 : 6, multi = x1 - x0 > 1.5 * 864e5;
  for (let k = 0; k <= n; k++) { const v = x0 + (x1 - x0) * k / n; s += `<text x="${X(v)}" y="${H - 8}" text-anchor="${k === 0 ? 'start' : k === n ? 'end' : 'middle'}" font-size="12" fill="var(--soft)">${time ? (multi ? fmtDate(v) : fmtTime(v)) : Math.round(v)}</text>`; }
  marks.forEach(m => { s += `<line x1="${X(m.x)}" x2="${X(m.x)}" y1="${T - 8}" y2="${H - B}" stroke="var(--soft)" stroke-dasharray="3 4"/><text x="${X(m.x) + 5}" y="${T - 10}" font-size="12" fill="var(--soft)">${esc(m.text)}</text>`; });
  series.forEach((q, i) => {
    let d = '', last = null;
    q.points.forEach(p => { d += `${last == null || p[0] - last > gap ? 'M' : 'L'}${X(p[0]).toFixed(1)} ${Y(p[1]).toFixed(1)}`; last = p[0]; });
    s += `<path d="${d}" clip-path="url(#lcclip)" fill="none" stroke="var(--c${i + 1})" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  });
  el.innerHTML = `<div class="legend">${series.map((q, i) => `<span><i style="background:var(--c${i + 1})"></i>${esc(q.name)}</span>`).join('')}</div><div class="lc">${s}<line class="cross" y1="${T}" y2="${H - B}" stroke="var(--soft)" visibility="hidden"/></svg><div class="tip" hidden></div></div>`;
  const box = el.querySelector('.lc'), cross = el.querySelector('.cross'), tip = el.querySelector('.tip'), base = series.reduce((a, b) => b.points.length > a.points.length ? b : a).points;
  box.onpointermove = e => {
    const r = box.getBoundingClientRect(), at = x0 + ((e.clientX - r.left) / r.width * W - L) / (W - L - R) * (x1 - x0);
    const near = base.reduce((a, b) => Math.abs(b[0] - at) < Math.abs(a[0] - at) ? b : a)[0], px = X(near) / W * r.width;
    cross.setAttribute('x1', X(near)); cross.setAttribute('x2', X(near)); cross.setAttribute('visibility', 'visible');
    tip.hidden = false;
    tip.innerHTML = `<b>${time ? `${fmtDate(near)} ${fmtTime(near)}` : `Sample ${near}`}</b>` + series.map((q, i) => { const p = q.points.find(z => z[0] === near); return p ? `<span><i style="background:var(--c${i + 1})"></i>${esc(q.name)} <em>${p[1].toFixed(digits)}${unit}</em></span>` : ''; }).join('');
    tip.style.left = Math.min(Math.max(0, px + 12), r.width - tip.offsetWidth) + 'px';
    if (px + 12 + tip.offsetWidth > r.width) tip.style.left = Math.max(0, px - tip.offsetWidth - 12) + 'px';
  };
  box.onpointerleave = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); };
}
