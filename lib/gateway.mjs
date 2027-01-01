/* Penghubung ke payment gateway: mode simulasi (sim) dan FluxPay QRIS (fluxpay). */
import crypto from 'node:crypto';
import { cfg, ApiError } from './boot.mjs';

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

/* ===== Manual: tampilkan gambar QRIS statis, admin cek bukti bayar lalu klik "Tandai dibayar" di panel ===== */
class ManualGateway {
  name() { return 'manual'; }
  async create(o, p, req) {
    const origin = req ? new URL(req.url).origin : '';
    const url = cfg().manualQrisUrl || origin + '/assets/img/qris.png';
    if (!/^https:\/\//.test(url)) throw new Error('Isi MANUAL_QRIS_URL (alamat https gambar QRIS).');
    return { ref: 'MANUAL-' + o.code, qr_string: null, qr_url: url, manual: true, expires_at: o.expires_at };
  }
  async parseWebhook() { throw new ApiError('Mode manual tidak memakai webhook.', 400); }
  async status() { return null; }
}

/* ===== Saweria (QRIS per nominal). Bukan API resmi: memakai alamat backend yang dipakai halaman saweria.co, bisa berubah sewaktu-waktu.
   Lunas hanya dianggap benar kalau id transaksi dicek ulang langsung ke Saweria (webhook-nya sendiri tidak bertanda tangan). ===== */
const SW_BACK = 'https://backend.saweria.co';
const SW_FRONT = 'https://saweria.co';
const SW_HEAD = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15' };
let swUserId = null;   // id akun tidak berubah, cukup diambil sekali per instance

class SaweriaGateway {
  constructor() {
    this.c = cfg().saweria;
    const miss = [];
    if (!this.c.username) miss.push('SAWERIA_USERNAME');
    if (!this.c.webhookToken) miss.push('SAWERIA_WEBHOOK_TOKEN');
    if (miss.length) throw new Error('Isi environment variable: ' + miss.join(', '));
  }
  name() { return 'saweria'; }

  async userId() {
    if (swUserId) return swUserId;
    const r = await httpJson('GET', SW_FRONT + '/' + encodeURIComponent(this.c.username), SW_HEAD, undefined, 10);
    const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(r.raw || '');
    let id = null;
    try { id = JSON.parse(m[1]).props.pageProps.data.id; } catch { /* akun tidak ditemukan / format berubah */ }
    if (!id) throw new Error('Akun Saweria "' + this.c.username + '" tidak ditemukan atau format halamannya berubah.');
    return (swUserId = String(id));
  }

  async create(o, p) {
    const amount = Math.trunc(o.amount);
    if (amount < 10000) throw new Error('Saweria menolak nominal di bawah Rp10.000.');
    const body = JSON.stringify({
      agree: true, notUnderage: true, message: o.code, amount, payment_type: 'qris', vote: '', currency: 'IDR',
      customer_info: { first_name: String(o.player).slice(0, 30), email: this.c.email, phone: '' },
    });
    const r = await httpJson('POST', SW_BACK + '/donations/' + (await this.userId()), { ...SW_HEAD, 'Content-Type': 'application/json' }, body, 15);
    const d = r.json && r.json.data;
    if (r.code < 200 || r.code >= 300 || !d || !d.qr_string || !d.id) {
      throw new Error('Saweria menolak (HTTP ' + r.code + '): ' + ((r.json && (r.json.message || r.json.error)) || r.raw.slice(0, 160)));
    }
    return { ref: String(d.id), qr_string: String(d.qr_string), qr_url: null, checkout_url: null, expires_at: o.expires_at };
  }

  /* true = lunas, false = belum. Lempar error kalau id tidak dikenal. Aturan dari saweriaqris: qr_string kosong berarti sudah dibayar. */
  async isPaid(id) {
    const r = await httpJson('GET', SW_BACK + '/donations/qris/' + encodeURIComponent(String(id)), SW_HEAD, undefined, 10);
    if (r.code < 200 || r.code >= 300 || !r.json || !r.json.data || typeof r.json.data !== 'object') throw new Error('Transaksi Saweria tidak ditemukan (HTTP ' + r.code + ').');
    return !r.json.data.qr_string;
  }

  async parseWebhook(raw, headers, url) {
    const given = Buffer.from(String((url && url.searchParams.get('k')) || ''));
    const want = Buffer.from(this.c.webhookToken);
    if (!given.length || given.length !== want.length || !crypto.timingSafeEqual(given, want)) throw new ApiError('Token webhook salah.', 403);

    let j = null;
    try { j = JSON.parse(raw); } catch { throw new ApiError('Data tidak valid.', 400); }
    const id = String((j && j.id) || '');
    const code = (/ZP-[A-Z0-9]{8}/.exec(String((j && j.message) || '').toUpperCase()) || [])[0];
    if (!id || !code) return { status: 'ignore', reply: { success: true } };   // donasi biasa, bukan pesanan toko

    // pesanan harus milik Saweria dan id-nya sama dengan yang kita buat, lalu dicek ulang ke Saweria
    const { orderGet } = await import('./orders.mjs');
    const o = await orderGet(code);
    if (!o || o.gateway !== 'saweria' || o.gateway_ref !== id) return { status: 'ignore', reply: { success: true } };
    let paid = false;
    try { paid = await this.isPaid(id); } catch (e) { throw new ApiError('Gagal memverifikasi ke Saweria: ' + e.message, 502); }   // 502: Saweria akan mengirim ulang
    if (!paid) return { status: 'ignore', reply: { success: true } };
    return { code, status: 'paid', amount: Math.trunc(Number(j.amount_raw)) || null, ref: id, reply: { success: true } };
  }

