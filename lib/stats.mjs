/* Statistik pengunjung tanpa cookie.
   - "v/HARI/KODE" dan "e/HARI/KODE/NAMA": penanda kecil supaya satu pengunjung hanya dihitung sekali per hari (ditulis sekali, tidak berebut).
   - "st/HARI": hitungan harian (halaman, asal, perangkat, negara, aksi, yang sedang online). */
import * as S from './store.mjs';
import { now, dayKey } from './boot.mjs';

export const EVENTS = ['buy_open', 'copy_ip', 'wa_click', 'checkout_start'];
const emptyDay = () => ({ pv: 0, u: 0, pages: {}, refs: {}, dev: {}, cc: {}, ev: {}, live: {} });

function bump(map, key, max = 40) {
  if (key in map) map[key]++;
  else if (Object.keys(map).length >= max) map['lainnya'] = (map.lainnya || 0) + 1;
  else map[key] = 1;
}

export async function recordPageview({ vh, path, ref, dev, cc }) {
  const t = now(), day = dayKey(t);
  const first = await S.put(`v/${day}/${vh}`, { t }, { ifNew: true });
  let firstToko = false;
  if (path === 'toko') firstToko = await S.put(`e/${day}/${vh}/view_toko`, { t }, { ifNew: true });
  await S.mutate(`st/${day}`, (d) => {
    d.pv++;
    if (first) { d.u++; bump(d.refs, ref || '-'); bump(d.dev, dev); bump(d.cc, cc || '-'); }
    bump(d.pages, path, 30);
    if (firstToko) d.ev.view_toko = (d.ev.view_toko || 0) + 1;
    d.live[vh] = t;
    for (const k of Object.keys(d.live)) if (d.live[k] < t - 600) delete d.live[k];
    return { doc: d };
  }, emptyDay);
}

export async function recordEvent({ vh, name }) {
  const t = now(), day = dayKey(t);
  if (!(await S.put(`e/${day}/${vh}/${name}`, { t }, { ifNew: true }))) return;
  await S.mutate(`st/${day}`, (d) => { d.ev[name] = (d.ev[name] || 0) + 1; return { doc: d }; }, emptyDay);
}

/* Baca N hari terakhir. Hasil: { days: [{day, ...}], total: {...} } terlama dulu. */
export async function readStats(n) {
  const t = now();
  const days = [];
  for (let i = n - 1; i >= 0; i--) days.push(dayKey(t - i * 86400));
  const docs = await Promise.all(days.map((d) => S.get('st/' + d)));
  const out = days.map((day, i) => ({ day, ...emptyDay(), ...(docs[i] ? docs[i].v : {}) }));
  const sum = (key) => {
    const m = {};
    for (const d of out) for (const [k, v] of Object.entries(d[key] || {})) m[k] = (m[k] || 0) + v;
    return m;
  };
  const today = out[out.length - 1];
  return {
    days: out.map((d) => ({ day: d.day, u: d.u, pv: d.pv })),
    u: out.reduce((a, d) => a + d.u, 0), pv: out.reduce((a, d) => a + d.pv, 0),
    pages: sum('pages'), refs: sum('refs'), dev: sum('dev'), cc: sum('cc'), ev: sum('ev'),
    online: Object.values(today.live || {}).filter((x) => x > t - 300).length,
    todayU: today.u,
  };
}

/* Bersihkan penanda harian lama dan hitungan sangat lama. Dijalankan jadwal otomatis, paling sering sekali per jam. */
export async function cleanup() {
  const t = now();
  const last = await S.get('cfg/lastclean');
  if (last && last.v > t - 3600) return 0;
  await S.put('cfg/lastclean', t);
  const keep = new Set([dayKey(t), dayKey(t - 86400)]);
  let n = 0;
  for (const pre of ['v/', 'e/']) {
    for (const k of await S.list(pre)) {
      if (n >= 300) break;
      if (!keep.has(k.split('/')[1])) { await S.del(k); n++; }
    }
  }
  const old = dayKey(t - 400 * 86400);
  for (const k of await S.list('st/')) if (k.slice(3) < old) { await S.del(k); n++; }
  // batas laju yang sudah lewat sehari
  for (const k of (await S.list('rl/')).slice(0, 150)) {
    const r = await S.get(k);
    if (!r || !(r.v.ts || []).some((x) => x > t - 86400)) { await S.del(k); n++; }
  }
  return n;
}
