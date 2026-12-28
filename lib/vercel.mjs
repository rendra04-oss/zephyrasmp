/* Penyambung handler ke Vercel Functions. */
import { waitUntil } from '@vercel/functions';

export const adapt = (handler) => ({
  fetch(req) {
    const h = req.headers;
    return handler(req, {
      ip: h.get('x-real-ip') || (h.get('x-forwarded-for') || '').split(',')[0].trim(),
      geo: { country: { code: h.get('x-vercel-ip-country') || '' } },
      waitUntil,
    });
  },
});
