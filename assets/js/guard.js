/*! Zephyra SMP - hak cipta pemilik server. Dilarang menyalin atau menyebarkan ulang tanpa izin. Kode jejak: ZSMP-7CE4CA149C18 */
(function () {
  'use strict';
  /* ===== PENGATURAN =====
     LOCK = true  : situs hanya mau tampil di alamat resmi di bawah (salinan di alamat lain menampilkan peringatan).
     LOCK = false : kunci alamat dimatikan.
     Kalau nanti memasang domain sendiri, TAMBAHKAN domain itu ke HOSTS, kalau tidak situs asli ikut terkunci. */
  var LOCK = true;
  var OFFICIAL = 'https://zephyrasmp.vercel.app';
  var HOSTS = ['zephyrasmp.vercel.app', 'zephyrasmp.my.id', 'www.zephyrasmp.my.id', 'localhost', '127.0.0.1'];
  var SIG = 'ZSMP-7CE4CA149C18';

  var h = String(location.hostname || '').toLowerCase();
  var okHost = HOSTS.indexOf(h) > -1 || /^zephyrasmp-[a-z0-9-]+\.vercel\.app$/.test(h);   // pratinjau Vercel
  if (LOCK && !okHost && location.protocol !== 'file:') {
    try { window.stop(); } catch (e) { /* abaikan */ }
    document.documentElement.innerHTML = '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Salinan tidak resmi</title></head>' +
      '<body style="margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#06142a;color:#e8f4ff;font:16px/1.6 system-ui,sans-serif;text-align:center">' +
      '<main style="max-width:480px"><h1 style="font-size:1.5rem;margin:0 0 12px">Ini bukan situs resmi Zephyra SMP</h1>' +
      '<p style="margin:0 0 20px;color:#a9c4de">Halaman ini menyalin tampilan dan isi Zephyra SMP tanpa izin. Jangan memasukkan nick atau pembayaran di sini.</p>' +
      '<a href="' + OFFICIAL + '" style="display:inline-block;padding:12px 22px;background:#3fd6ff;color:#03182b;font-weight:700;text-decoration:none;border-radius:8px">Buka situs resmi</a></main></body>';
    window.__zpLocked = true;
    return;
  }
  window.__zpSig = SIG;

  /* ===== Penghalang pintasan: lihat sumber, simpan halaman, alat pengembang, klik kanan, seret gambar =====
     Hanya penghalang ringan untuk pengunjung biasa. Tidak bisa menghentikan yang memang niat menyalin. */
  function inField(t) {
    return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  }
  document.addEventListener('contextmenu', function (e) { if (!inField(e.target)) e.preventDefault(); }, true);
  document.addEventListener('dragstart', function (e) { if (e.target && (e.target.tagName === 'IMG' || e.target.tagName === 'A')) e.preventDefault(); }, true);
  document.addEventListener('keydown', function (e) {
    var code = e.code || '', c = e.ctrlKey || e.metaKey, s = e.shiftKey, a = e.altKey;
    var blocked =
      e.keyCode === 123 || code === 'F12' ||                                                  // F12
      (c && !s && !a && (code === 'KeyU' || code === 'KeyS')) ||                               // Ctrl+U (sumber), Ctrl+S (simpan)
      (c && s && !a && (code === 'KeyI' || code === 'KeyJ' || code === 'KeyC' || code === 'KeyK' || code === 'KeyE')) ||   // alat pengembang
      (e.metaKey && a && (code === 'KeyI' || code === 'KeyJ' || code === 'KeyU' || code === 'KeyC'));                      // versi Mac
    if (blocked) { e.preventDefault(); e.stopPropagation(); }
  }, true);
})();
