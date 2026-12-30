/* Dasar aplikasi: pengaturan dari Environment Variables Vercel, helper, batas laju, catatan. */
import crypto from 'node:crypto';
import * as S from './store.mjs';

export class ApiError extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

const E = (k, d = '') => { const v = process.env[k]; return v === undefined || String(v).trim() === '' ? d : String(v).trim(); };
const BOOL = (k, d) => ['true', '1', 'ya', 'yes'].includes(E(k, d ? 'true' : 'false').toLowerCase());

/* Dibaca setiap kali dipanggil, jadi perubahan env var langsung berlaku setelah deploy ulang. */
export function cfg() {
  const bp = process.env.BEDROCK_PREFIX;
  return {
    siteUrl: E('SITE_URL').replace(/\/+$/, ''),
    tzHours: Number(E('TZ_OFFSET_HOURS', '7')),
    adminPassword: E('ADMIN_PASSWORD'),
    sessionSecret: E('SESSION_SECRET'),
    gateway: E('GATEWAY', 'sim').toLowerCase(),
    delivery: E('DELIVERY', 'log').toLowerCase(),
    expiryMin: Math.max(5, Number(E('ORDER_EXPIRY_MINUTES', '15')) || 15),
    bedrockPrefix: bp === undefined ? '.' : (bp.trim().toLowerCase() === 'none' ? '' : bp.trim()),
    failPatterns: E('FAIL_PATTERNS', 'could not be found|unknown or incomplete|unknown command|does not exist|no such user|not found'),
    seedDemo: BOOL('SEED_DEMO_PRICES', true),
    ordersPerIp: Number(E('ORDERS_PER_IP', '6')) || 6,
    tripay: {
      sandbox: BOOL('TRIPAY_SANDBOX', true),
      apiKey: E('TRIPAY_API_KEY'), privateKey: E('TRIPAY_PRIVATE_KEY'), merchantCode: E('TRIPAY_MERCHANT_CODE'),
      method: E('TRIPAY_METHOD', 'QRIS2'),
      email: E('TRIPAY_CUSTOMER_EMAIL', 'pembeli@example.com'), phone: E('TRIPAY_CUSTOMER_PHONE', '081234567890'),
      base: E('TRIPAY_BASE_URL'),   // hanya untuk uji
    },
    midtrans: {
      sandbox: BOOL('MIDTRANS_SANDBOX', true),
      serverKey: E('MIDTRANS_SERVER_KEY'),
    },
    saweria: {
      username: E('SAWERIA_USERNAME', 'RaDelWish'),
      streamKey: E('SAWERIA_STREAM_KEY'),
    },
    rcon: { host: E('RCON_HOST'), port: Number(E('RCON_PORT', '25575')), password: process.env.RCON_PASSWORD || '', timeout: Number(E('RCON_TIMEOUT', '6')) },
    ptero: { panelUrl: E('PTERO_PANEL_URL'), serverId: E('PTERO_SERVER_ID'), apiKey: E('PTERO_API_KEY') },
  };
}

export const now = () => Math.floor(Date.now() / 1000);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wib = (t) => new Date((t + cfg().tzHours * 3600) * 1000);
export const dayKey = (t = now()) => wib(t).toISOString().slice(0, 10);          // 2026-12-05
export const monthKey = (t = now()) => wib(t).toISOString().slice(0, 7);        // 2026-12
export const rupiah = (n) => 'Rp' + Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');

export function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra },
  });
}
export const noContent = () => new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });

export async function bodyJson(req, limit = 16384) {
  try {
    const t = await req.text();
    if (t.length > limit) return {};
    const j = JSON.parse(t);
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}

export function requireMethod(req, m) {
  if (req.method.toUpperCase() !== m) throw new ApiError('Metode tidak diizinkan.', 405);
}

/* Bungkus endpoint: kesalahan tak terduga dicatat, pengunjung hanya melihat pesan umum */
export function guard(fn) {
  return async (req, ctx) => {
    try {
      return await fn(req, ctx || {});
    } catch (e) {
      if (e instanceof ApiError) return json({ ok: false, error: e.message }, e.status);
      await appLog('ERROR ' + (e && e.name) + ': ' + (e && e.message));
      return json({ ok: false, error: 'Terjadi kesalahan di server. Coba lagi sebentar lagi.' }, 500);
    }
  };
}

export function clientIp(req, ctx) {
  return (ctx && ctx.ip) || req.headers.get('x-nf-client-connection-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || '0.0.0.0';
}

export function siteUrl(req) {
  const c = cfg().siteUrl;
  if (c) return c;
  try { return new URL(req.url).origin; } catch { return ''; }
}

/* ---------- kunci acak penyimpanan ---------- */
let _salt = null;
export async function salt() {
  if (_salt) return _salt;
  let r = await S.get('cfg/salt');
  if (!r) {
    await S.put('cfg/salt', crypto.randomBytes(16).toString('hex'), { ifNew: true });
    r = await S.get('cfg/salt');
  }
  return (_salt = String(r.v));
}
export async function ipHash(req, ctx, extra = '') {
  return crypto.createHash('sha256').update((await salt()) + '|' + clientIp(req, ctx) + '|' + extra).digest('hex').slice(0, 16);
}

/* true = boleh lanjut, false = kena batas */
export async function rateHit(key, max, windowSec) {
  const t = now();
  return S.mutate('rl/' + key, (d) => {
    const ts = ((d && d.ts) || []).filter((x) => x > t - windowSec);
    if (ts.length >= max) return { out: false };
    ts.push(t);
    return { doc: { ts }, out: true };
  }, null);
}

/* ---------- catatan (cincin: yang lama tergeser) ---------- */
async function ring(key, line, cap) {
  try {
    await S.mutate(key, (d) => {
      const lines = (d && d.lines) || [];
      lines.push(line);
      return { doc: { lines: lines.slice(-cap) } };
    }, null);
  } catch { /* catatan tidak boleh merusak permintaan */ }
}
export async function appLog(msg) {
  const line = '[' + new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC] ' + String(msg).replace(/[\r\n]+/g, ' ').slice(0, 400);
  console.error(line);
  await ring('log/app', line, 60);
}
export async function audit(actor, action, detail = '') {
  await ring('log/audit', { ts: now(), actor, action, detail: String(detail).slice(0, 300) }, 150);
}
export async function readRing(key) {
  const r = await S.get(key);
  return (r && r.v && r.v.lines) || [];
}

export function safeEq(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