  async status(o) {
    if (!o.gateway_ref) return null;
    const paid = await this.isPaid(o.gateway_ref);
    return { status: paid ? 'paid' : 'unpaid', amount: null, ref: String(o.gateway_ref) };
  }
}

/* ===== FluxPay (https://fluxpay.id) — Direct QRIS Charge ===== */
class FluxpayGateway {
  constructor() {
    this.c = cfg().fluxpay;
    const miss = [];
    if (!this.c.slug) miss.push('FLUXPAY_SLUG');
    if (!this.c.apiKey) miss.push('FLUXPAY_API_KEY');
    if (miss.length) throw new Error('Isi environment variable: ' + miss.join(', '));
  }
  name() { return 'fluxpay'; }
  headers(extra = {}) {
    return {
      'X-Project-Slug': this.c.slug,
      Authorization: 'Bearer ' + this.c.apiKey,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  async create(o, p) {
    const amount = Math.trunc(o.amount);
    const body = JSON.stringify({
      reference_id: o.code,
      amount,
      description: ('Rank ' + p.name + ' (' + o.player + ')').slice(0, 120),
    });
    const r = await httpJson(
      'POST',
      this.c.baseUrl + '/v1/charges/qris',
      this.headers({ 'Idempotency-Key': o.code }),
      body,
      15
    );
    const d = r.json && r.json.data;
    if (!r.json || !r.json.success || !d || !d.payment || !d.payment.qr_string) {
      throw new Error('FluxPay menolak (HTTP ' + r.code + '): ' + ((r.json && (r.json.message || r.json.error)) || r.raw.slice(0, 160)));
    }
    let exp = o.expires_at;
    if (d.expires_at) {
      const parsed = Math.floor(Date.parse(String(d.expires_at)) / 1000);
      if (Number.isFinite(parsed) && parsed > 0) exp = parsed;
    }
    return {
      ref: String(d.id || ''),
      qr_string: String(d.payment.qr_string),
      qr_url: null,
      checkout_url: null,
      expires_at: exp,
    };
  }

  async parseWebhook(raw, headers) {
    // Jika FLUXPAY_WEBHOOK_SECRET diisi, validasi tanda tangan HMAC-SHA256
    if (this.c.webhookSecret) {
      const sigRaw = String(
        headers['x-fluxpay-signature'] ||
        headers['x-webhook-signature'] ||
        headers['x-signature'] ||
        ''
      ).trim();
      const sig = sigRaw.replace(/^sha256=/i, '');
      const calc = crypto.createHmac('sha256', this.c.webhookSecret).update(raw).digest('hex');
      const a = Buffer.from(calc);
      const b = Buffer.from(sig);
      if (!sig || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new ApiError('Tanda tangan FluxPay tidak cocok.', 403);
      }
    }

    let j = null;
    try { j = JSON.parse(raw); } catch { throw new ApiError('Data tidak valid.', 400); }
    if (!j || typeof j !== 'object' || !j.data || typeof j.data !== 'object') {
      throw new ApiError('Data webhook FluxPay tidak lengkap.', 400);
    }

    const ev = String(j.event || '').toLowerCase();
    const d = j.data;
    const st = String(d.status || '').toLowerCase();
    const code = String(d.reference_id || '').toUpperCase();
    if (!code) return { status: 'ignore', reply: { success: true } };

    let status = 'ignore';
    if (ev === 'transaction.paid' || st === 'paid' || st === 'settled' || st === 'success') status = 'paid';
    else if (ev === 'transaction.expired' || st === 'expired') status = 'expired';
    else if (ev === 'transaction.failed' || st === 'failed') status = 'failed';

    return {
      code,
      status,
      amount: d.amount !== undefined && d.amount !== null ? Math.trunc(Number(d.amount)) : null,
      ref: String(d.id || ''),
      reply: { success: true },
    };
  }

  async status(o) {
    if (!o.gateway_ref) return null;
    const r = await httpJson(
      'GET',
      this.c.baseUrl + '/v1/transactions/' + encodeURIComponent(String(o.gateway_ref)),
      this.headers(),
      undefined,
      10
    );
    const d = r.json && r.json.data;
    if (!r.json || !r.json.success || !d || typeof d !== 'object') return null;
    if (d.reference_id && String(d.reference_id).toUpperCase() !== o.code) return null;
    const st = String(d.status || '').toLowerCase();
    const status = (st === 'paid' || st === 'settled' || st === 'success') ? 'paid'
      : st === 'expired' ? 'expired'
      : st === 'failed' ? 'failed'
      : 'unpaid';
    return {
      status,
      amount: d.amount !== undefined && d.amount !== null ? Math.trunc(Number(d.amount)) : null,
      ref: String(d.id || o.gateway_ref),
    };
  }
}

export function gateway() {
  switch (cfg().gateway) {
    case 'fluxpay': return new FluxpayGateway();
    case 'sim': return new SimGateway();
    case 'manual': return new ManualGateway();
    case 'saweria': return new SaweriaGateway();
  }
  throw new Error('GATEWAY "' + cfg().gateway + '" belum dikenal. Isi "sim", "manual", "saweria", atau "fluxpay".');
}
