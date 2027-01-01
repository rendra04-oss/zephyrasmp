/* Pesanan: dibuat, dibayar, dipasang. Satu pesanan = satu berkas "order/KODE". Daftar ringkas per bulan di "oidx/AAAA-BB". */
import crypto from 'node:crypto';
import * as S from './store.mjs';
import { cfg, ApiError, now, monthKey, appLog, ipHash, rateHit } from './boot.mjs';
import { gateway } from './gateway.mjs';
import { deliveryRun } from './delivery.mjs';
import { productGet, productSellable } from './products.mjs';

export const CODE_RE = /^ZP-[A-Z0-9]{8}$/;

/* ===== nick ===== */
export function playerNormalize(edition, raw) {
  const n = String(raw).replace(/\s+/gu, ' ').trim();
  if (edition === 'bedrock') return /^[A-Za-z0-9_ ]{3,16}$/.test(n) ? n : null;
  return /^[A-Za-z0-9_]{3,16}$/.test(n) ? n : null;
}

/* ===== penyimpanan pesanan ===== */
const ev = (o, actor, action, detail = '') => {
  (o.events = o.events || []).push({ ts: now(), actor, action, detail: String(detail).slice(0, 300) });
  if (o.events.length > 40) o.events = o.events.slice(-40);
};

export async function orderGet(code) {
  const c = String(code || '').trim().toUpperCase();
  if (!CODE_RE.test(c)) return null;
  const r = await S.get('order/' + c);
  return r ? r.v : null;
}

/* fn(order) -> { doc, out }. Tanpa doc = tidak ditulis. Untuk kode yang tidak ada, fn menerima null. */
export async function orderUpdate(code, fn) {
  const c = String(code).toUpperCase();
  return S.mutate('order/' + c, (o) => fn(o));
}

const rowOf = (o) => ({
  code: o.code, ts: o.created_at, player: o.player, edition: o.edition, product_key: o.product_key, product_name: o.product_name,
  amount: o.amount, status: o.status, gateway: o.gateway, paid_at: o.paid_at, expires_at: o.expires_at, attempts: o.attempts, next_retry_at: o.next_retry_at,
});

/* Samakan daftar ringkas dengan isi pesanan terbaru. Kalau gagal, pesanan tetap aman. */
export async function indexSync(code) {
  const c = String(code).toUpperCase();
  try {
    const first = await S.get('order/' + c);
    if (!first) return;
    await S.mutate('oidx/' + monthKey(first.v.created_at), async (d) => {
      const fresh = await S.get('order/' + c);
      if (!fresh) return {};
      const doc = d || { rows: [] };
      const i = doc.rows.findIndex((r) => r.code === c);
      if (i >= 0) doc.rows[i] = rowOf(fresh.v); else doc.rows.push(rowOf(fresh.v));
      return { doc };
    });
  } catch (e) { await appLog('INDEX gagal ' + c + ': ' + e.message); }
}

/* Baris ringkas beberapa bulan terakhir (terbaru dulu) */
export async function recentRows(months = 2) {
  const keys = (await S.list('oidx/')).slice(-months);
  const docs = await Promise.all(keys.map((k) => S.get(k)));
  return docs.filter(Boolean).flatMap((d) => d.v.rows).sort((a, b) => b.ts - a.ts);
}
export async function allRows() {
  const keys = await S.list('oidx/');
  const docs = await Promise.all(keys.map((k) => S.get(k)));
  return docs.filter(Boolean).flatMap((d) => d.v.rows).sort((a, b) => b.ts - a.ts);
}

/* Status yang tampil: pending yang lewat batas dianggap kedaluwarsa */
export const effStatus = (o, t = now()) => (o.status === 'pending' && o.expires_at < t ? 'expired' : o.status);

async function newDoc(base) {
  for (let i = 0; i < 6; i++) {
    const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = 'ZP-';
    for (let k = 0; k < 8; k++) code += a[crypto.randomInt(a.length)];
    const doc = { ...base, code, events: [] };
    if (await S.put('order/' + code, doc, { ifNew: true })) return doc;
  }
  throw new Error('Gagal membuat kode pesanan unik.');
}

