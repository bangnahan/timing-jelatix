/* Aplikasi timing lomba ala parkrun.
 * Semua data dicatat dulu di HP (localStorage), lalu dikirim ke server saat ada sinyal.
 * Posisi ke-N dari tap finish dipasangkan dengan scan bib ke-N.
 */
'use strict';

// ---------- Penyimpanan lokal ----------
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};
function uid() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
}

const S = {
  device: LS.get('rt_device', null) || (() => { const d = 'hp-' + uid().slice(0, 8); LS.set('rt_device', d); return d; })(),
  pin: LS.get('rt_pin', ''),
  db: LS.get('rt_db', { recs: {}, dirty: {} }),   // recs: id -> record (tap/scan/gun), dirty: id -> true
  participants: LS.get('rt_participants', []),
  eventName: LS.get('rt_event', 'Timing Lomba'),
  clockSamples: LS.get('rt_clock', []),            // [{offset, rtt, at}]
  online: null, lastSync: LS.get('rt_lastsync', 0), pinBad: false, syncing: false,
  corrMode: false, catFilter: '',
};
let pmap = {}, tmap = {};

function saveDb() { LS.set('rt_db', S.db); }
window.addEventListener('storage', (e) => {          // tab lain di HP yang sama mengubah data
  if (e.key === 'rt_db') { S.db = LS.get('rt_db', S.db); render(); }
});

// ---------- Jam (disamakan dengan jam server) ----------
function clockOffset() {
  if (!S.clockSamples.length) return 0;
  return S.clockSamples.reduce((b, s) => (s.rtt < b.rtt ? s : b)).offset;   // sampel dengan jeda tercepat
}
function clockKnown() { return S.clockSamples.length > 0; }
function t() { return Date.now() + clockOffset(); }
function addClockSample(serverTime, t0, t1) {
  const rtt = t1 - t0;
  if (rtt > 5000) return;
  S.clockSamples.push({ offset: Math.round(serverTime - (t0 + t1) / 2), rtt, at: t1 });
  S.clockSamples = S.clockSamples.slice(-12);
  LS.set('rt_clock', S.clockSamples);
}

// ---------- Data ----------
const normTicket = (x) => String(x == null ? '' : x).trim().toUpperCase();
const normBib = (b) => String(b == null ? '' : b).trim().toUpperCase().replace(/^0+(?=\w)/, '');
function setParticipants(list) {
  S.participants = list || [];
  LS.set('rt_participants', S.participants);
  pmap = {}; tmap = {};
  for (const p of S.participants) {
    pmap[normBib(p.bib)] = p;
    if (p.ticket) tmap[normTicket(p.ticket)] = p;
  }
}
setParticipants(S.participants);

function putRec(r) {
  r.updated_at = Math.max(t(), (S.db.recs[r.id] && S.db.recs[r.id].updated_at + 1) || 0);
  S.db.recs[r.id] = r;
  S.db.dirty[r.id] = true;
  saveDb();
  scheduleSync(300);
}
function gunTs() { const g = S.db.recs.gun; return g && !g.deleted && g.ts ? g.ts : null; }
function taps() {
  return Object.values(S.db.recs).filter((r) => r.kind === 'tap' && !r.deleted)
    .sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
}
function scans() {
  return Object.values(S.db.recs).filter((r) => r.kind === 'scan' && !r.deleted)
    .sort((a, b) => a.seq - b.seq || a.ts - b.ts || (a.id < b.id ? -1 : 1));
}
function addTap(ts) {
  const r = { kind: 'tap', id: uid(), device: S.device, ts: ts || t(), deleted: 0 };
  putRec(r);
  return r;
}
function addScan(bib, seq) {
  const now = t();
  const r = { kind: 'scan', id: uid(), device: S.device, bib: String(bib).trim().slice(0, 64), ts: now, seq: seq == null ? now : seq, deleted: 0 };
  putRec(r);
  return r;
}
function delRec(id) { const r = S.db.recs[id]; if (r) putRec(Object.assign({}, r, { deleted: 1 })); }
function setGun(ts) { putRec({ kind: 'gun', id: 'gun', ts, deleted: ts ? 0 : 1 }); }

function results() {
  const T = taps(), B = scans(), g = gunTs();
  const counts = {};
  for (const s of B) { const k = normBib(s.bib); counts[k] = (counts[k] || 0) + 1; }
  const rows = [];
  const catPos = {};
  for (let i = 0; i < Math.max(T.length, B.length); i++) {
    const tap = T[i] || null, scan = B[i] || null;
    const p = scan ? pmap[normBib(scan.bib)] : null;
    const row = { pos: i + 1, tap, scan, bib: scan ? (p ? p.bib : scan.bib) : '', p, time: tap && g ? tap.ts - g : null, notes: [] };
    if (!tap) row.notes.push('tanpa waktu');
    if (!scan) row.notes.push('tanpa bib');
    if (scan && counts[normBib(scan.bib)] > 1) row.notes.push('bib dobel');
    if (scan && S.participants.length && !p) row.notes.push('bib tak terdaftar');
    if (tap && g && tap.ts < g) row.notes.push('sebelum start');
    if (p && p.category && tap && scan) { catPos[p.category] = (catPos[p.category] || 0) + 1; row.catPos = catPos[p.category]; }
    rows.push(row);
  }
  return rows;
}

