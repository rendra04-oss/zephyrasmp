import { adapt } from '../lib/vercel.mjs';
import { guard, json, requireMethod, ApiError, cfg, now, ipHash, rateHit } from '../lib/boot.mjs';
import { orderFresh, orderGet, orderPublic, orderCheckGateway, orderDeliver, CODE_RE } from '../lib/orders.mjs';

const handler = guard(async (req, ctx) => {
  requireMethod(req, 'GET');
  const code = String(new URL(req.url).searchParams.get('code') ?? '').trim().toUpperCase();
  if (!CODE_RE.test(code)) throw new ApiError('Kode pesanan tidak valid. Contoh: ZP-AB12CD34', 422);
  if (!(await rateHit('st/' + (await ipHash(req, ctx)), 120, 300))) throw new ApiError('Terlalu sering mengecek. Tunggu sebentar.', 429);
  let o = await orderFresh(code);
  if (!o) throw new ApiError('Pesanan tidak ditemukan.', 404);
  if (o.status === 'pending') { await orderCheckGateway(o, req); o = await orderGet(code); }
  // Cadangan kalau jadwal otomatis belum jalan: pembeli yang membuka halaman ini ikut memicu pengiriman ulang
  if (o.status === 'paid' && o.next_retry_at !== null && o.next_retry_at !== undefined && o.next_retry_at <= now()) {
    await orderDeliver(code);
    o = await orderGet(code);
  }
  return json({ ok: true, order: orderPublic(o, true), sim: cfg().gateway === 'sim', now: now() });
});

export default adapt(handler);