export async function orderCreate(req, ctx, pkey, player, edition) {
  const p = await productGet(pkey);
  if (!p || !productSellable(p)) throw new ApiError('Rank ini belum dijual.', 409);
  edition = edition === 'bedrock' ? 'bedrock' : 'java';
  const name = playerNormalize(edition, player);
  if (name === null) {
    throw new ApiError(edition === 'bedrock'
      ? 'Nick Bedrock harus 3 sampai 16 karakter: huruf, angka, spasi, atau garis bawah.'
      : 'Nick Java harus 3 sampai 16 karakter: huruf, angka, atau garis bawah.', 422);
  }
  const t = now();
  for (const r of await recentRows(2)) {
    if (r.status === 'pending' && r.product_key === pkey && r.player === name && r.edition === edition && r.expires_at > t) {
      const old = await orderGet(r.code);
      if (old && old.status === 'pending' && old.expires_at > t) return old;
    }
  }
  const ih = await ipHash(req, ctx);
  if (!(await rateHit('ord/' + ih, cfg().ordersPerIp, 900))) throw new ApiError('Terlalu banyak pesanan dari jaringan ini. Coba lagi beberapa menit lagi.', 429);

  const gw = gateway();
  const exp = t + cfg().expiryMin * 60;
  let o = await newDoc({
    product_key: p.key, product_name: p.name, player: name, edition, amount: p.price, status: 'pending', gateway: gw.name(), gateway_ref: null,
    pay: null, created_at: t, expires_at: exp, paid_at: null, delivered_at: null, attempts: 0, last_error: null, next_retry_at: null, lock_until: null, ip_hash: ih,
  });
  try {
    const pay = await gw.create(o, p, req);
    o = await orderUpdate(o.code, (d) => {
      d.gateway_ref = pay.ref || null; d.pay = pay; d.expires_at = Number(pay.expires_at || exp);
      ev(d, 'system', 'order_created', `${p.key} ${name} ${edition}`);
      return { doc: d, out: d };
    });
  } catch (e) {
    await orderUpdate(o.code, (d) => { d.status = 'failed'; d.last_error = String(e.message).slice(0, 300); ev(d, 'system', 'create_failed', e.message); return { doc: d }; });
    await indexSync(o.code);
    await appLog(`GATEWAY create gagal untuk ${o.code}: ${e.message}`);
    throw new ApiError('Pembayaran belum bisa dibuat. Coba lagi sebentar lagi atau hubungi owner.', 502);
  }
  await indexSync(o.code);
  return o;
}

/* Data yang boleh dilihat pembeli. Pesan error internal tidak ikut. */
export function orderPublic(o, withPay = false) {
  let hint = '';
  if (o.status === 'paid' && o.last_error) hint = /could not be found|not found|no such|unknown/i.test(String(o.last_error)) ? 'player_unknown' : 'retrying';
  const r = {
    code: o.code, product: o.product_name, key: o.product_key, player: o.player, edition: o.edition, amount: o.amount,
    status: effStatus(o), hint, created_at: o.created_at, expires_at: o.expires_at, paid_at: o.paid_at ?? null, delivered_at: o.delivered_at ?? null,
  };
  if (withPay && r.status === 'pending' && o.pay) {
    r.pay = { qr_string: o.pay.qr_string || null, qr_url: o.pay.qr_url || null, checkout_url: o.pay.checkout_url || null, manual: !!o.pay.manual };
  }
  return r;
}

/* Simpan status kedaluwarsa kalau sudah lewat batas. Hasil: pesanan terbaru. */
export async function orderFresh(code) {
  const o = await orderGet(code);
  if (!o || effStatus(o) === o.status) return o;
  const n = await orderUpdate(o.code, (d) => {
    if (d.status === 'pending' && d.expires_at < now()) { d.status = 'expired'; return { doc: d, out: d }; }
    return { out: d };
  });
  await indexSync(o.code);
  return n;
}

/* Tandai dibayar satu kali saja (aman kalau webhook datang berkali-kali). Hasil: ok | dup | mismatch | missing */
export async function orderMarkPaid(code, paidAmount, ref, src) {
  const res = await orderUpdate(code, (o) => {
    if (!o) return { out: 'missing' };
    if (o.status === 'paid' || o.status === 'delivered') return { out: 'dup' };
    if (paidAmount !== null && paidAmount !== undefined && paidAmount < o.amount) {
      ev(o, src, 'amount_mismatch', `dibayar ${paidAmount}, seharusnya ${o.amount}`);
      return { doc: o, out: 'mismatch' };
    }
    const t = now();
    o.status = 'paid'; o.paid_at = t; o.next_retry_at = t;
    if (ref) o.gateway_ref = ref;
    ev(o, src, 'paid', ref ? 'ref=' + ref : '');
    return { doc: o, out: 'ok' };
  });
  if (res === 'mismatch') await appLog(`AMOUNT MISMATCH ${code}: dibayar kurang dari harga`);
  if (res === 'ok' || res === 'mismatch') await indexSync(code);
  return res;
}