// ---------- Format ----------
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtDur(ms, tenths) {
  if (ms == null) return '—';
  const neg = ms < 0; ms = Math.abs(ms);
  const tot = Math.floor(ms / 1000), h = Math.floor(tot / 3600), m = Math.floor((tot % 3600) / 60), s = tot % 60;
  const p2 = (n) => String(n).padStart(2, '0');
  let out = (h ? h + ':' + p2(m) : m) + ':' + p2(s);
  if (tenths) out += '.' + Math.floor((ms % 1000) / 100);
  return (neg ? '-' : '') + out;
}
function fmtClock(ts, ms) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p2 = (n) => String(n).padStart(2, '0');
  let s = p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
  if (ms) s += '.' + String(d.getMilliseconds()).padStart(3, '0');
  return s;
}
function parseDur(str) {   // "1:02:03", "32:10", "32:10.5" -> ms
  const m = String(str).trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:[.,]\d+)?)$/);
  if (!m) return null;
  return ((+(m[1] || 0)) * 3600 + (+m[2]) * 60 + parseFloat(m[3].replace(',', '.'))) * 1000;
}
function parseClock(str, refTs) {  // "07:00:03" or "07:00:03.250" pada tanggal refTs
  const m = String(str).trim().match(/^(\d{1,2})[:.](\d{2})[:.](\d{2})(?:[.,](\d{1,3}))?$/);
  if (!m) return null;
  const d = new Date(refTs || t());
  d.setHours(+m[1], +m[2], +m[3], m[4] ? +m[4].padEnd(3, '0') : 0);
  return d.getTime();
}

// ---------- UI kecil ----------
let toastTimer;
function toast(msg, ms) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), ms || 2200);
}
function sheet(title, actions) {
  const el = document.getElementById('sheet');
  el.innerHTML = '<div class="panel"><h3>' + esc(title) + '</h3>' +
    actions.map((a, i) => '<button data-i="' + i + '" class="' + (a.cls || '') + '">' + esc(a.label) + '</button>').join('') +
    '<button data-i="x">Batal</button></div>';
  el.classList.remove('hidden');
  el.onclick = (e) => {
    const b = e.target.closest('button');
    if (e.target === el || (b && b.dataset.i === 'x')) { el.classList.add('hidden'); return; }
    if (b) { el.classList.add('hidden'); actions[+b.dataset.i].fn(); }
  };
}
let audioCtx;
function beep(freq) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = freq || 880; g.gain.value = 0.15;
    o.connect(g); g.connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + 0.12);
  } catch (e) { /* tanpa suara */ }
}
function buzz(ms) { if (navigator.vibrate) navigator.vibrate(ms); }
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); }
    if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch (e) { /* tidak didukung */ }
}
function needPin() {
  if (S.pin && !S.pinBad) return '';
  return '<div class="warn">' + (S.pinBad ? 'PIN salah. ' : 'Belum ada PIN. ') +
    'Data tetap tersimpan di HP ini, tapi baru terkirim setelah PIN benar. <a href="#admin" style="color:#fde68a">Isi PIN di Admin</a>.</div>';
}

// ---------- Sinkron ----------
async function api(a, body) {
  const opt = { method: body ? 'POST' : 'GET', headers: { 'X-PIN': S.pin || '' }, cache: 'no-store' };
  if (body) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 15000); opt.signal = ctrl.signal;
  try {
    const res = await fetch('api?a=' + a, opt);
    const j = await res.json().catch(() => ({ ok: false, error: 'Respons server tidak valid' }));
    if (!res.ok || !j.ok) { const e = new Error(j.error || ('HTTP ' + res.status)); e.status = res.status; throw e; }
    return j;
  } finally { clearTimeout(to); }
}

function mergeServer(st) {
  if (st.event_name) { S.eventName = st.event_name; LS.set('rt_event', st.event_name); }
  if (Array.isArray(st.participants)) setParticipants(st.participants);
  const seen = {};
  const take = (list, kind) => {
    for (const r of list || []) {
      r.kind = kind; r.ts = r.ts == null ? null : Number(r.ts); r.updated_at = Number(r.updated_at); r.deleted = Number(r.deleted) ? 1 : 0;
      if (kind === 'scan') r.seq = Number(r.seq);
      seen[r.id] = true;
      const loc = S.db.recs[r.id];
      if (!loc || !S.db.dirty[r.id] || r.updated_at >= loc.updated_at) { S.db.recs[r.id] = r; if (loc && r.updated_at >= loc.updated_at) delete S.db.dirty[r.id]; }
    }
  };
  take(st.taps, 'tap'); take(st.scans, 'scan'); take(st.gun, 'gun');
  // data yang sudah pernah terkirim tapi hilang di server = server di-reset
  for (const id of Object.keys(S.db.recs)) if (!seen[id] && !S.db.dirty[id]) delete S.db.recs[id];
  saveDb();
}

