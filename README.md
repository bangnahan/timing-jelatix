# Timing Lomba ala parkrun

Aplikasi web untuk timing lomba lari kecil. Dibuka di browser HP, tanpa install aplikasi.

- **Start**: petugas menekan START tepat saat pistol (gun time).
- **Finish**: petugas menekan tombol merah setiap satu pelari melewati garis (posisi + jam).
- **Scan**: petugas scan QR di bib sesuai urutan antre. Bisa juga ketik nomor bib.
- **Hasil**: tap ke-N dipasangkan dengan scan ke-N. Ada mode koreksi (hapus/sisip waktu atau bib, ubah bib), filter kategori, unduh CSV.
- **Admin**: PIN panitia, upload daftar peserta (CSV), reset data.

Semua catatan disimpan dulu di HP, lalu dikirim ke server saat ada sinyal. Jam tiap HP disamakan dengan jam server secara otomatis setiap kali online.

Teknologi: Node.js 22+ tanpa paket tambahan (tidak perlu `npm install`). Database SQLite bawaan Node, disimpan di folder `data/`. Kalau Node lebih lama, otomatis pakai file JSON.

## Pasang di CloudPanel (lewat GitHub)

1. **Buat situs Node.js.** Di CloudPanel: *Sites → Add Site → Create a Node.js Site*. Isi domain (misalnya `timing.budayarun.com`), pilih **Node.js 22** (atau lebih baru), **App Port `3000`**. Catat nama *Site User*.
2. **Arahkan domain.** Buat DNS record A untuk subdomain itu ke IP VPS.
3. **Ambil kode.** SSH sebagai site user, lalu:
   ```
   cd ~/htdocs/<domain>
   git clone https://github.com/bangnahan/timing-jelatix.git .
   ```
   Kalau Git menolak karena folder tidak kosong, hapus dulu file bawaan di folder itu.
4. **Isi PIN.**
   ```
   cp config.example.json config.json
   nano config.json
   ```
   Ubah `"pin"` jadi PIN panitia. Kalau App Port bukan 3000, samakan `"port"`. File `config.json` tidak ikut ke GitHub, jadi PIN aman walaupun repo-nya publik.
5. **Jalankan.**
   ```
   node -v
   pm2 start server.js --name timing
   pm2 save
   ```
   Kalau `pm2` belum ada: `npm install -g pm2`. Supaya hidup lagi setelah VPS restart, tambahkan di *Cron Jobs* situs: `@reboot` dengan perintah `pm2 resurrect`. Tidak perlu `npm install`.
6. **Pasang SSL.** Di situs → *SSL/TLS → Actions → New Let's Encrypt Certificate*. **Wajib**: kamera HP hanya bisa dipakai di https.
7. **Cek.** Buka `https://<domain>` di HP. Log: `pm2 logs timing`.

**Update versi baru:** `cd ~/htdocs/<domain> && git pull && pm2 restart timing`. Data lomba ada di folder `data/` dan tidak tersentuh oleh `git pull`.

## Versi demo

`demo/index.html` adalah versi tanpa server untuk latihan: semua data hanya di satu HP. Bisa dibuka langsung di browser. Kamera langsung hanya jalan di versi server.

## Persiapan sebelum lomba

1. Di setiap HP panitia, buka situsnya saat **masih ada sinyal**, masuk *Admin*, isi PIN. Ini juga menyimpan aplikasi di HP supaya bisa dibuka tanpa sinyal.
2. Upload daftar peserta di *Admin* (kolom: `bib,nama,kategori,gender`, lihat `peserta-contoh.csv`). Opsional, tapi membuat nama muncul saat scan.
3. Coba alurnya (start, beberapa tap, beberapa scan), lalu *Admin → Reset data lomba di server* dan *Kosongkan data di HP ini* di tiap HP.
4. Saat lomba: jangan tutup tab dengan "hapus data browser" dan jangan pakai mode penyamaran (incognito), karena data tertunda disimpan di browser.
5. Lencana di kanan atas: **Tersinkron** (aman), **n tertunda** (menunggu sinyal), **Offline**.

## Catatan

- Kalau tap lebih banyak/sedikit dari scan, baris yang tidak berpasangan ditandai di *Hasil*. Perbaiki lewat *Mode koreksi*.
- QR bib boleh berisi nomor bib (`017`), kode tiket peserta (`TKT-ABC123`), atau teks/URL yang memuat salah satunya. Supaya kode tiket dikenali, upload daftar peserta dengan kolom kode tiket (judul kolom memuat kata "tiket", "ticket" atau "kode"). QR yang tidak cocok dengan peserta mana pun dicatat utuh dan ditandai.
- Nomor bib 017 dan 17 dianggap sama, dan yang tampil mengikuti daftar peserta (017).
- Backup otomatis dibuat di folder `data/` setiap kali reset.
- `jsQR.js` (pembaca QR) berlisensi Apache-2.0, lihat `public/jsQR-LICENSE.txt`.
