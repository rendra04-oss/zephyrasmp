/* Penghubung ke payment gateway: mode simulasi (sim) dan Saweria QRIS Dinamis (saweria). */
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

/* ===== Saweria QRIS Dinamis (backend unofficial + HTTP Webhook resmi) ===== */
let _saweriaUserCache = { username: '', id: '' };

class SaweriaGateway {
  constructor() {
    this.c = cfg().saweria;
    if (!this.c.username || !this.c.streamKey) {
      throw new Error('Isi environment variable: SAWERIA_USERNAME dan SAWERIA_STREAM_KEY');
    }
  }
  name() { return 'saweria'; }

  async resolveUserId() {
    if (this.c.userId) return this.c.userId;
    if (_saweriaUserCache.username === this.c.username && _saweriaUserCache.id) {
      return _saweriaUserCache.id;
    }
    const res = await fetch('https://saweria.co/' + encodeURIComponent(this.c.username), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Mobile Safari/537.36',
        Accept: 'text/html',
      },
    });
    const html = await res.text();
    const m = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    if (!m) throw new Error('Gagal membaca ID akun Saweria (mungkin terblokir). Isi SAWERIA_USER_ID di Environment Variables Vercel.');
    let nextData = null;
    try { nextData = JSON.parse(m[1]); } catch { throw new Error('Format data Saweria tidak dikenali.'); }
    const uid = nextData?.props?.pageProps?.data?.id;
    if (!uid) throw new Error('User ID Saweria tidak ditemukan untuk username ' + this.c.username);
    _saweriaUserCache = { username: this.c.username, id: String(uid) };
    return String(uid);
  }

  async create(o, p) {
    const amount = Math.trunc(o.amount);
    if (amount < 1000) throw new Error('Minimal pembayaran QRIS Saweria adalah Rp1.000.');
    const userId = await this.resolveUserId();
    const body = JSON.stringify({
      agree: true,
      notUnderage: true,
      amount,
      currency: 'IDR',
      payment_type: 'qris',
      vote: '',
      message: `${o.code} - ${p.name} (${o.player})`.slice(0, 140),
      customer_info: {
        first_name: String(o.player || 'Pembeli').slice(0, 30),
        email: 'order-' + o.code.toLowerCase() + '@zephyrasmp.my.id',
        phone: '',
      },
    });
    const r = await httpJson(
      'POST',
      'https://backend.saweria.co/donations/' + encodeURIComponent(userId),
      {
        Origin: 'https://saweria.co',
        Referer: 'https://saweria.co/' + encodeURIComponent(this.c.username),
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Mobile Safari/537.36',
      },
      body,
      15
    );
    const d = r.json && r.json.data;
    if (!d || !d.id || !d.qr_string) {
      throw new Error('Saweria gagal membuat QRIS (HTTP ' + r.code + '): ' + (r.json?.message || r.raw.slice(0, 120)));
    }
    return {
      ref: String(d.id),
      qr_string: String(d.qr_string),
      qr_url: null,
      checkout_url: 'https://saweria.co/qris/' + encodeURIComponent(String(d.id)),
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

  async status(o) {
    if (!o.gateway_ref || String(o.gateway_ref).startsWith('SWR-')) return null;
    const r = await httpJson(
      'GET',
      'https://backend.saweria.co/donations/qris/' + encodeURIComponent(String(o.gateway_ref)),
      {
        Origin: 'https://saweria.co',
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Mobile Safari/537.36',
      },
      undefined,
      10
    );
    const d = r.json && r.json.data;
    if (!d || typeof d !== 'object') return null;
    if (d.qr_string === '') {
      return {
        status: 'paid',
        amount: d.amount_raw !== undefined ? Math.trunc(Number(d.amount_raw)) : null,
        ref: String(d.id || o.gateway_ref),
      };
    }
    return {
      status: 'unpaid',
      amount: d.amount_raw !== undefined ? Math.trunc(Number(d.amount_raw)) : null,
      ref: String(d.id || o.gateway_ref),
    };
  }
}

export function gateway() {
  switch (cfg().gateway) {
    case 'saweria': return new SaweriaGateway();
    case 'sim': return new SimGateway();
  }
  throw new Error('GATEWAY "' + cfg().gateway + '" belum dikenal. Isi "sim" atau "saweria".');
}