let syncTimer;
function scheduleSync(ms) { clearTimeout(syncTimer); syncTimer = setTimeout(sync, ms); }
async function sync() {
  if (S.syncing) { scheduleSync(1000); return; }
  S.syncing = true;
  try {
    let t0 = Date.now(); const ping = await api('ping'); addClockSample(ping.server_time, t0, Date.now());
    const dirty = Object.keys(S.db.dirty).map((id) => S.db.recs[id]).filter(Boolean);
    let st;
    if (dirty.length && S.pin && !S.pinBad) {
      try { st = await api('sync', { records: dirty }); }
      catch (e) { if (e.status === 401) { S.pinBad = true; st = await api('state'); } else throw e; }
      for (const [id, upd] of st.accepted || []) { const r = S.db.recs[id]; if (r && r.updated_at <= upd) delete S.db.dirty[id]; }
    } else st = await api('state');
    mergeServer(st);
    S.online = true; S.lastSync = Date.now(); LS.set('rt_lastsync', S.lastSync);
  } catch (e) {
    S.online = false;
  } finally {
    S.syncing = false;
    renderSync(); render(true);
    scheduleSync(Object.keys(S.db.dirty).length ? 3000 : 5000);
  }
}
window.addEventListener('online', () => scheduleSync(100));

function renderSync() {
  const el = document.getElementById('sync');
  const n = Object.keys(S.db.dirty).length;
  if (S.online === false) { el.className = 'sync off'; el.textContent = 'Offline' + (n ? ' · ' + n + ' tertunda' : ''); }
  else if (n) { el.className = 'sync wait'; el.textContent = n + ' tertunda'; }
  else if (S.online) { el.className = 'sync on'; el.textContent = 'Tersinkron'; }
  else { el.className = 'sync'; el.textContent = '…'; }
  document.getElementById('evName').textContent = S.eventName;
}

// ---------- Jam lomba di header ----------
function tick() {
  const g = gunTs();
  const txt = g ? fmtDur(t() - g) : '--:--';
  const c = document.getElementById('clock'); if (c.textContent !== txt) c.textContent = txt;
  const big = document.getElementById('bigClock'); if (big) big.textContent = g ? fmtDur(t() - g, true) : 'Belum start';
}
setInterval(tick, 100);

// ---------- Halaman ----------
const V = document.getElementById('view');
let current = '';
let renderedGun;

function route() { return (location.hash || '#home').slice(1) || 'home'; }
function render(soft) {
  const r = route();
  if (soft && (r === 'scan' || r === 'finish')) { updateLists(r); return; }
  if (soft && r === 'admin') return;   // jangan hapus isian form
  if (soft && r === 'start' && renderedGun === gunTs()) return;
  if (r === 'start') renderedGun = gunTs();
  for (const a of document.querySelectorAll('nav a')) a.classList.toggle('active', a.dataset.v === r);
  if (r !== current) { stopCamera(); keepAwake(r === 'finish' || r === 'scan' || r === 'start'); }
  current = r;
  (views[r] || views.home)();
  renderSync(); tick();
}
window.addEventListener('hashchange', () => render());

const views = {};

views.home = () => {
  V.innerHTML = '<h2>' + esc(S.eventName) + '</h2>' + needPin() +
    '<p class="muted">Pilih tugas HP ini:</p><div class="cards">' +
    '<a href="#start">Start<small>Tekan saat pistol start</small></a>' +
    '<a href="#finish">Finish<small>Tap tiap pelari masuk</small></a>' +
    '<a href="#scan">Scan bib<small>Scan QR sesuai urutan</small></a>' +
    '<a href="#hasil">Hasil<small>Tabel, koreksi, CSV</small></a>' +
    '<a href="#admin">Admin<small>PIN, peserta, reset</small></a></div>' +
    '<h3>Cara pakai</h3><ol>' +
    '<li>Buka aplikasi ini sekali saat masih ada sinyal, isi PIN di Admin.</li>' +
    '<li>Petugas start menekan <b>START</b> tepat saat pistol.</li>' +
    '<li>Petugas finish menekan tombol merah setiap satu pelari melewati garis.</li>' +
    '<li>Pelari antre sesuai urutan masuk, petugas scan QR bib satu per satu.</li>' +
    '<li>Tap ke-N dipasangkan dengan scan ke-N. Cek di Hasil.</li></ol>' +
    '<p class="muted">Kalau sinyal hilang, data tetap disimpan di HP dan terkirim sendiri saat sinyal kembali. Jangan hapus data browser / jangan pakai mode penyamaran.</p>';
};

