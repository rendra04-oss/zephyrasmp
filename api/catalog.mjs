import { adapt } from '../lib/vercel.mjs';
import { guard, json, requireMethod, cfg } from '../lib/boot.mjs';
import { productList, productSellable } from '../lib/products.mjs';
import { recentPurchases } from '../lib/orders.mjs';

const handler = guard(async (req) => {
  requireMethod(req, 'GET');
  const items = (await productList(true)).map((p) => ({
    key: p.key, category: p.category, name: p.name,
    price: productSellable(p) ? p.price : null,
    benefits: Array.isArray(p.benefits) ? p.benefits.map(String) : [],
  }));
  const c = cfg();
  return json({ ok: true, mode: c.gateway === 'sim' ? 'sim' : 'live', expiry: c.expiryMin, products: items, recent: await recentPurchases(6) });
});

export default adapt(handler);
