'use strict';
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const BULAN = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const STATUS = { pending: 'Menunggu bayar', paid: 'Dibayar, belum terpasang', delivered: 'Rank terpasang', expired: 'Kedaluwarsa', failed: 'Gagal dibuat', cancelled: 'Dibatalkan' };
const PAGES = { beranda: 'Beranda', toko: 'Toko', fitur: 'Fitur', join: 'Cara join', pesanan: 'Cek pesanan', info: 'Info', 'info/aturan': 'Info: aturan', 'info/tim': 'Info: tim', 'info/faq': 'Info: FAQ' };
const rupiah = (n) => 'Rp' + Math.round(n || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const tgl = (t, jam = true) => { if (!t) return '-'; const d = new Date(t * 1000); return d.getDate() + ' ' + BULAN[d.getMonth()] + ' ' + d.getFullYear() + (jam ? ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') : ''); };
const pill = (s) => `<span class="pill ${esc(s)}">${esc(STATUS[s] || s)}</span>`;
const okp = (b, yes = 'OK', no = 'Perlu dicek') => b ? `<span class="pill okp">${yes}</span>` : `<span class="pill badp">${no}</span>`;

let TOKEN = '', SIM = false, FLASH = null, BUSY = false;
try { TOKEN = sessionStorage.getItem('zp_adm') || ''; } catch { /* penyimpanan sesi tidak tersedia */ }

async function api(action, data = {}) {
  const r = await fetch('/api/admin', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}) }, body: JSON.stringify({ action, ...data }) });
  let j = null;
  try { j = await r.json(); } catch { /* bukan JSON */ }
  if (r.status === 401 && action !== 'login') { logout(false); throw new Error('Sesi berakhir. Masuk lagi.'); }
  if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || 'Permintaan gagal (' + r.status + ').');
  return j;
}
function logout(reload = true) {
  TOKEN = ''; try { sessionStorage.removeItem('zp_adm'); } catch { /* abaikan */ }
  if (reload) gate();
  else { $('#shell').hidden = true; gate(); }
}

/* ---------- layar masuk ---------- */
async function gate(msg) {
  $('#shell').hidden = true; $('#gate').hidden = false;
  const g = $('#gate');
  let ping = null;
  try { ping = await api('ping'); } catch { /* ditangani di bawah */ }
  if (!ping) { g.innerHTML = '<div class="login card"><h1>Tidak tersambung</h1><p>Fungsi admin tidak bisa dihubungi. Pastikan situs sudah dideploy lewat GitHub atau Vercel CLI.</p></div>'; return; }
  if (!ping.enabled) { g.innerHTML = '<div class="login card"><h1>Admin belum aktif</h1><p>Di Vercel, buka <b>Settings → Environment Variables</b>, tambah <code>ADMIN_PASSWORD</code> berisi kata sandi panjang (minimal 12 karakter), lalu deploy ulang situs ini.</p></div>'; return; }
  g.innerHTML = `<form class="login card f" id="lf"><h1>Masuk admin</h1>${msg ? `<div class="flash bad">${esc(msg)}</div>` : ''}<label>Kata sandi<input type="password" id="pw" autocomplete="current-password" required></label><button>Masuk</button></form>`;
  $('#pw').focus();
  $('#lf').onsubmit = async (e) => {
    e.preventDefault();
    const b = $('#lf button'); b.disabled = true;
    try {
      const r = await api('login', { pw: $('#pw').value });
      TOKEN = r.token; try { sessionStorage.setItem('zp_adm', TOKEN); } catch { /* abaikan */ }
      start();
    } catch (er) { gate(er.message); }
  };
}

/* ---------- kerangka ---------- */
function start() {
  $('#gate').hidden = true; $('#shell').hidden = false;
  if (!location.hash || location.hash === '#') location.hash = '#/home';
  api('session').then((r) => { SIM = r.sim; route(); }).catch(() => route());
}
$('#out').onclick = () => logout();