views.start = () => {
  const g = gunTs();
  V.innerHTML = '<h2>Start</h2>' + needPin() +
    (clockKnown() ? '' : '<div class="warn">Jam HP belum disamakan dengan server. Buka saat ada sinyal sebentar.</div>') +
    '<div class="big-clock" id="bigClock"></div>' +
    (g ? '<p style="text-align:center">Gun time: <b>' + fmtClock(g, true) + '</b></p>'
      : '<button class="gun-btn" id="gunBtn">START</button><p class="muted" style="text-align:center">Tekan tepat saat pistol start. Waktu dicatat saat tombol disentuh.</p>') +
    '<h3>Koreksi gun time</h3><div class="row"><input id="gunIn" placeholder="contoh 06:00:00.000" value="' + (g ? fmtClock(g, true) : '') + '"><button id="gunSet">Simpan</button></div>' +
    (g ? '<button class="danger small" id="gunDel">Hapus gun time</button>' : '');
  const btn = document.getElementById('gunBtn');
  if (btn) btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const ts = t(); buzz(80); beep(1200);
    if (gunTs() && !confirm('Gun time sudah ada. Ganti?')) return;
    setGun(ts); toast('Start tercatat ' + fmtClock(ts, true)); render();
  });
  document.getElementById('gunSet').onclick = () => {
    const ts = parseClock(document.getElementById('gunIn').value, gunTs() || t());
    if (!ts) return toast('Format jam salah. Contoh 06:00:00 atau 06:00:00.250');
    if (confirm('Set gun time ke ' + fmtClock(ts, true) + '?')) { setGun(ts); render(); }
  };
  const del = document.getElementById('gunDel');
  if (del) del.onclick = () => { if (confirm('Hapus gun time? Semua waktu jadi kosong sampai start diisi lagi.')) { setGun(null); render(); } };
};

views.finish = () => {
  V.innerHTML = '<h2>Finish</h2>' + needPin() +
    (gunTs() ? '' : '<div class="warn">Gun time belum ada. Tap tetap tercatat, waktunya dihitung setelah start diisi.</div>') +
    '<button class="tap-btn" id="tapBtn">TAP FINISH<span class="count" id="tapCount">0</span></button>' +
    '<div class="row"><button id="undoTap" class="small">Batalkan tap terakhir</button></div>' +
    '<h3>Tap terakhir</h3><ul class="list" id="tapList"></ul>';
  const btn = document.getElementById('tapBtn');
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const r = addTap(); buzz(40); beep(990);
    btn.classList.add('flash'); setTimeout(() => btn.classList.remove('flash'), 120);
    updateLists('finish', r);
  });
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  document.getElementById('undoTap').onclick = () => {
    const T = taps(); const last = T[T.length - 1];
    if (!last) return;
    if (confirm('Hapus tap posisi ' + T.length + ' (' + fmtDur(gunTs() ? last.ts - gunTs() : null) + ')?')) { delRec(last.id); updateLists('finish'); }
  };
  updateLists('finish');
};

views.scan = () => {
  V.innerHTML = '<h2>Scan bib</h2>' + needPin() +
    '<div class="video-wrap" id="vw"><video id="vid" playsinline muted></video><div class="frame"></div></div>' +
    '<div class="row"><button class="primary" id="camBtn">Nyalakan kamera</button></div>' +
    '<div class="last-bib" id="lastBib">—</div><div class="last-name" id="lastName"></div>' +
    '<div class="row"><input id="bibIn" inputmode="numeric" placeholder="Ketik bib kalau QR tak terbaca"><button id="bibAdd">Tambah</button></div>' +
    '<h3>Scan terakhir</h3><ul class="list" id="scanList"></ul>';
  document.getElementById('camBtn').onclick = () => (camStream ? stopCamera() : startCamera());
  const add = () => {
    const v = document.getElementById('bibIn').value.trim();
    if (!v) return;
    recordScan(v); document.getElementById('bibIn').value = '';
  };
  document.getElementById('bibAdd').onclick = add;
  document.getElementById('bibIn').addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  updateLists('scan');
};

function updateLists(r) {
  if (r === 'finish') {
    const T = taps(), g = gunTs();
    const c = document.getElementById('tapCount'); if (c) c.textContent = T.length;
    const ul = document.getElementById('tapList'); if (!ul) return;
    ul.innerHTML = T.slice(-15).reverse().map((x) => {
      const pos = T.indexOf(x) + 1;
      return '<li class="' + (S.db.dirty[x.id] ? 'pending' : '') + '"><span class="pos">#' + pos + '</span><span class="main">' +
        (g ? fmtDur(x.ts - g, true) : fmtClock(x.ts, true)) + '</span><button class="small" data-del="' + x.id + '">Hapus</button></li>';
    }).join('');
    ul.onclick = (e) => {
      const id = e.target.dataset && e.target.dataset.del; if (!id) return;
      const pos = taps().findIndex((x) => x.id === id) + 1;
      if (confirm('Hapus tap posisi ' + pos + '? Posisi di bawahnya ikut naik.')) { delRec(id); updateLists('finish'); }
    };
  }
  if (r === 'scan') {
    const B = scans();
    const ul = document.getElementById('scanList'); if (!ul) return;
    const counts = {}; for (const s of B) { const k = normBib(s.bib); counts[k] = (counts[k] || 0) + 1; }
    ul.innerHTML = B.slice(-15).reverse().map((x) => {
      const pos = B.indexOf(x) + 1, p = pmap[normBib(x.bib)];
      return '<li class="' + (S.db.dirty[x.id] ? 'pending' : '') + '"><span class="pos">#' + pos + '</span><span class="main"><b>' + esc(x.bib) + '</b> ' +
        (p ? esc(p.name) : '') + (counts[normBib(x.bib)] > 1 ? '<span class="pill">dobel</span>' : '') +
        '</span><button class="small" data-del="' + x.id + '">Hapus</button></li>';
    }).join('');
    ul.onclick = (e) => {
      const id = e.target.dataset && e.target.dataset.del; if (!id) return;
      const r2 = S.db.recs[id]; const pos = scans().findIndex((x) => x.id === id) + 1;
      if (confirm('Hapus scan bib ' + r2.bib + ' (posisi ' + pos + ')? Posisi di bawahnya ikut naik.')) { delRec(id); updateLists('scan'); }
    };
  }
}

