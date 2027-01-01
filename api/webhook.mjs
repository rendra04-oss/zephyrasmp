import { adapt } from '../lib/vercel.mjs';
import { guard, json, requireMethod, ApiError, appLog, clientIp, sleep } from '../lib/boot.mjs';
import { gateway } from '../lib/gateway.mjs';
import { orderMarkPaid, orderDeliver, orderUpdate, indexSync } from '../lib/orders.mjs';

/* Alamat ini (https://DOMAINMU/api/webhook) dimasukkan ke pengaturan callback di dashboard gateway. */
const handler = guard(async (req, ctx) => {
  requireMethod(req, 'POST');
  const raw = (await req.text()).slice(0, 65536);
  const headers = {};
  req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });

  let r;
  try {
    r = await gateway().parseWebhook(raw, headers, new URL(req.url));
  } catch (e) {
    if (e instanceof ApiError) await appLog('WEBHOOK ditolak: ' + e.message + ' dari ' + clientIp(req, ctx));
    throw e;
  }
  const code = String(r.code || '').toUpperCase();
  if (r.status === 'paid') {
    const res = await orderMarkPaid(code, r.amount ?? null, String(r.ref || ''), 'webhook');
    if (res === 'ok') {
      // pasang rank; kalau lama, jawab gateway dulu (maks 5 detik) dan biarkan sisanya jalan di belakang
      const job = orderDeliver(code).catch((e) => appLog('DELIVER error ' + code + ': ' + e.message));
      if (ctx.waitUntil) ctx.waitUntil(job);
      await Promise.race([job, sleep(5000)]);
    }
  } else if (r.status === 'expired' || r.status === 'failed') {
    const st = r.status;
    const changed = await orderUpdate(code, (o) => (o && o.status === 'pending' ? { doc: { ...o, status: st }, out: true } : { out: false }));
    if (changed) await indexSync(code);
  }
  return json(r.reply || { success: true });
});

export default adapt(handler);
