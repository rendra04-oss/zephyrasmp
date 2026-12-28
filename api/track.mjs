import { adapt } from '../lib/vercel.mjs';
import crypto from 'node:crypto';
import { noContent, bodyJson, appLog, clientIp, salt, dayKey, now } from '../lib/boot.mjs';
import { recordPageview, recordEvent, EVENTS } from '../lib/stats.mjs';

/* Pencatat kunjungan tanpa cookie. Pengunjung dikenali lewat hash harian dari IP dan browser (tidak bisa dilacak antar hari).
   Permintaan dengan header Do Not Track / Global Privacy Control dan bot tidak dicatat. */
const seen = new Map();   // batas laju sederhana per instans: 90 per menit per pengunjung
function slow(vh) {
  const t = Date.now();
  const a = (seen.get(vh) || []).filter((x) => x > t - 60000);
  if (a.length >= 90) return true;
  a.push(t); seen.set(vh, a);
  if (seen.size > 5000) seen.clear();
  return false;
}

const handler = async (req, ctx) => {
  try {
    if (req.method !== 'POST') return noContent();
    if (req.headers.get('dnt') === '1' || req.headers.get('sec-gpc') === '1') return noContent();
    const ua = req.headers.get('user-agent') || '';
    if (!ua || /bot|crawl|spider|slurp|headless|preview|monitor|curl|wget|python|httpclient|lighthouse|facebookexternalhit/i.test(ua)) return noContent();

    const b = await bodyJson(req, 2048);
    const day = dayKey(now());
    const vh = crypto.createHash('sha256').update((await salt()) + '|' + day + '|' + clientIp(req, ctx) + '|' + ua).digest('hex').slice(0, 16);
    if (slow(vh)) return noContent();

    if (b.t === 'pv') {
      const path = String(b.p || '').toLowerCase();
      if (!/^[a-z]{1,12}(\/[a-z0-9-]{1,12})?$/.test(path)) return noContent();
      let ref = '';
      try {
        const rh = new URL(String(b.r || '')).hostname.replace(/^www\./i, '').toLowerCase();
        const self = new URL(req.url).hostname.replace(/^www\./i, '').toLowerCase();
        if (rh && rh !== self) ref = rh.slice(0, 60);
      } catch { /* tanpa referrer */ }
      const dev = /iPad|Tablet/i.test(ua) ? 'tablet' : /Mobi|Android|iPhone/i.test(ua) ? 'mobile' : 'desktop';
      let cc = String((ctx.geo && ctx.geo.country && ctx.geo.country.code) || '').toUpperCase();
      if (!/^[A-Z]{2}$/.test(cc)) cc = '';
      await recordPageview({ vh, path, ref, dev, cc });
    } else if (b.t === 'ev') {
      const name = String(b.n || '');
      if (!EVENTS.includes(name)) return noContent();
      await recordEvent({ vh, name });
    }
  } catch (e) {
    await appLog('TRACK error: ' + e.message);
  }
  return noContent();
};

export default adapt(handler);
