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
  }
  throw new Error('GATEWAY "' + cfg().gateway + '" belum dikenal. Isi "sim", "manual", atau "fluxpay".');
}
