import { adapt } from '../lib/vercel.mjs';
import { guard, json, requireMethod, bodyJson, cfg, now } from '../lib/boot.mjs';
import { orderCreate, orderPublic } from '../lib/orders.mjs';

const handler = guard(async (req, ctx) => {
  requireMethod(req, 'POST');
  const b = await bodyJson(req);
  const o = await orderCreate(req, ctx, String(b.product ?? ''), String(b.player ?? ''), String(b.edition ?? 'java'));
  return json({ ok: true, order: orderPublic(o, true), sim: cfg().gateway === 'sim', now: now() });
});

export default adapt(handler);
