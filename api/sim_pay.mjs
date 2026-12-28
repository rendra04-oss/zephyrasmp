import { adapt } from '../lib/vercel.mjs';
import { guard, json, requireMethod, ApiError, bodyJson, cfg } from '../lib/boot.mjs';
import { orderGet, orderMarkPaid, orderDeliver, orderPublic } from '../lib/orders.mjs';

/* Hanya hidup di mode simulasi. Di mode sungguhan alamat ini menolak semuanya. */
const handler = guard(async (req) => {
  requireMethod(req, 'POST');
  if (cfg().gateway !== 'sim') throw new ApiError('Tidak tersedia.', 404);
  const code = String((await bodyJson(req)).code ?? '').trim().toUpperCase();
  const o = await orderGet(code);
  if (!o) throw new ApiError('Pesanan tidak ditemukan.', 404);
  if ((await orderMarkPaid(code, o.amount, 'SIM', 'sim')) === 'ok') await orderDeliver(code);
  return json({ ok: true, order: orderPublic(await orderGet(code)) });
});

export default adapt(handler);