function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [path, qs] = h.split('?');
  const parts = path.split('/');
  return { page: parts[0] || 'home', arg: parts[1] || '', q: Object.fromEntries(new URLSearchParams(qs || '')) };
}
async function route() {
  if (!TOKEN) return gate();
  const { page, arg, q } = parseHash();
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.p === page || (page === 'order' && a.dataset.p === 'orders')));
  const app = $('#app');
  const view = { home: vHome, orders: vOrders, order: vOrder, products: vProducts, visitors: vVisitors, system: vSystem }[page];
  if (!view) { location.hash = '#/home'; return; }
  const f = FLASH; FLASH = null;
  app.innerHTML = '<p class="mut">Memuat...</p>';
  try {
    const html = await view(arg, q);
    app.innerHTML = (f ? `<div class="flash ${f.bad ? 'bad' : 'ok'}" role="status">${esc(f.msg)}</div>` : '') + (SIM ? '<div class="flash warn">Mode simulasi aktif: tidak ada uang asli dan rank tidak dikirim ke server. Ubah <code>GATEWAY</code> di Environment Variables Vercel saat siap jualan.</div>' : '') + html;
    document.title = 'Admin Zephyra';
    bind(page);
  } catch (e) {
    if (TOKEN) app.innerHTML = `<div class="flash bad">${esc(e.message)}</div><p><button class="sec" type="button" onclick="route()">Coba lagi</button></p>`;
  }
}
window.addEventListener('hashchange', route);

/* tombol aksi: kirim lalu muat ulang halaman, pesan hasilnya tampil di atas */
async function run(action, data, keepPage = true) {
  if (BUSY) return;
  BUSY = true;
  try {
    const r = await api(action, data);
    if (r.flash) FLASH = r.flash;
  } catch (e) { FLASH = { msg: e.message, bad: true }; }
  BUSY = false;
  if (keepPage) route();
}

/* ---------- halaman ---------- */
const ordersTable = (rows) => !rows.length ? '<p class="mut">Belum ada pesanan.</p>' :
  `<div class="wrap"><table><tr><th>Kode</th><th>Waktu</th><th>Pemain</th><th>Rank</th><th class="num">Harga</th><th>Status</th></tr>${rows.map((o) =>
    `<tr><td><a href="#/order/${esc(o.code)}">${esc(o.code)}</a></td><td>${tgl(o.ts)}</td><td>${esc(o.player)} <span class="mut">(${esc(o.edition)})</span></td><td>${esc(o.product_name)}</td><td class="num">${rupiah(o.amount)}</td><td>${pill(o.status)}${o.gateway === 'sim' ? ' <span class="mut">simulasi</span>' : ''}</td></tr>`).join('')}</table></div>`;

async function vHome() {
  const d = await api('home'); SIM = d.sim;
  let h = '<h1>Ringkasan</h1><div class="grid">' + [
    ['Pengunjung hari ini', d.today], ['Online sekarang (5 menit)', d.online], ['Pendapatan hari ini', rupiah(d.rev0)],
    ['Pendapatan 7 hari', rupiah(d.rev7)], ['Pendapatan 30 hari', rupiah(d.rev30)], ['Pesanan dibayar (total)', d.paidTotal],
  ].map(([k, v]) => `<div class="card"><small>${k}</small><b class="big">${esc(v)}</b></div>`).join('') + '</div>';
  if (d.need.length) {
    h += '<h2>Perlu dicek: sudah dibayar tapi rank belum terpasang</h2><div class="wrap"><table><tr><th>Kode</th><th>Pemain</th><th>Rank</th><th>Percobaan</th><th>Kendala terakhir</th></tr>' +
      d.need.map((o) => `<tr><td><a href="#/order/${esc(o.code)}">${esc(o.code)}</a></td><td>${esc(o.player)}</td><td>${esc(o.product_name)}</td><td>${o.attempts}</td><td>${esc(o.last_error || 'menunggu giliran kirim')}</td></tr>`).join('') + '</table></div>';
  }
  return h + '<h2>Pesanan terbaru</h2>' + ordersTable(d.recent) + '<p class="mut pg"><a href="#/orders">Lihat semua pesanan</a></p>';
}

