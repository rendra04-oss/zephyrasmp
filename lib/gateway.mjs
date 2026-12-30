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

/* ===== Midtrans Core API, QRIS (sesuai dokumentasi resmi docs.midtrans.com) ===== */
class MidtransGateway {
  constructor() {
    this.c = cfg().midtrans;
    if (!this.c.serverKey) throw new Error('Isi environment variable: MIDTRANS_SERVER_KEY');
  }
  name() { return 'midtrans'; }
  base() { return this.c.sandbox ? 'https://api.sandbox.midtrans.com' : 'https://api.midtrans.com'; }
  auth() { return { Authorization: 'Basic ' + Buffer.from(this.c.serverKey + ':').toString('base64'), 'Content-Type': 'application/json' }; }

  async create(o, p) {
    const amount = Math.trunc(o.amount);
    const body = JSON.stringify({
      payment_type: 'qris',
      transaction_details: { order_id: o.code, gross_amount: amount },
      qris: { acquirer: 'gopay' },
      item_details: [{ id: p.key, price: amount, quantity: 1, name: ('Rank ' + p.name + ' (' + o.player + ')').slice(0, 50) }],
      customer_details: { first_name: String(o.player || 'Pemain').slice(0, 20) },
    });
    const r = await httpJson('POST', this.base() + '/v2/charge', this.auth(), body);
    const d = r.json;
    if (!d || Number(d.status_code) >= 400) throw new Error('Midtrans menolak: ' + ((d && d.status_message) || 'HTTP ' + r.code));
    const act = (d.actions || []).find((a) => a.name === 'generate-qr-code-v2' || a.name === 'generate-qr-code');
    if (!act) throw new Error('Midtrans tidak mengirim QR untuk pesanan ini. Cek MIDTRANS_SANDBOX sesuai jenis Server Key.');
    return { ref: String(d.transaction_id || ''), qr_url: act.url, qr_string: null, checkout_url: null, expires_at: o.expires_at };
  }

  async parseWebhook(raw) {
    let j = null;
    try { j = JSON.parse(raw); } catch { throw new ApiError('Data tidak valid.', 400); }
    if (!j || typeof j !== 'object' || !j.order_id) throw new ApiError('Data tidak lengkap.', 400);
    const calc = crypto.createHash('sha512').update(String(j.order_id) + String(j.status_code) + String(j.gross_amount) + this.c.serverKey).digest('hex');
    if (!j.signature_key || calc !== String(j.signature_key)) throw new ApiError('Tanda tangan tidak cocok.', 403);
    const map = { capture: 'paid', settlement: 'paid', deny: 'failed', cancel: 'failed', failure: 'failed', expire: 'expired', pending: 'ignore' };
    return {
      code: String(j.order_id),
      status: map[String(j.transaction_status || '')] || 'ignore',
      amount: j.gross_amount !== undefined ? Math.trunc(Number(j.gross_amount)) : null,
      ref: String(j.transaction_id || ''),
      reply: { success: true },
    };
  }

  async status(o) {
    const r = await httpJson('GET', this.base() + '/v2/' + encodeURIComponent(o.code) + '/status', this.auth(), undefined, 10);
    const d = r.json;
    if (!d || Number(d.status_code) >= 400) return null;
    const map = { capture: 'paid', settlement: 'paid', deny: 'failed', cancel: 'failed', failure: 'failed', expire: 'expired', pending: 'unpaid' };
    return { status: map[String(d.transaction_status || '')] || 'unpaid', amount: d.gross_amount !== undefined ? Math.trunc(Number(d.gross_amount)) : null, ref: String(d.transaction_id || '') };
  }
}

/* ===== Saweria (HTTP Webhook resmi + link pembayaran) ===== */
class SaweriaGateway {
  constructor() {
    this.c = cfg().saweria;
    if (!this.c.username || !this.c.streamKey) {
      throw new Error('Isi environment variable: SAWERIA_USERNAME dan SAWERIA_STREAM_KEY');
    }
  }
  name() { return 'saweria'; }

  async create(o) {
    return {
      ref: 'SWR-' + o.code,
      qr_string: null,
      qr_url: null,
      checkout_url: 'https://saweria.co/' + encodeURIComponent(this.c.username),
      expires_at: o.expires_at,
    };
  }

  async parseWebhook(raw, headers) {
    let j = null;
    try { j = JSON.parse(raw); } catch { throw new ApiError('Data tidak valid.', 400); }
    if (!j || typeof j !== 'object') throw new ApiError('Data tidak lengkap.', 400);

    const sig = String(headers['saweria-callback-signature'] || '');
    const msg =
      String(j.version ?? '') +
      String(j.id ?? '') +
      String(j.amount_raw ?? '') +
      String(j.donator_name ?? '') +
      String(j.donator_email ?? '');
    const calc = crypto.createHmac('sha256', this.c.streamKey).update(msg).digest('hex');

    const a = Buffer.from(calc);
    const b = Buffer.from(sig);
    if (!sig || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new ApiError('Tanda tangan Saweria tidak cocok.', 403);
    }

    const match = String(j.message || '').toUpperCase().match(/\bZP-[A-Z0-9]{8}\b/);
    if (!match) return { status: 'ignore', reply: { success: true } };

    return {
      code: match[0],
      status: 'paid',
      amount: j.amount_raw !== undefined && j.amount_raw !== null ? Math.trunc(Number(j.amount_raw)) : null,
      ref: String(j.id || ''),
      reply: { success: true },
    };
  }

  async status() { return null; }
}

export function gateway() {
  switch (cfg().gateway) {
    case 'saweria': return new SaweriaGateway();
    case 'tripay': return new TripayGateway();
    case 'midtrans': return new MidtransGateway();
    case 'sim': return new SimGateway();
  }
  throw new Error('GATEWAY "' + cfg().gateway + '" belum dikenal. Isi "sim", "saweria", "tripay", atau "midtrans".');
}
