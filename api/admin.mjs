import { adapt } from '../lib/vercel.mjs';
import crypto from 'node:crypto';
import * as S from '../lib/store.mjs';
import { guard, json, requireMethod, bodyJson, ApiError, cfg, now, dayKey, appLog, audit, ipHash, rateHit, safeEq, salt, siteUrl, readRing } from '../lib/boot.mjs';
import { allRows, effStatus, orderGet, orderUpdate, orderMarkPaid, orderDeliver, orderEvent, indexSync } from '../lib/orders.mjs';
import { productList, productsMutate } from '../lib/products.mjs';
import { ingameName, deliveryDriver, deliveryTest } from '../lib/delivery.mjs';
import { readStats } from '../lib/stats.mjs';

/* Semua aksi admin lewat satu pintu: POST /api/admin {action, ...}. Setelah masuk, browser memegang token bertanda tangan
   yang dikirim lewat header Authorization. Tanpa cookie, jadi tidak bisa dipancing dari situs lain. */
const TTL = 8 * 3600;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

async function secret() {
  const c = cfg();
  return c.sessionSecret || crypto.createHash('sha256').update('zp-admin|' + c.adminPassword + '|' + (await salt())).digest('hex');
}
async function mint() {
  const p = b64({ exp: now() + TTL, n: crypto.randomBytes(6).toString('hex') });
  return p + '.' + crypto.createHmac('sha256', await secret()).update(p).digest('base64url');
}
async function authed(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') || '');
  if (!m) return false;
  const [p, sig] = m[1].split('.');
  if (!p || !sig) return false;
  const calc = crypto.createHmac('sha256', await secret()).update(p).digest('base64url');
  if (!safeEq(calc, sig)) return false;
  try { return JSON.parse(Buffer.from(p, 'base64url').toString()).exp > now(); } catch { return false; }
}

const STATUS = ['pending', 'paid', 'delivered', 'expired', 'failed', 'cancelled'];
const dayStart = (t) => { const o = cfg().tzHours * 3600; return Math.floor((t + o) / 86400) * 86400 - o; };
const flash = (msg, bad = false) => json({ ok: true, flash: { msg, bad } });
const listRow = (r) => ({ code: r.code, ts: r.ts, player: r.player, edition: r.edition, product_name: r.product_name, amount: r.amount, status: effStatus(r), gateway: r.gateway });

