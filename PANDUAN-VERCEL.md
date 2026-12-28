# Pasang Zephyra SMP di Vercel

1. Upload isi folder ini ke repo GitHub (private). `vercel.json` harus di halaman depan repo.
2. Vercel: Add New > Project > impor repo > Deploy.
3. Di project: Storage > Marketplace > **Upstash Redis** > buat dan sambungkan ke project.
4. Settings > Environment Variables: salin semua variabel dari Netlify, ubah `SITE_URL`, tambah `CRON_SECRET` (teks acak panjang).
5. Redeploy.
6. Coba dengan `GATEWAY=sim` dulu, lalu ganti alamat callback gateway ke `https://DOMAINMU/api/webhook`.

## Nama domain
Kunci alamat ada di `public/assets/js/guard.js`. Kalau alamatmu bukan `zephyrasmpnew.vercel.app`, ubah `OFFICIAL`, `HOSTS`, dan pola pratinjau, kalau tidak situs menampilkan "Salinan tidak resmi".

## Jadwal kirim ulang rank
Hobby hanya sekali sehari. Untuk tiap 10 menit, pakai penjadwal luar (misal cron-job.org) yang membuka `https://DOMAINMU/api/cron` dengan header `Authorization: Bearer <CRON_SECRET>`, atau paket Pro dengan jadwal `*/10 * * * *`.

## Data lama
Pesanan, produk, harga, dan statistik di Netlify Blobs tidak ikut pindah. Harga perlu diisi ulang di panel admin.
