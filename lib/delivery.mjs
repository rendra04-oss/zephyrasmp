/* Pemasangan rank ke server Minecraft. Mode: log (hanya catat), rcon, pterodactyl. */
import net from 'node:net';
import { cfg } from './boot.mjs';
import { httpJson } from './gateway.mjs';

export function deliveryDriver() {
  const c = cfg();
  if (c.gateway === 'sim') return 'log';           // simulasi tidak boleh menyentuh server asli
  return ['log', 'rcon', 'pterodactyl'].includes(c.delivery) ? c.delivery : 'log';
}

/* Nama di dalam server. Bedrock lewat Floodgate: awalan + nama, spasi jadi garis bawah, maksimal 16 huruf. */
export function ingameName(edition, player) {
  if (edition === 'bedrock') return (cfg().bedrockPrefix + player.replace(/ /g, '_')).slice(0, 16);
  return player;
}

/* Isi perintah dari template produk. Hanya nama yang sudah divalidasi yang masuk ke perintah. */
export function buildCommands(o, p) {
  const name = ingameName(o.edition, o.player);
  if (!/^[A-Za-z0-9_.*+\-]{3,16}$/.test(name)) throw new Error('Nick tidak aman untuk dijadikan perintah.');
  const rep = { '{player}': name, '{key}': String(p.key), '{product}': String(p.name), '{order}': String(o.code) };
  const out = [];
  for (let line of String(p.commands || '').split(/\r\n|\r|\n/)) {
    line = line.trim();
    if (!line) continue;
    out.push(line.replace(/\{(player|key|product|order)\}/g, (m) => rep[m]).replace(/^\/+/, ''));
  }
  if (!out.length) throw new Error('Produk ini belum punya perintah pemasangan.');
  return out;
}

export async function deliveryRun(o, p) {
  const cmds = buildCommands(o, p);
  switch (deliveryDriver()) {
    case 'rcon': return deliverRcon(cmds);
    case 'pterodactyl': return deliverPtero(cmds);
    default: return { ok: true, out: 'DRY-RUN (belum dikirim ke server): ' + cmds.join(' | ') };
  }
}

const stripMc = (s) => String(s).replace(/§./gu, '').trim();

function failRe() {
  try { return new RegExp(cfg().failPatterns, 'i'); } catch { return /could not be found|unknown or incomplete|unknown command|does not exist|no such user|not found/i; }
}

export async function deliverRcon(cmds) {
  const c = cfg().rcon;
  if (!c.host || !c.password) throw new Error('Isi RCON_HOST dan RCON_PASSWORD di Environment Variables Vercel.');
  const r = new Rcon(c.host, c.port, c.password, c.timeout * 1000);
  await r.connect();
  const log = [];
  try {
    for (const cmd of cmds) {
      const res = stripMc(await r.cmd(cmd));
      log.push(cmd + ' => ' + (res === '' ? '(tanpa balasan)' : res));
      if (res !== '' && failRe().test(res)) return { ok: false, out: log.join(' | ') };
    }
  } finally { r.close(); }
  return { ok: true, out: log.join(' | ') };
}

export async function deliverPtero(cmds) {
  const c = cfg().ptero;
  for (const [k, n] of [['panelUrl', 'PTERO_PANEL_URL'], ['serverId', 'PTERO_SERVER_ID'], ['apiKey', 'PTERO_API_KEY']]) {
    if (!c[k]) throw new Error('Isi ' + n + ' di Environment Variables Vercel.');
  }
  const url = c.panelUrl.replace(/\/+$/, '') + '/api/client/servers/' + encodeURIComponent(c.serverId) + '/command';
  for (const cmd of cmds) {
    const r = await httpJson('POST', url, {
      Authorization: 'Bearer ' + c.apiKey, Accept: 'Application/vnd.pterodactyl.v1+json', 'Content-Type': 'application/json',
    }, JSON.stringify({ command: cmd }), 12);
    if (r.code !== 204 && r.code !== 200) {
      const msg = (r.json && r.json.errors && r.json.errors[0] && r.json.errors[0].detail) || 'HTTP ' + r.code;
      return { ok: false, out: 'Panel menolak perintah "' + cmd + '": ' + msg };
    }
  }
  return { ok: true, out: 'Terkirim lewat panel: ' + cmds.join(' | ') };
}

