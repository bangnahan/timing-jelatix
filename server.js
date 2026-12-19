// Server aplikasi timing lomba ala parkrun.
// Tanpa dependensi npm: cukup Node.js 22 atau lebih baru.
// Jalankan: node server.js   (pengaturan di config.json)
'use strict';
process.removeAllListeners('warning'); // sembunyikan peringatan "experimental" SQLite

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
// config.json (tidak ikut Git) dibuat dari config.example.json. Kalau belum ada, pakai contoh.
const cfgFile = fs.existsSync(path.join(ROOT, 'config.json')) ? 'config.json' : 'config.example.json';
const cfg = Object.assign(
  { pin: 'ganti-pin-ini', eventName: 'Lomba Lari', port: 3000, dataDir: './data' },
  JSON.parse(fs.readFileSync(path.join(ROOT, cfgFile), 'utf8'))
);
if (cfgFile !== 'config.json') console.log('PERINGATAN: config.json belum ada, memakai config.example.json');
const PIN = String(process.env.RACE_PIN || cfg.pin);
const PORT = Number(process.env.PORT || cfg.port);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || cfg.dataDir);
const PUBLIC = path.join(ROOT, 'public');
fs.mkdirSync(DATA_DIR, { recursive: true });

const now = () => Date.now();

// ---------- Penyimpanan ----------
// Pakai SQLite bawaan Node (node:sqlite). Kalau tidak ada (Node lama), pakai file JSON.
function makeStore() {
  let sqlite = null;
  try { sqlite = require('node:sqlite'); } catch (e) { /* Node lama */ }
  if (sqlite) {
    const db = new sqlite.DatabaseSync(path.join(DATA_DIR, 'race.sqlite'));
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS taps (id TEXT PRIMARY KEY, device TEXT, ts INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS scans (id TEXT PRIMARY KEY, device TEXT, bib TEXT NOT NULL, ts INTEGER NOT NULL,
        seq REAL NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS gun (id TEXT PRIMARY KEY, ts INTEGER, deleted INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS participants (bib TEXT PRIMARY KEY, name TEXT, category TEXT, gender TEXT);`);
    // kolom kode tiket (ditambahkan belakangan; database lama di-upgrade otomatis)
    if (!db.prepare('PRAGMA table_info(participants)').all().some((c) => c.name === 'ticket')) {
      db.exec('ALTER TABLE participants ADD COLUMN ticket TEXT');
    }
    const plain = (rows) => rows.map((r) => Object.assign({}, r));
    const sel = {};
    for (const t of ['taps', 'scans', 'gun']) sel[t] = db.prepare(`SELECT updated_at, deleted FROM ${t} WHERE id = ?`);
    const put = {
      taps: db.prepare('REPLACE INTO taps (id, device, ts, deleted, updated_at) VALUES (?,?,?,?,?)'),
      scans: db.prepare('REPLACE INTO scans (id, device, bib, ts, seq, deleted, updated_at) VALUES (?,?,?,?,?,?,?)'),
      gun: db.prepare('REPLACE INTO gun (id, ts, deleted, updated_at) VALUES (?,?,?,?)'),
    };
    const putP = db.prepare('REPLACE INTO participants (bib, name, category, gender, ticket) VALUES (?,?,?,?,?)');
    return {
      engine: 'sqlite',
      all() {
        return {
          taps: plain(db.prepare('SELECT * FROM taps').all()),
          scans: plain(db.prepare('SELECT * FROM scans').all()),
          gun: plain(db.prepare('SELECT * FROM gun').all()),
          participants: plain(db.prepare('SELECT * FROM participants ORDER BY bib').all()),
        };
      },
      current(table, id) { const r = sel[table].get(id); return r ? { updated_at: Number(r.updated_at), deleted: Number(r.deleted) } : null; },
      save(table, r) {
        if (table === 'taps') put.taps.run(r.id, r.device, r.ts, r.deleted, r.updated_at);
        else if (table === 'scans') put.scans.run(r.id, r.device, r.bib, r.ts, r.seq, r.deleted, r.updated_at);
        else put.gun.run(r.id, r.ts, r.deleted, r.updated_at);
      },
      setParticipants(rows, replace) {
        if (replace) db.exec('DELETE FROM participants');
        for (const p of rows) putP.run(p.bib, p.name, p.category, p.gender, p.ticket);
      },
      clear(alsoParticipants) {
        db.exec('DELETE FROM taps; DELETE FROM scans; DELETE FROM gun;');
        if (alsoParticipants) db.exec('DELETE FROM participants');
      },
      tx(fn) { db.exec('BEGIN'); try { const v = fn(); db.exec('COMMIT'); return v; } catch (e) { db.exec('ROLLBACK'); throw e; } },
    };
  }
  // Cadangan: file JSON
  const file = path.join(DATA_DIR, 'race.json');
  let data = { taps: {}, scans: {}, gun: {}, participants: {} };
  if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const flush = () => { fs.writeFileSync(file + '.tmp', JSON.stringify(data)); fs.renameSync(file + '.tmp', file); };
  return {
    engine: 'json',
    all() {
      return {
        taps: Object.values(data.taps), scans: Object.values(data.scans), gun: Object.values(data.gun),
        participants: Object.values(data.participants).sort((a, b) => a.bib.localeCompare(b.bib)),
      };
    },
    current(table, id) { return data[table][id] || null; },
    save(table, r) { data[table][r.id] = r; },
    setParticipants(rows, replace) { if (replace) data.participants = {}; for (const p of rows) data.participants[p.bib] = p; },
    clear(alsoParticipants) { data.taps = {}; data.scans = {}; data.gun = {}; if (alsoParticipants) data.participants = {}; },
    tx(fn) { const v = fn(); flush(); return v; },
  };
}
const store = makeStore();

// ---------- Logika ----------
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

function state() {
  return Object.assign({ ok: true, server_time: now(), event_name: cfg.eventName }, store.all());
}

// Simpan satu record; yang updated_at-nya paling baru menang.
function upsert(r) {
  const table = { tap: 'taps', scan: 'scans', gun: 'gun' }[r && r.kind];
  const id = str(r && r.id, 64);
  const upd = Math.trunc(Number(r && r.updated_at));
  const del = r && r.deleted ? 1 : 0;
  if (!table || !id || !(upd > 0)) return false;
  const cur = store.current(table, id);
  if (cur && (cur.updated_at > upd || (cur.updated_at === upd && cur.deleted >= del))) return true;
  const ts = Math.trunc(Number(r.ts));
  if (table !== 'gun' && !Number.isFinite(ts)) return false;
  if (table === 'taps') store.save(table, { id, device: str(r.device, 64), ts, deleted: del, updated_at: upd });
  else if (table === 'scans') {
    const seq = Number.isFinite(Number(r.seq)) ? Number(r.seq) : ts;
    store.save(table, { id, device: str(r.device, 64), bib: str(r.bib, 64), ts, seq, deleted: del, updated_at: upd });
  } else store.save(table, { id, ts: Number.isFinite(ts) ? ts : null, deleted: del, updated_at: upd });
  return true;
}

function pinOk(req) {
  const a = Buffer.from(String(req.headers['x-pin'] || ''));
  const b = Buffer.from(PIN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 5e6) { reject(new Error('Data terlalu besar')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(new Error('Data tidak valid')); } });
    req.on('error', reject);
  });
}

async function api(req, res, a) {
  if (a === 'ping') return send(res, 200, { ok: true, server_time: now() });
  if (a === 'state') return send(res, 200, state());
  if (!pinOk(req)) return send(res, 401, { ok: false, error: 'PIN salah' });
  if (a === 'checkpin') return send(res, 200, { ok: true });
  if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'Harus POST' });
  const b = await readBody(req);

  if (a === 'sync') {
    const recs = Array.isArray(b.records) ? b.records.slice(0, 5000) : [];
    const accepted = store.tx(() => recs.filter((r) => upsert(r)).map((r) => [String(r.id), Math.trunc(Number(r.updated_at))]));
    return send(res, 200, Object.assign(state(), { accepted }));
  }
  if (a === 'participants') {
    const rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 20000)
      .map((p) => ({ bib: str(p.bib, 32), name: str(p.name, 120), category: str(p.category, 60), gender: str(p.gender, 20), ticket: str(p.ticket, 64) }))
      .filter((p) => p.bib);
    store.tx(() => store.setParticipants(rows, !!b.replace));
    return send(res, 200, Object.assign(state(), { imported: rows.length }));
  }
  if (a === 'reset') {
    if (b.confirm !== 'RESET') return send(res, 400, { ok: false, error: 'Ketik RESET untuk konfirmasi' });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(path.join(DATA_DIR, `backup-${stamp}.json`), JSON.stringify(state()));
    store.tx(() => store.clear(!!b.participants));
    return send(res, 200, state());
  }
  return send(res, 404, { ok: false, error: 'Aksi tidak dikenal' });
}

// ---------- File statis ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Tidak ditemukan'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api') return await api(req, res, u.searchParams.get('a') || 'state');
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, u.pathname);
  } catch (e) {
    send(res, 500, { ok: false, error: 'Kesalahan server: ' + e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Timing app jalan di http://${HOST}:${PORT} (penyimpanan: ${store.engine}, data: ${DATA_DIR})`);
  if (PIN === 'ganti-pin-ini') console.log('PERINGATAN: ganti "pin" di config.json sebelum lomba!');
});
