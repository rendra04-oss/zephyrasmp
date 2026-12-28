import { adapt } from '../lib/vercel.mjs';
import { appLog, now, json, safeEq } from '../lib/boot.mjs';
import * as S from '../lib/store.mjs';
import { orderProcessDue } from '../lib/orders.mjs';
import { cleanup } from '../lib/stats.mjs';

/* Dipanggil Vercel Cron (sekali sehari di Hobby) atau penjadwal luar: kirim ulang rank yang tertunda dan bersih-bersih. */
const handler = async (req) => {
  const s = process.env.CRON_SECRET || '';
  if (!s || !safeEq(req.headers.get('authorization') || '', 'Bearer ' + s)) return json({ ok: false }, 401);
  try {
    const n = await orderProcessDue(10);
    await cleanup();
    await S.put('cfg/lastcron', { t: now(), n });
  } catch (e) { await appLog('CRON error: ' + e.message); }
  return json({ ok: true });
};

export default adapt(handler);