export const backoffSeconds = (attempts) => [30, 120, 300, 900, 3600, 10800, 21600, 43200][attempts - 1] ?? null;   // lewat 8 percobaan: berhenti otomatis, perlu dicek admin

/* Pasang rank. Aman dipanggil bersamaan: hanya satu proses yang berhasil mengunci. */
export async function orderDeliver(code, actor = 'system') {
  const t = now();
  const o = await orderUpdate(code, (d) => {
    if (!d || d.status !== 'paid' || (d.lock_until && d.lock_until >= t)) return { out: null };
    d.lock_until = t + 60;
    return { doc: d, out: d };
  });
  if (!o) return { ok: false, msg: 'Pesanan tidak perlu dikirim atau sedang diproses.' };
  let r;
  try {
    const p = await productGet(o.product_key);
    if (!p) throw new Error('Produk sudah dihapus dari toko.');
    r = await deliveryRun(o, p);
  } catch (e) { r = { ok: false, out: e.message }; }
  const out = await orderUpdate(code, (d) => {
    const n = (d.attempts || 0) + 1;
    d.attempts = n; d.lock_until = null;
    if (r.ok) {
      d.status = 'delivered'; d.delivered_at = now(); d.last_error = null; d.next_retry_at = null;
      ev(d, actor, 'delivered', String(r.out || '').slice(0, 200));
    } else {
      const nx = backoffSeconds(n);
      d.last_error = String(r.out).slice(0, 300); d.next_retry_at = nx !== null ? now() + nx : null;
      ev(d, actor, 'delivery_failed', `#${n} ${String(r.out).slice(0, 200)}`);
    }
    return { doc: d, out: true };
  });
  void out;
  await indexSync(code);
  if (r.ok) return { ok: true, msg: 'Rank terpasang.' };
  await appLog(`DELIVERY gagal ${o.code}: ${r.out}`);
  return { ok: false, msg: String(r.out) };
}

/* Kirim ulang yang tertunda + bersihkan yang kedaluwarsa. Dipanggil jadwal otomatis. */
export async function orderProcessDue(limit = 5) {
  const t = now();
  const rows = await recentRows(2);
  for (const r of rows.filter((x) => x.status === 'pending' && x.expires_at < t).slice(0, 25)) await orderFresh(r.code);
  const due = rows.filter((x) => x.status === 'paid' && x.next_retry_at !== null && x.next_retry_at !== undefined && x.next_retry_at <= t)
    .sort((a, b) => a.next_retry_at - b.next_retry_at).slice(0, limit);
  let n = 0;
  for (const r of due) {
    const o = await orderGet(r.code);
    if (o && o.status === 'paid' && o.next_retry_at !== null && o.next_retry_at <= now()) { await orderDeliver(r.code); n++; }
  }
  return n;
}

/* Tanya gateway langsung kalau webhook belum sampai. Dibatasi sekali per 10 detik per pesanan. */
export async function orderCheckGateway(o, req) {
  if (o.status !== 'pending' || now() - o.created_at < 20) return;
  if (!(await rateHit('chk/' + o.code, 1, 10))) return;
  try {
    const r = await gateway().status(o);
    if (r && r.status === 'paid') {
      if ((await orderMarkPaid(o.code, r.amount ?? null, r.ref || '', 'gateway-check')) === 'ok') await orderDeliver(o.code);
    }
  } catch (e) { await appLog(`GATEWAY status gagal ${o.code}: ${e.message}`); }
}

/* Pembelian terbaru untuk beranda: nick disamarkan */
export async function recentPurchases(n = 6) {
  const rows = (await recentRows(2)).filter((r) => (r.status === 'paid' || r.status === 'delivered') && r.gateway !== 'sim' && r.paid_at)
    .sort((a, b) => b.paid_at - a.paid_at).slice(0, n);
  return rows.map((r) => ({ player: r.player.slice(0, 2) + '*'.repeat(Math.max(2, Math.min(6, r.player.length - 2))), rank: r.product_name, at: r.paid_at }));
}

/* Catat kejadian pada satu pesanan (untuk tindakan admin) */
export async function orderEvent(code, actor, action, detail = '') {
  await orderUpdate(code, (o) => { if (!o) return {}; ev(o, actor, action, detail); return { doc: o }; });
}