const handler = guard(async (req, ctx) => {
  requireMethod(req, 'POST');
  const c = cfg();
  const b = await bodyJson(req, 65536);
  const action = String(b.action || '');
  if (action === 'ping') return json({ ok: true, enabled: !!c.adminPassword, sim: c.gateway === 'sim' });
  if (!c.adminPassword) throw new ApiError('Admin belum aktif. Isi ADMIN_PASSWORD (minimal 12 karakter) di Environment Variables Vercel, lalu deploy ulang.', 503);

  if (action === 'login') {
    if (!(await rateHit('adm/' + (await ipHash(req, ctx)), 6, 900))) throw new ApiError('Terlalu banyak percobaan. Tunggu 15 menit.', 429);
    if (!safeEq(String(b.pw || ''), c.adminPassword)) { await audit('system', 'login_gagal', ''); throw new ApiError('Kata sandi salah.', 401); }
    await audit('admin', 'login', '');
    return json({ ok: true, token: await mint(), sim: c.gateway === 'sim' });
  }
  if (!(await authed(req))) throw new ApiError('Sesi berakhir. Masuk lagi.', 401);
  const gw = c.gateway;
  const isPaid = (r) => (r.status === 'paid' || r.status === 'delivered') && r.gateway === gw;

  switch (action) {
    case 'session': return json({ ok: true, sim: c.gateway === 'sim' });

    case 'home': {
      const rows = await allRows();
      const t = now(), t0 = dayStart(t);
      const rev = (from) => rows.filter((r) => isPaid(r) && r.paid_at >= from).reduce((a, r) => a + r.amount, 0);
      const st = await readStats(1);
      const needRows = rows.filter((r) => r.status === 'paid').sort((a, b2) => a.paid_at - b2.paid_at).slice(0, 30);
      const need = await Promise.all(needRows.map(async (r) => { const o = await orderGet(r.code); return { code: r.code, player: r.player, product_name: r.product_name, attempts: r.attempts || 0, last_error: (o && o.last_error) || '' }; }));
      return json({ ok: true, sim: gw === 'sim', today: st.todayU, online: st.online, rev0: rev(t0), rev7: rev(t0 - 6 * 86400), rev30: rev(t0 - 29 * 86400), paidTotal: rows.filter(isPaid).length, need, recent: rows.slice(0, 8).map(listRow) });
    }

    case 'orders': {
      const s = STATUS.includes(b.s) ? b.s : '';
      const q = String(b.q || '').trim().toLowerCase();
      const pg = Math.max(1, Math.trunc(Number(b.pg) || 1));
      let rows = (await allRows()).map(listRow);
      if (s) rows = rows.filter((r) => r.status === s);
      if (q) rows = rows.filter((r) => r.code.toLowerCase().includes(q) || r.player.toLowerCase().includes(q));
      return json({ ok: true, total: rows.length, pages: Math.max(1, Math.ceil(rows.length / 25)), pg, rows: rows.slice((pg - 1) * 25, pg * 25) });
    }

    case 'order': {
      const o = await orderGet(String(b.code || ''));
      if (!o) throw new ApiError('Pesanan tidak ditemukan.', 404);
      const { pay, ip_hash, ...rest } = o;
      return json({ ok: true, order: { ...rest, status: effStatus(o), ingame: ingameName(o.edition, o.player) } });
    }

    case 'act': {
      const code = String(b.code || '').trim().toUpperCase();
      const o = await orderGet(code);
      const bad = (m) => flash(m, true);
      if (!o) throw new ApiError('Pesanan tidak ditemukan.', 404);
      switch (String(b.act || '')) {
        case 'resend': {
          if (o.status !== 'paid') return bad('Pesanan ini tidak bisa dikirim ulang.');
          await orderUpdate(code, (d) => { d.lock_until = null; return { doc: d }; });
          const r = await orderDeliver(code, 'admin');
          return flash(r.ok ? 'Rank terpasang.' : 'Belum berhasil: ' + r.msg, !r.ok);
        }
        case 'markpaid': {
          if (!['pending', 'expired', 'failed', 'cancelled'].includes(o.status)) return bad('Status pesanan tidak bisa diubah ke dibayar.');
          if (String(b.confirm || '').trim().toUpperCase() !== code) return bad('Ketik kode pesanan persis untuk konfirmasi.');
          await orderMarkPaid(code, null, '', 'admin');
          await orderEvent(code, 'admin', 'manual_paid', code);
          const r = await orderDeliver(code, 'admin');
          return flash(r.ok ? 'Ditandai dibayar dan rank terpasang.' : 'Ditandai dibayar, tetapi pemasangan belum berhasil: ' + r.msg, !r.ok);
        }
        case 'markdelivered': {
          if (o.status !== 'paid') return bad('Status pesanan tidak sesuai.');
          await orderUpdate(code, (d) => {
            d.status = 'delivered'; d.delivered_at = now(); d.next_retry_at = null; d.lock_until = null;
            (d.events = d.events || []).push({ ts: now(), actor: 'admin', action: 'manual_delivered', detail: code });
            return { doc: d };
          });
          await indexSync(code);
          return flash('Ditandai sudah terpasang (manual).');
        }
        case 'cancel': {
          if (o.status !== 'pending') return bad('Hanya pesanan yang menunggu bayar yang bisa dibatalkan.');
          await orderUpdate(code, (d) => {
            if (d.status !== 'pending') return {};
            d.status = 'cancelled';
            (d.events = d.events || []).push({ ts: now(), actor: 'admin', action: 'cancelled', detail: code });
            return { doc: d };
          });
          await indexSync(code);
          return flash('Pesanan dibatalkan.');
        }
      }
      throw new ApiError('Aksi tidak dikenal.', 400);
    }

    case 'products': return json({ ok: true, list: await productList(false) });

    case 'saveproduct': {
      const key = String(b.key || '');
      const price = Math.max(0, Math.trunc(Number(b.price) || 0));
      const active = b.active ? 1 : 0;
      const name = String(b.name || '').trim();
      const cmd = String(b.commands || '').trim();
      const ben = String(b.benefits || '').split(/\r\n|\r|\n/).map((x) => x.trim()).filter(Boolean).slice(0, 30).map((x) => x.slice(0, 120));
      if (!(await productList()).some((p) => p.key === key) || !name) return flash('Data produk tidak valid.', true);
      if (active && price <= 0) return flash('Produk aktif harus punya harga lebih dari 0.', true);
      if (active && !cmd) return flash('Produk aktif harus punya perintah pemasangan.', true);
      await productsMutate((list) => ({ list: list.map((p) => (p.key === key ? { ...p, name: name.slice(0, 40), price, active, sort: Math.trunc(Number(b.sort) || 0), benefits: ben, commands: cmd, demo: 0 } : p)) }));
      await audit('admin', 'product_saved', `${key} harga=${price} aktif=${active}`);
      return flash(`Produk ${name} disimpan.`);
    }
    case 'addproduct': {
      const key = String(b.key || '').trim().toLowerCase();
      const name = String(b.name || '').trim();
      if (!/^[a-z0-9_]{2,20}$/.test(key) || !name) return flash('Kunci produk: 2 sampai 20 huruf kecil, angka, atau garis bawah.', true);
      const added = await productsMutate((list) => {
        if (list.some((p) => p.key === key)) return { out: false };
        return { list: [...list, { key, category: 'rank', name: name.slice(0, 40), price: 0, benefits: [], commands: 'lp user {player} parent set {key}', active: 0, demo: 0, sort: Math.max(0, ...list.map((p) => p.sort)) + 1 }], out: true };
      });
      if (!added) return flash('Kunci itu sudah dipakai.', true);
      await audit('admin', 'product_added', key);
      return flash('Produk ditambahkan. Isi harga dan perintahnya, lalu aktifkan.');
    }
    case 'delproduct': {
      const key = String(b.key || '');
      if ((await allRows()).some((r) => r.product_key === key)) return flash('Produk ini sudah punya pesanan. Nonaktifkan saja, jangan dihapus.', true);
      await productsMutate((list) => ({ list: list.filter((p) => p.key !== key) }));
      await audit('admin', 'product_deleted', key);
      return flash('Produk dihapus.');
    }

    case 'visitors': {
      const d = [7, 14, 30, 90].includes(Number(b.d)) ? Number(b.d) : 14;
      const st = await readStats(d);
      const fromTs = dayStart(now() - (d - 1) * 86400);
      const rows = (await allRows()).filter((r) => r.ts >= fromTs && r.gateway === gw);
      return json({ ok: true, d, ...st, orders: rows.filter((r) => r.status !== 'failed').length, paid: rows.filter(isPaid).length });
    }

    case 'system': {
      let storage = { ok: true, msg: '' };
      try {
        const k = 'cfg/ping', v = { t: now(), n: crypto.randomBytes(4).toString('hex') };
        await S.put(k, v);
        const r = await S.get(k);
        if (!r || r.v.n !== v.n) throw new Error('data yang dibaca tidak sama dengan yang ditulis');
        await S.del(k);
      } catch (e) { storage = { ok: false, msg: String(e.message).slice(0, 200) }; }
      const miss = [];
      if (gw === 'tripay') {
        for (const [k, n] of [['apiKey', 'TRIPAY_API_KEY'], ['privateKey', 'TRIPAY_PRIVATE_KEY'], ['merchantCode', 'TRIPAY_MERCHANT_CODE']]) if (!c.tripay[k]) miss.push(n);
      }
      const drv = deliveryDriver();
      if (gw !== 'sim' && drv === 'rcon') for (const [k, n] of [['host', 'RCON_HOST'], ['password', 'RCON_PASSWORD']]) if (!c.rcon[k]) miss.push(n);
      if (gw !== 'sim' && drv === 'pterodactyl') for (const [k, n] of [['panelUrl', 'PTERO_PANEL_URL'], ['serverId', 'PTERO_SERVER_ID'], ['apiKey', 'PTERO_API_KEY']]) if (!c.ptero[k]) miss.push(n);
      const lc = await S.get('cfg/lastcron');
      const audits = (await readRing('log/audit')).slice(-20).reverse();
      return json({
        ok: true, sim: gw === 'sim', node: process.version, storage, https: siteUrl(req).startsWith('https://'), siteUrlSet: !!c.siteUrl,
        gateway: gw, delivery: drv, deliveryRaw: c.delivery, webhook: siteUrl(req) + '/api/webhook', missing: miss, strongPw: c.adminPassword.length >= 12,
        cron: lc ? lc.v : null, log: (await readRing('log/app')).slice(-30), audits,
      });
    }

    case 'testdelivery': {
      try { const r = await deliveryTest(); return flash((r.ok ? 'Berhasil: ' : 'Gagal: ') + String(r.out).slice(0, 400), !r.ok); }
      catch (e) { return flash('Gagal: ' + e.message, true); }
    }
  }
  throw new ApiError('Aksi tidak dikenal.', 400);
});

export default adapt(handler);
