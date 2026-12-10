-- =====================================================================
-- Skema D1: arsip RUP IAIN Parepare (sumber: SIRUP LKPP)
-- Jalankan sekali di Cloudflare Dashboard > D1 > sirup-db > Console
-- =====================================================================

-- Data paket terkini (satu baris per paket per jenis)
CREATE TABLE IF NOT EXISTS paket (
  kode        TEXT    NOT NULL,           -- Kode RUP
  jenis       TEXT    NOT NULL,           -- 'penyedia' | 'swakelola'
  tahun       INTEGER NOT NULL,           -- tahun anggaran
  nama        TEXT    NOT NULL,
  pagu        INTEGER NOT NULL DEFAULT 0,
  metode      TEXT,
  sumber_dana TEXT,
  waktu       TEXT,                       -- waktu pemilihan/pelaksanaan (teks SIRUP)
  satker      TEXT,
  aktif       INTEGER NOT NULL DEFAULT 1, -- 0 = sudah tidak ada di SIRUP
  first_seen  TEXT    NOT NULL,           -- pertama kali tercatat
  last_seen   TEXT    NOT NULL,           -- terakhir terlihat di SIRUP
  PRIMARY KEY (kode, jenis)
);
CREATE INDEX IF NOT EXISTS idx_paket_tahun ON paket (tahun, aktif);

-- Riwayat perubahan (paket baru, pagu/nama/metode berubah, dihapus, muncul lagi)
CREATE TABLE IF NOT EXISTS riwayat (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kode       TEXT NOT NULL,
  jenis      TEXT NOT NULL,
  tahun      INTEGER NOT NULL,
  aksi       TEXT NOT NULL,               -- 'baru' | 'ubah' | 'hapus' | 'aktif_lagi'
  kolom      TEXT,                        -- kolom yang berubah (untuk 'ubah')
  nilai_lama TEXT,
  nilai_baru TEXT,
  waktu      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_riwayat_tahun ON riwayat (tahun, waktu);
CREATE INDEX IF NOT EXISTS idx_riwayat_kode ON riwayat (kode, jenis);

-- Log setiap sinkronisasi
CREATE TABLE IF NOT EXISTS sync_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  tahun     INTEGER NOT NULL,
  mulai     TEXT NOT NULL,
  selesai   TEXT,
  penyedia  INTEGER,
  swakelola INTEGER,
  baru      INTEGER DEFAULT 0,
  ubah      INTEGER DEFAULT 0,
  hapus     INTEGER DEFAULT 0,
  status    TEXT,                         -- 'ok' | 'gagal'
  pesan     TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_tahun ON sync_log (tahun, id);
