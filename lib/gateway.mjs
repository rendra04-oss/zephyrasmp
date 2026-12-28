/* Penghubung ke payment gateway. Mau ganti gateway? Tambah satu class di sini yang mengisi empat fungsi ini. */
import crypto from 'node:crypto';
import { cfg, ApiError, siteUrl } from './boot.mjs';

/*  create(order, product, req)  -> { ref, qr_string / qr_url / checkout_url, expires_at }
    parseWebhook(raw, headers)   -> { code, status: paid|failed|expired|ignore, amount, ref, reply }  (salah tanda tangan = ApiError)
    status(order)                -> { status, amount, ref } atau null kalau tidak didukung */

export async function httpJson(method, url, headers, body, timeoutSec = 15) {
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), timeoutSec * 1000);
  try {
    const res = await fetch(url, { method, headers, body, signal: ac.signal, redirect: 'manual' });
    const raw = await res.text();
    let j = null;
    try { j = JSON.parse(raw); } catch { /* bukan JSON */ }
    return { code: res.status, json: j && typeof j === 'object' ? j : null, raw };
  } catch (e) {
    throw new Error('Koneksi gagal: ' + (e && e.name === 'AbortError' ? 'waktu habis' : (e && e.cause && e.cause.code) || (e && e.message)));
  } finally { clearTimeout(tm); }
}

/* ===== Simulasi: tidak ada uang asli, rank tidak dikirim ke server ===== */
class SimGateway {
  name() { return 'sim'; }
  async create(o) {
    return {
      ref: 'SIM-' + o.code,
      qr_string: 'ZEPHYRA-SIMULASI|' + o.code + '|' + o.amount + '|TIDAK-ADA-UANG-ASLI|' + crypto.createHash('sha256').update(o.code).digest('hex').slice(0, 24),
      expires_at: o.expires_at,
    };
  }
  async parseWebhook() { throw new ApiError('Mode simulasi tidak memakai webhook.', 400); }
  async status() { return null; }
}

/* ===== Tripay (sesuai dokumentasi resmi tripay.co.id/developer) ===== */
class TripayGateway {
  constructor() {
    this.c = cfg().tripay;
    const miss = [['apiKey', 'TRIPAY_API_KEY'], ['privateKey', 'TRIPAY_PRIVATE_KEY'], ['merchantCode', 'TRIPAY_MERCHANT_CODE']].filter(([k]) => !this.c[k]);
    if (miss.length) throw new Error('Isi environment variable: ' + miss.map((m) => m[1]).join(', '));
  }
  name() { return 'tripay'; }
  base() { return this.c.base || (this.c.sandbox ? 'https://tripay.co.id/api-sandbox/' : 'https://tripay.co.id/api/'); }
  auth() { return { Authorization: 'Bearer ' + this.c.apiKey }; }

  async create(o, p, req) {
    const site = siteUrl(req);
    if (!site) throw new Error('Isi SITE_URL (contoh: https://zephyrasmpnew.vercel.app) sebelum memakai Tripay.');
    const amount = Math.trunc(o.amount);
    const f = new URLSearchParams();
    f.set('method', this.c.method);
    f.set('merchant_ref', o.code);
    f.set('amount', String(amount));
    f.set('customer_name', o.player);
    f.set('customer_email', this.c.email);
    f.set('customer_phone', this.c.phone);
    f.set('order_items[0][sku]', p.key);
    f.set('order_items[0][name]', 'Rank ' + p.name + ' (' + o.player + ')');
    f.set('order_items[0][price]', String(amount));
    f.set('order_items[0][quantity]', '1');
    f.set('callback_url', site + '/api/webhook');
    f.set('return_url', site + '/#pesanan/' + o.code);
    f.set('expired_time', String(Math.trunc(o.expires_at)));
    f.set('signature', crypto.createHmac('sha256', this.c.privateKey).update(this.c.merchantCode + o.code + amount).digest('hex'));
    const r = await httpJson('POST', this.base() + 'transaction/create', { ...this.auth(), 'Content-Type': 'application/x-www-form-urlencoded' }, f.toString());
    const d = r.json && r.json.data;
    if (!r.json || !r.json.success || !d || typeof d !== 'object') throw new Error('Tripay menolak: ' + ((r.json && r.json.message) || 'HTTP ' + r.code));
    if (!d.qr_string && !d.qr_url && !d.checkout_url) throw new Error('Tripay tidak mengirim QR. Cek kode metode QRIS (TRIPAY_METHOD).');
    return {
      ref: String(d.reference || ''),
      qr_string: d.qr_string || null, qr_url: d.qr_url || null, checkout_url: d.checkout_url || null,
      expires_at: Number(d.expired_time || o.expires_at),
    };
  }

  async parseWebhook(raw, headers) {
    const sig = String(headers['x-callback-signature'] || '');
    const calc = crypto.createHmac('sha256', this.c.privateKey).update(raw).digest('hex');
    const a = Buffer.from(calc), b = Buffer.from(sig);
    if (!sig || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new ApiError('Tanda tangan tidak cocok.', 403);
    if ((headers['x-callback-event'] || '') !== 'payment_status') return { status: 'ignore', reply: { success: true } };
    let j = null;
    try { j = JSON.parse(raw); } catch { /* ditolak di bawah */ }
    if (!j || typeof j !== 'object' || !j.merchant_ref) throw new ApiError('Data tidak lengkap.', 400);
    const map = { PAID: 'paid', FAILED: 'failed', EXPIRED: 'expired' };
    return {
      code: String(j.merchant_ref),
      status: map[String(j.status || '')] || 'ignore',
      amount: j.total_amount !== undefined && j.total_amount !== null ? Math.trunc(Number(j.total_amount)) : null,
      ref: String(j.reference || ''),
      reply: { success: true },
    };
  }

  async status(o) {
    if (!o.gateway_ref) return null;
    const r = await httpJson('GET', this.base() + 'transaction/detail?' + new URLSearchParams({ reference: o.gateway_ref }), this.auth(), undefined, 10);
    const d = r.json && r.json.data;
    if (!r.json || !r.json.success || !d || typeof d !== 'object') return null;
    if (d.merchant_ref !== o.code) return null;
    const map = { PAID: 'paid', FAILED: 'failed', EXPIRED: 'expired' };
    return { status: map[String(d.status || '')] || 'unpaid', amount: d.amount !== undefined ? Math.trunc(Number(d.amount)) : null, ref: String(d.reference || '') };
  }
}

export function gateway() {
  switch (cfg().gateway) {
    case 'tripay': return new TripayGateway();
    case 'sim': return new SimGateway();
  }
  throw new Error('GATEWAY "' + cfg().gateway + '" belum dikenal. Isi "sim" atau "tripay".');
}