// ---------- Kamera & QR ----------
let camStream = null, camLoop = null, detector = null, lastCode = '', lastCodeAt = 0;
let canvas = null, ctx2d = null;

// Isi QR bisa berupa nomor bib, kode tiket peserta, atau teks/URL yang memuat salah satunya.
// Hasil: { bib, p } dengan p = data peserta kalau cocok, atau null.
function parseBib(text) {
  text = String(text).trim();
  let p = pmap[normBib(text)] || tmap[normTicket(text)];
  if (p) return { bib: p.bib, p };
  const up = normTicket(text);
  for (const tok of up.split(/[^A-Z0-9-]+/)) { if (tmap[tok]) return { bib: tmap[tok].bib, p: tmap[tok] }; }
  for (const k of Object.keys(tmap)) { if (k.length >= 4 && up.includes(k)) return { bib: tmap[k].bib, p: tmap[k] }; }
  for (const tok of up.split(/[^A-Z0-9]+/)) { if (/^\d+$/.test(tok) && pmap[normBib(tok)]) return { bib: pmap[normBib(tok)].bib, p: pmap[normBib(tok)] }; }
  return { bib: text.slice(0, 64), p: null };   // tidak cocok: simpan teks lengkap, jangan dipotong
}
function recordScan(raw) {
  const { bib, p } = parseBib(raw);
  const dup = scans().some((s) => normBib(s.bib) === normBib(bib));
  const unknown = !p && S.participants.length > 0;
  addScan(bib);
  document.getElementById('lastBib').textContent = bib.length > 12 ? bib.slice(0, 12) + '…' : bib;
  document.getElementById('lastName').textContent = (p ? p.name + (p.category ? ' · ' + p.category : '') : (unknown ? 'TIDAK COCOK dengan daftar peserta: ' + bib : '')) +
    (dup ? ' · SUDAH PERNAH DISCAN' : '');
  buzz(dup || unknown ? [80, 60, 80] : 60); beep(dup || unknown ? 300 : 1320);
  if (unknown) toast('QR/bib tidak dikenal. Cek di Hasil dan ubah bibnya kalau perlu.', 4000);
  const vw = document.getElementById('vw'); if (vw) { vw.classList.add('hit'); setTimeout(() => vw.classList.remove('hit'), 400); }
  if (dup) toast('Bib ' + bib + ' sudah pernah discan. Hapus kalau ini dobel.', 3500);
  updateLists('scan');
}

