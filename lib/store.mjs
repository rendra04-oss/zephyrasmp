/* Penyimpanan data. Di Vercel memakai Upstash Redis. Untuk uji lokal (ZP_STORE_DIR) memakai folder biasa
   dengan perilaku sama: baca dapat etag, tulis bersyarat (onlyIfNew / onlyIfMatch). */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fileDir = () => process.env.ZP_STORE_DIR || '';

/* ---------- Upstash Redis (REST) ---------- */
const NS = 'zephyra:';
async function redis(...cmd) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Database belum tersambung. Pasang Upstash Redis dari menu Storage di Vercel, lalu redeploy.');
  const r = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error('Redis: ' + (j.error || r.status));
  return j.result;
}
/* tulis hanya kalau isi lama belum berubah (atomik) */
const CAS = "local c=redis.call('GET',KEYS[1]) if c and redis.sha1hex(c)==ARGV[1] then redis.call('SET',KEYS[1],ARGV[2]) return 1 end return 0";

/* ---------- Penyimpanan berkas (hanya untuk uji) ---------- */
const fname = (k) => path.join(fileDir(), Buffer.from(k).toString('base64url'));
const etagOf = (s) => crypto.createHash('sha1').update(s).digest('hex');
async function lag() {
  const m = Number(process.env.ZP_STORE_LAG_MS || 0);
  if (m > 0) await sleep(Math.random() * m);
}

/** Baca satu kunci. Hasil: { v, etag } atau null. */
export async function get(key) {
  if (fileDir()) {
    await lag();
    try {
      const s = fs.readFileSync(fname(key), 'utf8');
      return { v: JSON.parse(s), etag: etagOf(s) };
    } catch { return null; }
  }
  const s = await redis('GET', NS + key);
  return s === null ? null : { v: JSON.parse(s), etag: etagOf(s) };
}

/** Tulis satu kunci. opts: { ifNew } atau { ifMatch: etag }. Hasil true kalau tertulis. */
export async function put(key, v, opts = {}) {
  const body = JSON.stringify(v);
  if (fileDir()) {
    await lag();
    fs.mkdirSync(fileDir(), { recursive: true });
    const f = fname(key);
    // bagian di bawah ini sengaja sinkron: pemeriksaan dan penulisan tidak bisa disela
    let cur = null;
    try { cur = fs.readFileSync(f, 'utf8'); } catch { /* belum ada */ }
    if (opts.ifNew && cur !== null) return false;
    if (opts.ifMatch && (cur === null || etagOf(cur) !== opts.ifMatch)) return false;
    fs.writeFileSync(f, body);
    return true;
  }
  if (opts.ifNew) return (await redis('SET', NS + key, body, 'NX')) !== null;
  if (opts.ifMatch) return (await redis('EVAL', CAS, 1, NS + key, opts.ifMatch, body)) === 1;
  await redis('SET', NS + key, body);
  return true;
}

export async function del(key) {
  if (fileDir()) { try { fs.unlinkSync(fname(key)); } catch { /* sudah tidak ada */ } return; }
  await redis('DEL', NS + key);
}

/** Daftar semua kunci berawalan prefix. */
export async function list(prefix) {
  if (fileDir()) {
    try {
      return fs.readdirSync(fileDir()).map((f) => Buffer.from(f, 'base64url').toString()).filter((k) => k.startsWith(prefix)).sort();
    } catch { return []; }
  }
  const out = new Set();
  let cur = '0';
  do {
    const [next, keys] = await redis('SCAN', cur, 'MATCH', NS + prefix + '*', 'COUNT', 500);
    keys.forEach((k) => out.add(k.slice(NS.length)));
    cur = String(next);
  } while (cur !== '0');
  return [...out].sort();
}

/**
 * Ubah satu kunci dengan aman walau ada yang menulis bersamaan.
 * fn(doc) boleh dijalankan lebih dari sekali, jadi tidak boleh punya efek samping di luar doc.
 * fn mengembalikan { doc, out }. Tanpa doc = tidak ada yang ditulis. Hasil fungsi ini adalah out.
 */
export async function mutate(key, fn, init = null) {
  for (let i = 0; i < 10; i++) {
    const cur = await get(key);
    const base = cur ? cur.v : (typeof init === 'function' ? init() : init);
    const r = (await fn(structuredClone(base))) || {};
    if (r.doc === undefined) return r.out;
    let ok;
    if (!cur) ok = await put(key, r.doc, { ifNew: true });
    else if (cur.etag) ok = await put(key, r.doc, { ifMatch: cur.etag });
    else ok = await put(key, r.doc);
    if (ok) return r.out;
    await sleep(10 + Math.random() * 50 * (i + 1));
  }
  throw new Error('Penyimpanan sedang sibuk (konflik tulis pada ' + key + '). Coba lagi.');
}