/* Tes dari admin: kirim perintah "list" (aman, hanya menampilkan pemain online) */
export async function deliveryTest() {
  switch (deliveryDriver()) {
    case 'rcon': return deliverRcon(['list']);
    case 'pterodactyl': return deliverPtero(['list']);
    default: return { ok: true, out: 'Mode log: tidak ada yang dikirim ke server.' };
  }
}

/* Klien RCON Minecraft (protokol Source RCON) */
class Rcon {
  constructor(host, port, pw, timeoutMs) {
    this.host = host; this.port = port; this.pw = pw; this.timeout = timeoutMs;
    this.id = 0; this.buf = Buffer.alloc(0); this.waiters = []; this.err = null; this.s = null;
  }
  connect() {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: this.host, port: this.port });
      this.s = s;
      s.setNoDelay(true);
      const fail = (m) => { const e = new Error(m); this.err = this.err || e; this.waiters.splice(0).forEach((w) => w.reject(this.err)); };
      const t = setTimeout(() => { s.destroy(); const m = 'RCON tidak bisa tersambung ke ' + this.host + ':' + this.port + ' (waktu habis). Pastikan enable-rcon=true dan port terbuka dari internet.'; fail(m); reject(this.err); }, this.timeout);
      s.once('error', (e) => { clearTimeout(t); const m = 'RCON tidak bisa tersambung ke ' + this.host + ':' + this.port + ' (' + (e.code || e.message) + '). Pastikan enable-rcon=true dan port terbuka dari internet.'; fail(m); reject(this.err); });
      s.on('close', () => fail('RCON: koneksi terputus.'));
      s.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
      s.once('connect', async () => {
        clearTimeout(t);
        s.removeAllListeners('error');
        s.on('error', (e) => fail('RCON: ' + (e.code || e.message)));
        try {
          this.send(3, this.pw);
          let p;
          do { p = await this.read(); } while (p.type !== 2);
          if (p.id === -1) { this.close(); throw new Error('Password RCON salah.'); }
          resolve();
        } catch (e) { this.close(); reject(e); }
      });
    });
  }
  async cmd(c) {
    this.send(2, c);
    const p = await this.read();
    return p.body;
  }
  close() { try { if (this.s) this.s.destroy(); } catch { /* sudah tertutup */ } this.s = null; }
  send(type, body) {
    const id = ++this.id;
    const b = Buffer.from(body, 'utf8');
    const pkt = Buffer.alloc(4 + 4 + 4 + b.length + 2);
    pkt.writeInt32LE(4 + 4 + b.length + 2, 0);
    pkt.writeInt32LE(id, 4);
    pkt.writeInt32LE(type, 8);
    b.copy(pkt, 12);
    this.s.write(pkt);
    return id;
  }
  pump() {
    while (this.buf.length >= 4) {
      const len = this.buf.readInt32LE(0);
      if (len < 10 || len > 65536) { this.err = new Error('RCON: balasan tidak valid.'); this.waiters.splice(0).forEach((w) => w.reject(this.err)); return; }
      if (this.buf.length < 4 + len) return;
      const id = this.buf.readInt32LE(4), type = this.buf.readInt32LE(8);
      const body = this.buf.subarray(12, 4 + len - 2).toString('utf8');
      this.buf = this.buf.subarray(4 + len);
      this.queue = this.queue || [];
      this.queue.push({ id, type, body });
    }
    this.flush();
  }
  flush() {
    while (this.queue && this.queue.length && this.waiters.length) this.waiters.shift().resolve(this.queue.shift());
  }
  read() {
    return new Promise((resolve, reject) => {
      if (this.queue && this.queue.length) return resolve(this.queue.shift());
      if (this.err) return reject(this.err);
      const t = setTimeout(() => { const i = this.waiters.indexOf(w); if (i >= 0) this.waiters.splice(i, 1); reject(new Error('RCON: koneksi terputus atau waktu habis.')); }, this.timeout);
      const w = { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } };
      this.waiters.push(w);
    });
  }
}