async function vOrders(_, q) {
  const s = q.s || '', term = q.q || '', pg = Math.max(1, Number(q.pg) || 1);
  const d = await api('orders', { s, q: term, pg });
  const link = (p) => '#/orders?' + new URLSearchParams({ s, q: term, pg: p });
  let h = `<h1>Pesanan</h1><form class="row" id="of"><select name="s" style="width:auto"><option value="">Semua status</option>${Object.entries(STATUS).map(([k, v]) => `<option value="${k}"${s === k ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select><input name="q" value="${esc(term)}" placeholder="Cari kode atau nick" style="width:220px"><button>Cari</button></form><br>`;
  h += ordersTable(d.rows);
  if (d.pages > 1) h += `<div class="row pg">${d.pg > 1 ? `<a class="btn sec" href="${link(d.pg - 1)}">Sebelumnya</a>` : ''}<span class="mut">Halaman ${d.pg} dari ${d.pages}</span>${d.pg < d.pages ? `<a class="btn sec" href="${link(d.pg + 1)}">Berikutnya</a>` : ''}</div>`;
  return h;
}

async function vOrder(code) {
  const { order: o } = await api('order', { code });
  const c = esc(o.code);
  const kv = [['Produk', `${o.product_name} (${o.product_key})`], ['Pemain', `${o.player} (${o.edition})`], ['Nama di server', o.ingame], ['Harga', rupiah(o.amount)],
    ['Gateway', o.gateway + (o.gateway_ref ? ' / ' + o.gateway_ref : '')], ['Dibuat', tgl(o.created_at)], ['Batas bayar', tgl(o.expires_at)], ['Dibayar', tgl(o.paid_at)], ['Terpasang', tgl(o.delivered_at)],
    ['Percobaan pasang', String(o.attempts || 0)], ['Kendala terakhir', o.last_error || '-']];
  let h = `<h1>Pesanan ${c} ${pill(o.status)}</h1><dl class="kv card">${kv.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl><h2>Tindakan</h2><div class="row">`;
  const btn = (act, label, cls = '') => `<button type="button" class="${cls}" data-act="${act}" data-code="${c}">${label}</button>`;
  if (o.status === 'paid') h += btn('resend', 'Kirim ulang rank') + btn('markdelivered', 'Tandai sudah terpasang (manual)', 'sec');
  if (o.status === 'pending') h += btn('cancel', 'Batalkan pesanan', 'sec');
  if (['pending', 'expired', 'failed', 'cancelled'].includes(o.status)) {
    h += `<form class="f card" id="mp" style="flex:1 1 320px" data-code="${c}"><b>Tandai dibayar manual</b><span class="mut">Pakai hanya kalau uang sudah benar-benar masuk di dashboard gateway tapi notifikasi tidak sampai. Ketik kode pesanan untuk konfirmasi.</span><input name="confirm" placeholder="${c}" autocomplete="off"><button class="danger">Tandai dibayar dan pasang rank</button></form>`;
  }
  h += '</div><h2>Riwayat</h2>';
  const ev = (o.events || []).slice().reverse();
  h += !ev.length ? '<p class="mut">Belum ada catatan.</p>' : `<div class="wrap"><table><tr><th>Waktu</th><th>Oleh</th><th>Kejadian</th><th>Rincian</th></tr>${ev.map((e) => `<tr><td>${tgl(e.ts)}</td><td>${esc(e.actor)}</td><td>${esc(e.action)}</td><td>${esc(e.detail)}</td></tr>`).join('')}</table></div>`;
  return h + '<p class="pg"><a href="#/orders">Kembali ke daftar</a></p>';
}

async function vProducts() {
  const { list } = await api('products');
  let h = '<h1>Produk</h1><p class="mut">Harga dan benefit yang diisi di sini langsung tampil di halaman Toko. Perintah pemasangan memakai: <code>{player}</code> nama pemain di server, <code>{key}</code> kunci produk, <code>{product}</code> nama produk, <code>{order}</code> kode pesanan. Satu perintah per baris. Pakai perintah yang aman diulang (misalnya <code>parent set</code>), karena pemasangan yang gagal dicoba lagi otomatis.</p>';
  for (const r of list) {
    h += `<form class="f card pf" style="margin-bottom:12px" data-key="${esc(r.key)}"><div class="row"><b style="font-size:1.1rem">${esc(r.name)}</b><code>${esc(r.key)}</code>${r.demo ? '<span class="pill paid">harga contoh, belum dijual di mode sungguhan</span>' : ''}</div>` +
      `<div class="two"><label>Nama<input name="name" value="${esc(r.name)}" maxlength="40" required></label><label>Harga (Rupiah)<input name="price" type="number" min="0" step="500" value="${r.price}"></label><label>Urutan<input name="sort" type="number" value="${r.sort}"></label><label class="row" style="align-self:end"><input type="checkbox" name="active"${r.active ? ' checked' : ''}> Dijual di toko</label></div>` +
      `<label>Benefit (satu per baris)<textarea name="benefits">${esc((r.benefits || []).join('\n'))}</textarea></label><label>Perintah pemasangan<textarea name="commands">${esc(r.commands)}</textarea></label>` +
      `<div class="row"><button>Simpan</button><button type="button" class="sec danger" data-del="${esc(r.key)}">Hapus</button></div></form>`;
  }
  return h + '<h2>Tambah produk</h2><form class="f card" id="addp"><div class="two"><label>Kunci (huruf kecil, tanpa spasi)<input name="key" placeholder="contoh: stellar" required></label><label>Nama tampilan<input name="name" required></label></div><button style="width:max-content">Tambah</button></form><p class="mut pg">Rank baru juga perlu gambar emblem di halaman toko. Hubungi pembuat website untuk menambahkannya.</p>';
}

const bars = (labels, vals, w = 700, h = 150) => {
  const n = Math.max(1, vals.length), max = Math.max(1, ...vals), bw = (w - 20) / n;
  let o = `<svg viewBox="0 0 ${w} ${h + 22}" class="chart" role="img" aria-label="Grafik pengunjung per hari">`;
  vals.forEach((v, i) => {
    const bh = Math.round((h - 18) * v / max), x = 10 + i * bw;
    o += `<rect x="${(x + 2).toFixed(1)}" y="${h - bh}" width="${Math.max(2, bw - 4).toFixed(1)}" height="${Math.max(1, bh)}" rx="2"><title>${esc(labels[i] + ': ' + v)}</title></rect>`;
    if (v > 0 && n <= 31) o += `<text x="${(x + bw / 2).toFixed(1)}" y="${h - bh - 4}" text-anchor="middle">${v}</text>`;
    if (n <= 14 || i % Math.ceil(n / 10) === 0) o += `<text class="ax" x="${(x + bw / 2).toFixed(1)}" y="${h + 15}" text-anchor="middle">${esc(labels[i].slice(5))}</text>`;
  });
  return o + '</svg>';
};

async function vVisitors(_, q) {
  const d = await api('visitors', { d: Number(q.d) || 14 });
  const top = (m, n = 10) => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n);
  const tbl = (title, rows, c1) => `<div><h2>${esc(title)}</h2>${!rows.length ? '<p class="mut">Belum ada data.</p>' : `<div class="wrap"><table><tr><th>${esc(c1)}</th><th class="num">Jumlah</th></tr>${rows.map((r) => `<tr><td>${esc(r[0])}</td><td class="num">${r[1]}</td></tr>`).join('')}</table></div>`}</div>`;
  const dev = { mobile: 'HP', tablet: 'Tablet', desktop: 'Komputer' };
  let h = '<h1>Pengunjung</h1><div class="row">' + [7, 14, 30, 90].map((x) => `<a class="btn ${x === d.d ? '' : 'sec'}" href="#/visitors?d=${x}">${x} hari</a>`).join('') + '</div><br>';
  h += `<div class="grid"><div class="card"><small>Kunjungan (unik per hari)</small><b class="big">${d.u}</b></div><div class="card"><small>Halaman dibuka</small><b class="big">${d.pv}</b></div><div class="card"><small>Online sekarang</small><b class="big">${d.online}</b></div></div>`;
  h += '<h2>Pengunjung unik per hari</h2>' + bars(d.days.map((x) => x.day), d.days.map((x) => x.u));
  h += '<div class="two">' + tbl('Halaman terpopuler', top(d.pages).map(([k, v]) => [PAGES[k] || k, v]), 'Halaman') +
    tbl('Asal pengunjung', top(d.refs).map(([k, v]) => [k === '-' ? 'Langsung / tidak diketahui' : k, v]), 'Sumber') +
    tbl('Perangkat', top(d.dev).map(([k, v]) => [dev[k] || k, v]), 'Perangkat') +
    tbl('Negara', top(d.cc).map(([k, v]) => [k === '-' ? 'Tidak diketahui' : k, v]), 'Negara') + '</div>';
  const ev = (k) => d.ev[k] || 0;
  h += '<h2>Alur pembelian</h2><div class="wrap"><table><tr><th>Tahap</th><th class="num">Jumlah</th></tr>' +
    [['Semua kunjungan', d.u], ['Membuka halaman Toko', ev('view_toko')], ['Menekan tombol beli', ev('buy_open')], ['Pesanan dibuat', d.orders], ['Pesanan dibayar', d.paid]].map((r) => `<tr><td>${esc(r[0])}</td><td class="num">${r[1]}</td></tr>`).join('') + '</table></div>';
  h += `<h2>Aksi lain</h2><div class="wrap"><table><tr><th>Aksi</th><th class="num">Pengunjung</th></tr><tr><td>Menyalin IP server</td><td class="num">${ev('copy_ip')}</td></tr><tr><td>Membuka WhatsApp owner</td><td class="num">${ev('wa_click')}</td></tr></table></div>`;
  return h + '<p class="mut pg">Pengunjung dihitung lewat kode acak harian dari IP dan browser, tanpa cookie, jadi tidak bisa dilacak antar hari. Bot dan pengunjung yang mengaktifkan Do Not Track tidak dihitung. Negara diambil dari data jaringan Vercel.</p>';
}

async function vSystem() {
  const d = await api('system'); SIM = d.sim;
  const cron = d.cron ? `terakhir jalan ${tgl(d.cron.t)}` : 'belum pernah jalan (jadwal hanya aktif di deploy produksi dan baru jalan setelah deploy, jalan sekali sehari)';
  const rows = [
    ['Node.js', `${esc(d.node)} ${okp(true)}`],
    ['Penyimpanan data (Upstash Redis)', okp(d.storage.ok) + (d.storage.ok ? '' : ` <span class="mut">${esc(d.storage.msg)}</span>`)],
    ['Alamat web pakai HTTPS', okp(d.https) + ' <span class="mut">wajib untuk pembayaran sungguhan</span>'],
    ['SITE_URL diisi', okp(d.siteUrlSet) + ' <span class="mut">disarankan, supaya alamat webhook dan tautan kembali selalu benar</span>'],
    ['Gateway aktif', `<code>${esc(d.gateway)}</code>`],
    ['Cara pasang rank', `<code>${esc(d.delivery)}</code>` + (d.sim ? ' <span class="mut">dipaksa log selama mode simulasi</span>' : '')],
    ['Variabel yang belum diisi', d.missing.length ? d.missing.map((m) => `<code>${esc(m)}</code>`).join(' ') : okp(true, 'Lengkap')],
    ['Alamat webhook (isi di dashboard gateway)', `<code>${esc(d.webhook)}</code>`],
    ['Jadwal otomatis (harian)', `<span class="mut">${esc(cron)}</span>`],
    ['Kata sandi admin kuat', okp(d.strongPw)],
  ];
  return '<h1>Sistem</h1><dl class="kv card">' + rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('') + '</dl>' +
    '<h2>Tes koneksi ke server Minecraft</h2><p class="mut">Mengirim perintah <code>list</code> (hanya menampilkan pemain online) memakai cara pasang rank yang aktif.</p><button type="button" id="td">Tes sekarang</button>' +
    '<h2>Catatan error terakhir</h2><pre>' + esc(d.log.length ? d.log.join('\n') : 'Belum ada.') + '</pre>' +
    '<h2>Aktivitas admin terakhir</h2>' + (d.audits.length ? `<div class="wrap"><table><tr><th>Waktu</th><th>Oleh</th><th>Kejadian</th><th>Rincian</th></tr>${d.audits.map((e) => `<tr><td>${tgl(e.ts)}</td><td>${esc(e.actor)}</td><td>${esc(e.action)}</td><td>${esc(e.detail)}</td></tr>`).join('')}</table></div>` : '<p class="mut">Belum ada.</p>');
}

/* ---------- pengikat tombol dan formulir ---------- */
function bind(page) {
  document.querySelectorAll('[data-act]').forEach((b) => { b.onclick = () => run('act', { code: b.dataset.code, act: b.dataset.act }); });
  const mp = $('#mp');
  if (mp) mp.onsubmit = (e) => { e.preventDefault(); run('act', { code: mp.dataset.code, act: 'markpaid', confirm: mp.elements.confirm.value }); };
  const of = $('#of');
  if (of) of.onsubmit = (e) => { e.preventDefault(); location.hash = '#/orders?' + new URLSearchParams({ s: of.elements.s.value, q: of.elements.q.value.trim() }); };
  document.querySelectorAll('.pf').forEach((f) => {
    f.onsubmit = (e) => { e.preventDefault(); const x = f.elements; run('saveproduct', { key: f.dataset.key, name: x.name.value, price: x.price.value, sort: x.sort.value, active: x.active.checked, benefits: x.benefits.value, commands: x.commands.value }); };
  });
  document.querySelectorAll('[data-del]').forEach((b) => { b.onclick = () => { if (confirm('Hapus produk ini?')) run('delproduct', { key: b.dataset.del }); }; });
  const ap = $('#addp');
  if (ap) ap.onsubmit = (e) => { e.preventDefault(); run('addproduct', { key: ap.elements.key.value, name: ap.elements.name.value }); };
  const td = $('#td');
  if (td) td.onclick = () => { td.disabled = true; td.textContent = 'Menguji...'; run('testdelivery', {}); };
}

/* ---------- mulai ---------- */
if (TOKEN) start(); else gate();