async function startCamera() {
  const vid = document.getElementById('vid');
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (e) {
    toast('Kamera tidak bisa dibuka. Izinkan kamera untuk situs ini (harus https).', 4000); camStream = null; return;
  }
  vid.srcObject = camStream; await vid.play().catch(() => {});
  document.getElementById('camBtn').textContent = 'Matikan kamera';
  if ('BarcodeDetector' in window) {
    try { const f = await BarcodeDetector.getSupportedFormats(); if (f.includes('qr_code')) detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { detector = null; }
  }
  let busy = false;
  camLoop = setInterval(async () => {
    if (busy || !vid.videoWidth) return;
    busy = true;
    try {
      let code = null;
      if (detector) {
        const found = await detector.detect(vid); if (found.length) code = found[0].rawValue;
      } else if (window.jsQR) {
        if (!canvas) { canvas = document.createElement('canvas'); ctx2d = canvas.getContext('2d', { willReadFrequently: true }); }
        const w = 640, h = Math.round(vid.videoHeight * (640 / vid.videoWidth));
        canvas.width = w; canvas.height = h; ctx2d.drawImage(vid, 0, 0, w, h);
        const img = ctx2d.getImageData(0, 0, w, h);
        const res = jsQR(img.data, w, h, { inversionAttempts: 'attemptBoth' }); if (res) code = res.data;
      }
      if (code) {
        const nowMs = Date.now();
        if (code === lastCode && nowMs - lastCodeAt < 4000) { lastCodeAt = nowMs; }   // bib yang sama masih di depan kamera
        else { lastCode = code; lastCodeAt = nowMs; recordScan(code); }
      }
    } catch (e) { /* abaikan frame */ }
    busy = false;
  }, 150);
}
function stopCamera() {
  if (camLoop) clearInterval(camLoop); camLoop = null;
  if (camStream) camStream.getTracks().forEach((tr) => tr.stop()); camStream = null;
  const b = document.getElementById('camBtn'); if (b) b.textContent = 'Nyalakan kamera';
}

// ---------- Hasil ----------
views.hasil = () => {
  const rows = results(), T = taps(), B = scans(), g = gunTs();
  const cats = [...new Set(S.participants.map((p) => p.category).filter(Boolean))].sort();
  const shown = S.catFilter ? rows.filter((r) => r.p && r.p.category === S.catFilter) : rows;
  let warn = '';
  if (!g) warn += '<div class="warn">Gun time belum diisi.</div>';
  if (T.length !== B.length) warn += '<div class="warn">Jumlah tap (' + T.length + ') dan scan (' + B.length + ') berbeda. Cek baris yang ditandai.</div>';
  V.innerHTML = '<h2>Hasil</h2>' + warn +
    '<div class="row">' + (cats.length ? '<select id="catSel"><option value="">Semua kategori</option>' + cats.map((c) => '<option' + (c === S.catFilter ? ' selected' : '') + '>' + esc(c) + '</option>').join('') + '</select>' : '') +
    '<button id="csvBtn">Unduh CSV</button></div>' +
    '<div class="row"><label style="flex:1"><input type="checkbox" id="corr" style="width:auto"' + (S.corrMode ? ' checked' : '') + '> Mode koreksi (ketuk baris untuk ubah)</label></div>' +
    '<p class="muted">' + T.length + ' tap · ' + B.length + ' scan · ' + rows.filter((r) => r.tap && r.scan).length + ' lengkap</p>' +
    '<table><thead><tr><th>Pos</th><th>Bib</th><th>Nama</th><th>Waktu</th></tr></thead><tbody>' +
    shown.map((r) => {
      const bad = r.notes.length;
      return '<tr data-i="' + (r.pos - 1) + '" class="' + (bad ? (r.notes.includes('bib dobel') || r.notes.includes('sebelum start') ? 'bad' : 'miss') : '') + (S.corrMode ? ' click' : '') + '">' +
        '<td>' + r.pos + (S.catFilter && r.catPos ? ' <span class="muted">(' + r.catPos + ')</span>' : '') + '</td><td>' + esc(r.bib || '—') + '</td><td>' + esc(r.p ? r.p.name : '') +
        (r.p && r.p.category && !S.catFilter ? ' <span class="muted">' + esc(r.p.category) + (r.catPos ? ' #' + r.catPos : '') + '</span>' : '') +
        (bad ? '<br><span class="muted">' + esc(r.notes.join(', ')) + '</span>' : '') + '</td><td>' + fmtDur(r.time) + '</td></tr>';
    }).join('') + '</tbody></table>' +
    (S.corrMode ? '<div class="row"><button id="addTapEnd">+ Waktu manual</button><button id="addScanEnd">+ Bib di akhir</button></div>' : '');
  const cs = document.getElementById('catSel'); if (cs) cs.onchange = () => { S.catFilter = cs.value; render(); };
  document.getElementById('csvBtn').onclick = exportCsv;
  document.getElementById('corr').onchange = (e) => { S.corrMode = e.target.checked; if (S.corrMode && !S.pin) toast('Isi PIN di Admin supaya koreksi terkirim.', 3000); render(); };
  V.querySelector('tbody').onclick = (e) => { const tr = e.target.closest('tr'); if (tr && S.corrMode) rowMenu(rows[+tr.dataset.i]); };
  const a1 = document.getElementById('addTapEnd'); if (a1) a1.onclick = () => insertTap(null);
  const a2 = document.getElementById('addScanEnd'); if (a2) a2.onclick = () => { const b = prompt('Nomor bib:'); if (b && b.trim()) { addScan(parseBib(b).bib); render(); } };
};

function insertTap(beforeIdx) {
  const g = gunTs(); const T = taps();
  let hint = '';
  if (beforeIdx != null && beforeIdx > 0 && T[beforeIdx]) hint = ' Kosongkan untuk ambil tengah-tengah antara posisi ' + beforeIdx + ' dan ' + (beforeIdx + 1) + '.';
  const v = prompt('Waktu sejak start (contoh 32:15 atau 1:05:30).' + hint);
  if (v == null) return;
  let ts;
  if (!v.trim() && hint) ts = Math.round((T[beforeIdx - 1].ts + T[beforeIdx].ts) / 2);
  else {
    const d = parseDur(v); if (d == null) return toast('Format waktu salah');
    if (!g) return toast('Isi gun time dulu');
    ts = g + d;
  }
  addTap(ts); toast('Waktu ditambah. Posisinya mengikuti urutan waktu.'); render();
}

function rowMenu(r) {
  const i = r.pos - 1, B = scans();
  const acts = [];
  if (r.scan) acts.push({ label: 'Ubah bib (' + r.scan.bib + ')', fn: () => { const b = prompt('Bib baru (atau kode tiket):', r.scan.bib); if (b && b.trim()) { putRec(Object.assign({}, r.scan, { bib: parseBib(b).bib })); render(); } } });
  acts.push({ label: 'Sisipkan bib di atas baris ini', fn: () => {
    const b = prompt('Nomor bib yang terlewat:'); if (!b || !b.trim()) return;
    const cur = B[i], prev = B[i - 1];
    const seq = cur ? (prev ? (prev.seq + cur.seq) / 2 : cur.seq - 1000) : null;
    addScan(parseBib(b).bib, seq); render();
  } });
  acts.push({ label: 'Sisipkan waktu di atas baris ini', fn: () => insertTap(r.tap ? i : null) });
  if (r.scan) acts.push({ label: 'Hapus bib ' + r.scan.bib + ' (bib di bawahnya naik)', cls: 'danger', fn: () => { if (confirm('Hapus scan bib ' + r.scan.bib + '?')) { delRec(r.scan.id); render(); } } });
  if (r.tap) acts.push({ label: 'Hapus waktu ' + fmtDur(r.time) + ' (waktu di bawahnya naik)', cls: 'danger', fn: () => { if (confirm('Hapus tap posisi ' + r.pos + '?')) { delRec(r.tap.id); render(); } } });
  sheet('Posisi ' + r.pos + (r.bib ? ' · bib ' + r.bib : '') + ' · ' + fmtDur(r.time), acts);
}

function csvCell(v) { v = String(v == null ? '' : v); return /[",;\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function download(name, text, type) {
  const blob = new Blob([text], { type });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
function exportCsv() {
  const rows = results();
  const head = ['Posisi', 'Bib', 'Kode Tiket', 'Nama', 'Kategori', 'Gender', 'Posisi Kategori', 'Waktu', 'Waktu (detik)', 'Jam Finish', 'Catatan'];
  const lines = [head.join(',')].concat(rows.map((r) => [r.pos, r.bib, r.p ? r.p.ticket || '' : '', r.p ? r.p.name : '', r.p ? r.p.category : '', r.p ? r.p.gender : '', r.catPos || '',
    r.time == null ? '' : fmtDur(r.time), r.time == null ? '' : (r.time / 1000).toFixed(1), r.tap ? fmtClock(r.tap.ts, true) : '', r.notes.join('; ')].map(csvCell).join(',')));
  download('hasil-' + new Date().toISOString().slice(0, 10) + '.csv', '\ufeff' + lines.join('\r\n'), 'text/csv');
}

// ---------- Admin ----------
function parseCsv(text) {
  const lines = text.replace(/^\ufeff/, '').replace(/\r/g, '').split('\n').filter((l) => l.trim());
  if (!lines.length) return [];
  const sep = (lines[0].match(/;/g) || []).length > (lines[0].match(/,/g) || []).length ? ';' : (lines[0].includes('\t') ? '\t' : ',');
  const split = (l) => { const out = []; let cur = '', q = false;
    for (let i = 0; i < l.length; i++) { const c = l[i];
      if (q) { if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true; else if (c === sep) { out.push(cur); cur = ''; } else cur += c; }
    out.push(cur); return out.map((s) => s.trim()); };
  const rows = lines.map(split);
  const h = rows[0].map((x) => x.toLowerCase().trim());
  const used = new Set();
  // cari kolom: tiap pola dicoba berurutan, kolom yang sudah dipakai dilewati
  const find = (tests) => { for (const t of tests) { const i = h.findIndex((x, k) => !used.has(k) && t(x)); if (i >= 0) { used.add(i); return i; } } return -1; };
  const has = (w) => (x) => x.includes(w), is = (w) => (x) => x === w;
  const it = find([has('tiket'), has('ticket'), has('kode'), has('code')]);
  let ib = find([has('bib'), has('nomor dada'), is('nomor'), is('no'), is('no.')]);
  let iname = find([has('nama'), has('name')]);
  let icat = find([has('kategori'), has('category'), has('kelas')]);
  let ig = find([has('gender'), has('jenis kelamin'), is('jk'), is('sex')]);
  let start = 1;
  if (ib < 0) { ib = 0; iname = 1; icat = 2; ig = 3; start = 0; }   // tanpa judul kolom: bib, nama, kategori, gender
  const get = (c, i) => (i >= 0 ? c[i] || '' : '');
  return rows.slice(start).map((c) => ({ bib: get(c, ib), ticket: get(c, it), name: get(c, iname), category: get(c, icat), gender: get(c, ig) }))
    .filter((p) => p.bib);
}

views.admin = () => {
  const n = Object.keys(S.db.dirty).length;
  const off = clockOffset();
  V.innerHTML = '<h2>Admin</h2>' +
    '<h3>PIN panitia</h3><div class="row"><input id="pinIn" type="password" placeholder="PIN" value="' + esc(S.pin) + '"><button class="primary" id="pinSave">Simpan</button></div>' +
    (S.pinBad ? '<div class="err">PIN ditolak server.</div>' : (S.pin ? '<p class="muted">PIN tersimpan di HP ini.</p>' : '')) +
    '<h3>Status HP ini</h3><ul class="list">' +
    '<li><span class="main">Kode HP</span>' + esc(S.device) + '</li>' +
    '<li><span class="main">Belum terkirim</span>' + n + '</li>' +
    '<li><span class="main">Sinkron terakhir</span>' + (S.lastSync ? new Date(S.lastSync).toLocaleTimeString('id-ID') : 'belum pernah') + '</li>' +
    '<li><span class="main">Selisih jam HP vs server</span>' + (clockKnown() ? (off / 1000).toFixed(2) + ' detik (sudah dikoreksi)' : 'belum diukur') + '</li>' +
    '<li><span class="main">Peserta terdaftar</span>' + S.participants.length + ' (kode tiket: ' + S.participants.filter((p) => p.ticket).length + ')</li></ul>' +
    '<div class="row"><button id="syncNow">Sinkron sekarang</button><button id="backup">Unduh backup HP ini</button></div>' +
    '<h3>Daftar peserta (CSV)</h3><p class="muted">Kolom: bib, kode tiket, nama, kategori, gender (kode tiket dipakai kalau QR bib berisi kode tiket). Bisa dari Excel/Google Sheets (Simpan sebagai CSV), atau tempel langsung di bawah.</p>' +
    '<input type="file" id="csvFile" accept=".csv,text/csv,text/plain">' +
    '<textarea id="csvText" placeholder="bib,nama,kategori,gender&#10;101,Budi Santoso,5K Umum,L"></textarea>' +
    '<div class="row"><button class="primary" id="pReplace">Ganti semua peserta</button><button id="pAdd">Tambah / perbarui</button></div>' +
    '<h3>Reset</h3><p class="muted">Reset server menghapus semua tap, scan dan gun time di server (backup otomatis disimpan di server). Lakukan sebelum lomba kalau habis uji coba.</p>' +
    '<div class="row"><button class="danger" id="resetSrv">Reset data lomba di server</button></div>' +
    '<div class="row"><button class="danger" id="resetLocal">Kosongkan data di HP ini</button></div>';

  document.getElementById('pinSave').onclick = async () => {
    S.pin = document.getElementById('pinIn').value.trim(); LS.set('rt_pin', S.pin); S.pinBad = false;
    try { await api('checkpin'); toast('PIN benar'); } catch (e) { if (e.status === 401) { S.pinBad = true; toast('PIN salah'); } else toast('PIN disimpan. Belum bisa dicek karena offline.'); }
    render(); scheduleSync(100);
  };
  document.getElementById('syncNow').onclick = () => { toast('Sinkron…'); sync().then(() => render()); };
  document.getElementById('backup').onclick = () => download('backup-' + S.device + '-' + Date.now() + '.json', JSON.stringify({ device: S.device, db: S.db, participants: S.participants }), 'application/json');
  document.getElementById('csvFile').onchange = (e) => {
    const f = e.target.files[0]; if (!f) return;
    const rd = new FileReader(); rd.onload = () => { document.getElementById('csvText').value = rd.result; }; rd.readAsText(f);
  };
  const upload = async (replace) => {
    const rows = parseCsv(document.getElementById('csvText').value);
    if (!rows.length) return toast('Tidak ada data peserta terbaca');
    if (!confirm((replace ? 'Ganti semua peserta dengan ' : 'Tambah/perbarui ') + rows.length + ' peserta? Contoh: bib ' + rows[0].bib + (rows[0].ticket ? ', tiket ' + rows[0].ticket : '') + ', ' + rows[0].name)) return;
    try { const st = await api('participants', { rows, replace }); mergeServer(st); toast(st.imported + ' peserta tersimpan'); render(); }
    catch (e) { toast('Gagal: ' + e.message + (e.status ? '' : ' (perlu sinyal)'), 4000); }
  };
  document.getElementById('pReplace').onclick = () => upload(true);
  document.getElementById('pAdd').onclick = () => upload(false);
  document.getElementById('resetSrv').onclick = async () => {
    if (prompt('Ketik RESET untuk menghapus semua data lomba di server') !== 'RESET') return;
    const withP = confirm('Hapus juga daftar peserta? (OK = hapus, Batal = simpan peserta)');
    try {
      const st = await api('reset', { confirm: 'RESET', participants: withP });
      S.db = { recs: {}, dirty: {} }; saveDb(); mergeServer(st); toast('Data server direset'); render();
    } catch (e) { toast('Gagal: ' + e.message, 4000); }
  };
  document.getElementById('resetLocal').onclick = () => {
    const pend = Object.keys(S.db.dirty).length;
    if (pend && !confirm('Ada ' + pend + ' data yang BELUM terkirim dan akan hilang. Lanjut?')) return;
    if (!confirm('Kosongkan data di HP ini? Data di server tidak terhapus.')) return;
    S.db = { recs: {}, dirty: {} }; saveDb(); toast('Data HP dikosongkan'); scheduleSync(100); render();
  };
};

// ---------- Mulai ----------
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { scheduleSync(100); if (['finish', 'scan', 'start'].includes(current)) { wakeLock = null; keepAwake(true); } }
});
render();
sync();
