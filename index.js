/**
 * Cloudflare Worker — SIRUP IAIN Parepare dengan arsip D1
 * -------------------------------------------------------------------------
 * - Cron: sinkronisasi data RUP dari sirup.inaproc.id ke D1 (binding: DB)
 * - API publik (dibaca landing page https://sirup.iainpare.ac.id):
 *     GET /tahun                  daftar tahun + jumlah paket (dari D1)
 *     GET /paket?tahun=2026       paket aktif tahun tsb. (dari D1)
 *     GET /riwayat?tahun=2026     riwayat perubahan paket (dari D1)
 *     GET /status                 log sinkronisasi terakhir
 * - Admin:
 *     GET /sync?key=RAHASIA&tahun=2026   sinkron satu tahun
 *     GET /sync?key=RAHASIA&tahun=semua  sinkron semua tahun
 *   (key = secret SYNC_KEY di Settings > Variables and secrets)
 */

const SIRUP = 'https://sirup.inaproc.id/sirup/datatablectr/';
const KLDI = 'K1';                   // Kementerian Agama
const SATKER = 'IAIN PAREPARE';
const TAHUN_AWAL = 2020;
const CACHE_API = 300;               // cache respons publik 5 menit (data dari D1)

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const json = (data, maxAge = CACHE_API, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${maxAge}`, ...CORS },
});
const now = () => new Date().toISOString();
const tahunIni = () => new Date().getFullYear();

/* ------------------------------ SIRUP ------------------------------ */
function buildUrl(jenis, tahun, start, length) {
  const p = new URLSearchParams({
    idKldi: KLDI, tahun: String(tahun), sEcho: '1', iColumns: '8', sColumns: '',
    iDisplayStart: String(start), iDisplayLength: String(length),
    sSearch: SATKER, bRegex: 'false', iSortCol_0: '0', sSortDir_0: 'asc', iSortingCols: '1',
  });
  for (let i = 0; i < 8; i++) {
    p.set('mDataProp_' + i, String(i)); p.set('sSearch_' + i, '');
    p.set('bRegex_' + i, 'false'); p.set('bSearchable_' + i, 'true'); p.set('bSortable_' + i, String(i > 0));
  }
  return `${SIRUP}datarup${jenis}kldi?${p}`;
}

// SIRUP kadang lambat: batasi waktu tunggu dan coba ulang
async function sirupFetch(url, percobaan = 3, batasMs = 60000) {
  let galat;
  for (let i = 0; i < percobaan; i++) {
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), batasMs);
    try {
      const r = await fetch(url, { signal: ctl.signal, headers: {
        'User-Agent': 'Mozilla/5.0 (IAIN Parepare SIRUP Portal)', 'Accept': 'application/json, text/javascript, */*', 'X-Requested-With': 'XMLHttpRequest',
      } });
      if (!r.ok) throw new Error('SIRUP HTTP ' + r.status);
      return await r.json();
    } catch (e) { galat = e; await new Promise(res => setTimeout(res, 2000 * (i + 1))); }
    finally { clearTimeout(tm); }
  }
  throw new Error('SIRUP tidak merespons: ' + (galat?.message || galat));
}

async function ambilSirup(jenis, tahun) {
  const size = 500; let start = 0, rows = [], total = Infinity;
  while (start < total && start < 5000) {
    const j = await sirupFetch(buildUrl(jenis, tahun, start, size));
    total = Number(j.iTotalDisplayRecords || 0);
    rows = rows.concat(j.aaData || []);
    start += size;
    if (!j.aaData || j.aaData.length === 0) break;
  }
  const ok = r => String(r[1] || '').toUpperCase().startsWith(SATKER);
  if (jenis === 'penyedia') {
    // [id, satker, nama, pagu, metode, sumberDana, kodeRup, waktuPemilihan]
    return rows.filter(ok).map(r => ({ kode: String(r[6] || r[0]), jenis, tahun, nama: String(r[2] || '').trim(), pagu: Number(r[3] || 0),
      metode: String(r[4] || '-'), sumber_dana: String(r[5] || '-'), waktu: String(r[7] || '-'), satker: String(r[1] || '') }));
  }
  // swakelola: [id, satker, nama, pagu, sumberDana, kodeRup, waktu, -]
  return rows.filter(ok).map(r => ({ kode: String(r[5] || r[0]), jenis, tahun, nama: String(r[2] || '').trim(), pagu: Number(r[3] || 0),
    metode: 'Swakelola', sumber_dana: String(r[4] || '-'), waktu: String(r[6] || '-'), satker: String(r[1] || '') }));
}

/* ------------------------------ SINKRON ------------------------------ */
const KOLOM = ['nama', 'pagu', 'metode', 'sumber_dana', 'waktu', 'satker'];

async function sinkronTahun(env, tahun) {
  const db = env.DB, t0 = now();
  // log 'proses' yang tertinggal (>20 menit) ditandai gagal
  await db.prepare("UPDATE sync_log SET status='gagal', pesan='terputus', selesai=? WHERE status='proses' AND mulai < ?")
    .bind(t0, new Date(Date.now() - 20 * 60000).toISOString()).run();
  const log = await db.prepare('INSERT INTO sync_log (tahun, mulai, status) VALUES (?, ?, ?) RETURNING id').bind(tahun, t0, 'proses').first();
  try {
    const [pen, swa] = await Promise.all([ambilSirup('penyedia', tahun), ambilSirup('swakelola', tahun)]);
    const baruList = pen.concat(swa);

    const { results: lama } = await db.prepare('SELECT * FROM paket WHERE tahun = ?').bind(tahun).all();
    const mapLama = new Map(lama.map(r => [r.kode + '|' + r.jenis, r]));
    const seen = new Set();
    const st = []; let nBaru = 0, nUbah = 0, nHapus = 0;

    for (const p of baruList) {
      const key = p.kode + '|' + p.jenis; if (seen.has(key)) continue; seen.add(key);
      const old = mapLama.get(key);
      if (!old) {
        nBaru++;
        st.push(db.prepare(`INSERT INTO paket (kode, jenis, tahun, nama, pagu, metode, sumber_dana, waktu, satker, aktif, first_seen, last_seen)
          VALUES (?,?,?,?,?,?,?,?,?,1,?,?) ON CONFLICT(kode, jenis) DO UPDATE SET tahun=excluded.tahun, nama=excluded.nama, pagu=excluded.pagu,
          metode=excluded.metode, sumber_dana=excluded.sumber_dana, waktu=excluded.waktu, satker=excluded.satker, aktif=1, last_seen=excluded.last_seen`)
          .bind(p.kode, p.jenis, tahun, p.nama, p.pagu, p.metode, p.sumber_dana, p.waktu, p.satker, t0, t0));
        if (lama.length) st.push(db.prepare('INSERT INTO riwayat (kode, jenis, tahun, aksi, nilai_baru, waktu) VALUES (?,?,?,?,?,?)')
          .bind(p.kode, p.jenis, tahun, 'baru', `${p.nama} | Rp ${p.pagu}`, t0));
        continue;
      }
      const beda = KOLOM.filter(k => String(old[k] ?? '') !== String(p[k] ?? ''));
      if (beda.length) nUbah++;
      for (const k of beda) st.push(db.prepare('INSERT INTO riwayat (kode, jenis, tahun, aksi, kolom, nilai_lama, nilai_baru, waktu) VALUES (?,?,?,?,?,?,?,?)')
        .bind(p.kode, p.jenis, tahun, 'ubah', k, String(old[k] ?? ''), String(p[k] ?? ''), t0));
      if (!old.aktif) st.push(db.prepare('INSERT INTO riwayat (kode, jenis, tahun, aksi, waktu) VALUES (?,?,?,?,?)').bind(p.kode, p.jenis, tahun, 'aktif_lagi', t0));
      st.push(db.prepare('UPDATE paket SET nama=?, pagu=?, metode=?, sumber_dana=?, waktu=?, satker=?, aktif=1, last_seen=? WHERE kode=? AND jenis=?')
        .bind(p.nama, p.pagu, p.metode, p.sumber_dana, p.waktu, p.satker, t0, p.kode, p.jenis));
    }
    // Paket yang tidak lagi muncul di SIRUP -> nonaktif (tetap diarsipkan)
    for (const old of lama) {
      if (old.aktif && !seen.has(old.kode + '|' + old.jenis)) {
        nHapus++;
        st.push(db.prepare('UPDATE paket SET aktif=0 WHERE kode=? AND jenis=?').bind(old.kode, old.jenis));
        st.push(db.prepare('INSERT INTO riwayat (kode, jenis, tahun, aksi, nilai_lama, waktu) VALUES (?,?,?,?,?,?)')
          .bind(old.kode, old.jenis, tahun, 'hapus', `${old.nama} | Rp ${old.pagu}`, t0));
      }
    }
    // Pengaman: bila SIRUP mengembalikan 0 paket padahal arsip ada, jangan nonaktifkan semuanya
    if (baruList.length === 0 && lama.some(r => r.aktif)) throw new Error('SIRUP mengembalikan 0 paket; sinkron dibatalkan agar arsip aman');

    for (let i = 0; i < st.length; i += 80) await db.batch(st.slice(i, i + 80));
    await db.prepare('UPDATE sync_log SET selesai=?, penyedia=?, swakelola=?, baru=?, ubah=?, hapus=?, status=? WHERE id=?')
      .bind(now(), pen.length, swa.length, nBaru, nUbah, nHapus, 'ok', log.id).run();
    return { tahun, status: 'ok', penyedia: pen.length, swakelola: swa.length, baru: nBaru, ubah: nUbah, hapus: nHapus };
  } catch (e) {
    await db.prepare('UPDATE sync_log SET selesai=?, status=?, pesan=? WHERE id=?').bind(now(), 'gagal', String(e.message || e).slice(0, 500), log.id).run();
    return { tahun, status: 'gagal', pesan: String(e.message || e) };
  }
}

async function sinkronBanyak(env, daftar) {
  const hasil = [];
  for (const t of daftar) hasil.push(await sinkronTahun(env, t)); // berurutan agar ramah ke SIRUP
  return hasil;
}
const semuaTahun = () => { const a = []; for (let t = tahunIni() + 1; t >= TAHUN_AWAL; t--) a.push(t); return a; };

/* ------------------------------ API BACA ------------------------------ */
async function apiTahun(env) {
  const { results } = await env.DB.prepare(`SELECT tahun,
      SUM(CASE WHEN jenis='penyedia' THEN 1 ELSE 0 END) AS penyedia,
      SUM(CASE WHEN jenis='swakelola' THEN 1 ELSE 0 END) AS swakelola
    FROM paket WHERE aktif=1 GROUP BY tahun ORDER BY tahun DESC`).all();
  const last = await env.DB.prepare("SELECT MAX(selesai) AS t FROM sync_log WHERE status='ok'").first();
  return { satker: SATKER, tahun: results, diperbarui: last?.t || null, sumber: 'D1 (arsip SIRUP LKPP)' };
}

async function apiPaket(env, ctx, tahun) {
  let { results } = await env.DB.prepare('SELECT kode, jenis, nama, pagu, metode, sumber_dana, waktu, satker FROM paket WHERE tahun=? AND aktif=1').bind(tahun).all();
  // Belum pernah disinkron? ambil sekarang agar halaman tidak kosong
  if (!results.length) {
    const pernah = await env.DB.prepare("SELECT 1 FROM sync_log WHERE tahun=? AND status='ok' LIMIT 1").bind(tahun).first();
    if (!pernah) {
      // coba sinkron cepat (maks 20 dtk); bila SIRUP lambat, lanjutkan di latar belakang
      const kerja = sinkronTahun(env, tahun);
      const selesai = await Promise.race([kerja.then(() => true), new Promise(r => setTimeout(() => r(false), 20000))]);
      if (!selesai) { ctx.waitUntil(kerja); return { error: 'Data tahun ' + tahun + ' sedang disinkron dari SIRUP, coba lagi beberapa saat.' }; }
      ({ results } = await env.DB.prepare('SELECT kode, jenis, nama, pagu, metode, sumber_dana, waktu, satker FROM paket WHERE tahun=? AND aktif=1').bind(tahun).all());
    }
  }
  const last = await env.DB.prepare("SELECT selesai FROM sync_log WHERE tahun=? AND status='ok' ORDER BY id DESC LIMIT 1").bind(tahun).first();
  const map = r => ({ kode: r.kode, nama: r.nama, pagu: r.pagu, metode: r.metode, sumberDana: r.sumber_dana, waktu: r.waktu, satker: r.satker });
  return { satker: SATKER, tahun,
    penyedia: results.filter(r => r.jenis === 'penyedia').map(map),
    swakelola: results.filter(r => r.jenis === 'swakelola').map(map),
    sumber: 'https://sirup.inaproc.id', diperbarui: last?.selesai || now() };
}

async function apiRiwayat(env, tahun) {
  const q = tahun
    ? env.DB.prepare('SELECT r.*, p.nama FROM riwayat r LEFT JOIN paket p ON p.kode=r.kode AND p.jenis=r.jenis WHERE r.tahun=? ORDER BY r.id DESC LIMIT 300').bind(tahun)
    : env.DB.prepare('SELECT r.*, p.nama FROM riwayat r LEFT JOIN paket p ON p.kode=r.kode AND p.jenis=r.jenis ORDER BY r.id DESC LIMIT 300');
  return { riwayat: (await q.all()).results };
}


/* ------------------------------ DETAIL PAKET ------------------------------ */
// Mengambil potongan HTML detail paket dari SIRUP (disimpan di cache 24 jam).
// Halaman portal mem-parsing HTML ini dan hanya memakai teksnya (aman).
async function apiDetail(request, ctx, jenis, kode) {
  const cache = caches.default;
  const key = new Request(`https://cache.local/detail/${jenis}/${kode}`);
  const hit = await cache.match(key);
  if (hit) return hit;
  const path = jenis === 'swakelola' ? 'detailPaketSwakelolaPublic2017' : 'detailPaketPenyediaPublic2017';
  const url = `https://sirup.inaproc.id/sirup/home/${path}/${kode}`;
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 30000);
  let html;
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (IAIN Parepare SIRUP Portal)', 'Accept': 'text/html' } });
    if (!r.ok) throw new Error('SIRUP HTTP ' + r.status);
    html = await r.text();
  } finally { clearTimeout(tm); }
  if (!/Kode RUP/i.test(html)) return json({ error: 'Detail paket tidak ditemukan' }, 300, 404);
  const res = json({ jenis, kode, sumber: url, html }, 86400);
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

/* ------------------------------ SPSE KEMENAG ------------------------------ */
// Mencocokkan paket RUP IAIN Parepare (Tender/Seleksi/Pengadaan Langsung) dengan paket di
// spse.inaproc.id/kemenag melalui Kode RUP, lalu memperbarui tahapan, HPS dan nilai kontrak.
// Dibuat hemat: hanya paket IAIN Parepare yang dicari (puluhan permintaan, bukan ribuan).
const SPSE = 'https://spse.inaproc.id/kemenag';
const SPSE_UA = 'Mozilla/5.0 (IAIN Parepare SIRUP Portal; +https://sirup.iainpare.ac.id)';
const SPSE_JENIS = {
  tender:    { page: 'lelang',    dt: 'lelang', detail: 'pengumumanlelang', iTahap: 3, iHps: 4, iMetode: 6, iKontrak: 10 },
  nontender: { page: 'nontender', dt: 'pl',     detail: 'pengumumanpl',     iTahap: 3, iHps: 4, iMetode: 5, iKontrak: 8 },
};
const metodeKeJenis = m => {
  m = String(m || '').toLowerCase();
  if (/tender|seleksi/.test(m)) return 'tender';
  if (/pengadaan langsung|penunjukan langsung/.test(m)) return 'nontender';
  return null;                                   // E-Purchasing, Dikecualikan, Swakelola: tidak lewat SPSE
};
const strip = s => String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

// Sesi SPSE: ambil cookie + authenticityToken dari halaman daftar
async function spseSesi(jenis, tahun, budget) {
  const J = SPSE_JENIS[jenis];
  budget.n++;
  const r = await fetch(`${SPSE}/${J.page}?tahun=${tahun}&instansiId=K1`, { headers: { 'User-Agent': SPSE_UA, 'Accept': 'text/html' } });
  const html = await r.text();
  const tok = (html.match(/authenticityToken\s*=\s*'([^']+)'/) || [])[1];
  if (!tok) throw new Error('token SPSE tidak ditemukan');
  const sc = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : (r.headers.get('set-cookie') ? [r.headers.get('set-cookie')] : []);
  const cookie = sc.map(c => c.split(';')[0]).join('; ');
  return { jenis, tahun, tok, cookie };
}

async function spseCari(s, kata, budget) {
  const J = SPSE_JENIS[s.jenis];
  const p = new URLSearchParams(); p.append('draw', '1');
  for (let i = 0; i < 6; i++) {
    const ok = i === 3 ? 'false' : 'true';         // kolom Tahapan tidak bisa dicari/diurutkan
    p.append(`columns[${i}][data]`, String(i)); p.append(`columns[${i}][name]`, '');
    p.append(`columns[${i}][searchable]`, ok); p.append(`columns[${i}][orderable]`, ok);
    p.append(`columns[${i}][search][value]`, ''); p.append(`columns[${i}][search][regex]`, 'false');
  }
  p.append('order[0][column]', '5'); p.append('order[0][dir]', 'desc');
  p.append('start', '0'); p.append('length', '50');
  p.append('search[value]', kata); p.append('search[regex]', 'false');
  p.append('authenticityToken', s.tok);
  budget.n++;
  const r = await fetch(`${SPSE}/dt/${J.dt}?rekanan=&tahun=${s.tahun}&instansiId=K1`, { method: 'POST', body: p, headers: {
    'User-Agent': SPSE_UA, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest',
    'Accept': 'application/json, text/javascript, */*; q=0.01', 'Referer': `${SPSE}/${J.page}?tahun=${s.tahun}&instansiId=K1`, ...(s.cookie ? { 'Cookie': s.cookie } : {}),
  } });
  if (!r.ok) throw new Error('SPSE dt HTTP ' + r.status);
  const j = await r.json();
  return (j.data || []).map(x => ({
    kode: String(x[0]), nama: strip(x[1]), tahap: strip(x[J.iTahap]), hps: strip(x[J.iHps]),
    metode: strip(x[J.iMetode]), kontrak: strip(x[J.iKontrak]),
  }));
}

async function spseDetail(jenis, kodeSpse, budget) {
  const J = SPSE_JENIS[jenis];
  budget.n++;
  const url = `${SPSE}/${J.page}/${kodeSpse}/${J.detail}`;
  const r = await fetch(url, { headers: { 'User-Agent': SPSE_UA, 'Accept': 'text/html' } });
  if (!r.ok) return { rup: [], satker: '', url, http: r.status };
  const t = strip(await r.text());
  const iR = t.indexOf('Kode RUP Nama Paket Sumber Dana');
  const blokRup = iR > -1 ? t.slice(iR + 31, iR + 700).split(/Tanggal Pembuatan|Tahap Paket|K\/L\/PD|Satuan Kerja/)[0] : '';
  const rup = [...new Set((blokRup.match(/\b\d{7,10}\b/g) || []))];
  const satker = ((t.match(/Satuan Kerja\s+(.{3,90}?)\s+(Jenis Pengadaan|Kategori|Metode Pengadaan|Sistem Pengadaan|Tahun Anggaran|Nilai Pagu|Lokasi)/) || [])[1] || '').trim();
  return { rup, satker, url };
}

const nilaiKontrak = s => (/belum dibuat/i.test(s || '') ? null : (s || null));
// "2,3 M" / "199,6 Jt" / "15 Jt" / "Rp. 1.234.000" -> angka rupiah (perkiraan)
const angkaHps = s => {
  s = String(s || '').trim(); const m = s.match(/([\d.,]+)\s*(T|M|Jt|Rb)?/i); if (!m) return 0;
  const sat = { t: 1e12, m: 1e9, jt: 1e6, rb: 1e3 }[(m[2] || '').toLowerCase()];
  return sat ? parseFloat(m[1].replace(/\./g, '').replace(',', '.')) * sat : Number(m[1].replace(/[.,]/g, '')) || 0;
};
const hpsMasukAkal = (hps, pagu) => { const h = angkaHps(hps); return !h || !pagu || (h <= pagu * 1.02 && h >= pagu * 0.4); };
const kataKunci = nama => String(nama).replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean).slice(0, 6).join(' ');

async function sinkronSpse(env, tahunList, maxReq = 45) {
  const db = env.DB, t0 = now(), budget = { n: 0 }, hasil = { diperbarui: 0, ditemukan: 0, dicari: 0, galat: [], diag: [] };
  const sesi = {};
  const getSesi = async (jenis, tahun) => (sesi[jenis + tahun] ||= await spseSesi(jenis, tahun, budget));

  for (const tahun of tahunList) {
    if (budget.n >= maxReq) break;
    // 1) Perbarui paket yang sudah cocok dan belum selesai
    const { results: cocok } = await db.prepare(
      "SELECT * FROM spse_paket WHERE tahun=? AND (tahap IS NULL OR tahap NOT LIKE '%Selesai%') ORDER BY diperbarui ASC").bind(tahun).all();
    for (const s of cocok) {
      if (budget.n >= maxReq) break;
      try {
        const rows = await spseCari(await getSesi(s.jenis, tahun), s.kode_spse, budget);
        const x = rows.find(r => r.kode === s.kode_spse);
        if (x) { await db.prepare('UPDATE spse_paket SET nama_spse=?, tahap=?, hps=?, nilai_kontrak=?, metode=?, diperbarui=? WHERE kode_spse=?')
          .bind(x.nama, x.tahap, x.hps, nilaiKontrak(x.kontrak), x.metode, t0, s.kode_spse).run(); hasil.diperbarui++; }
      } catch (e) { hasil.galat.push('refresh ' + s.kode_spse + ': ' + String(e.message || e).slice(0, 160)); break; }
    }
    // 2) Cari paket IAIN Parepare yang belum ditemukan (dicoba ulang paling cepat 3 hari sekali)
    const batas = new Date(Date.now() - 3 * 86400000).toISOString();
    const { results: calon } = await db.prepare(`SELECT p.kode, p.nama, p.metode, p.pagu FROM paket p
        LEFT JOIN spse_paket s ON s.kode_rup = p.kode
        LEFT JOIN spse_cari c ON c.kode_rup = p.kode
      WHERE p.tahun=? AND p.jenis='penyedia' AND p.aktif=1 AND s.kode_rup IS NULL AND (c.terakhir IS NULL OR c.terakhir < ?)
      ORDER BY c.terakhir IS NOT NULL, p.pagu DESC`).bind(tahun, batas).all();
    const { results: semuaRup } = await db.prepare("SELECT kode FROM paket WHERE tahun BETWEEN ? AND ? AND jenis='penyedia'").bind(tahun - 1, tahun + 1).all();
    const rupKita = new Set(semuaRup.map(r => r.kode));
    for (const c of calon) {
      const jenis = metodeKeJenis(c.metode); if (!jenis) continue;
      if (budget.n >= maxReq - 4) break;
      hasil.dicari++;
      try {
        const { results: dikenal } = await db.prepare('SELECT kode_spse FROM spse_paket').all();
        const sudah = new Set(dikenal.map(r => r.kode_spse));
        let ketemu = false;
        // tender/seleksi besar kadang tercatat di TA sebelumnya (mis. proyek SBSN)
        const tahunCari = jenis === 'tender' ? [tahun, tahun - 1] : [tahun];
        let rows = [];
        for (const tc of tahunCari) {
          if (budget.n >= maxReq - 3) break;
          const mentah = await spseCari(await getSesi(jenis, tc), kataKunci(c.nama), budget);
          const hasilCari = mentah.filter(x => !sudah.has(x.kode) && hpsMasukAkal(x.hps, c.pagu));
          hasil.diag.push(`${c.kode}@${tc}:r${mentah.length}/h${hasilCari.length}`);
          if (hasilCari.length) { rows = hasilCari; break; }
        }
        for (const x of rows.slice(0, 4)) {
          if (sudah.has(x.kode) || budget.n >= maxReq) continue;
          const d = await spseDetail(jenis, x.kode, budget);
          hasil.diag.push(`${x.kode}:${d.http ? 'http' + d.http : (d.rup.join(',') || 'rup?')}`);
          if (!d) continue;
          for (const kodeRup of d.rup.filter(k => rupKita.has(k))) {
            await db.prepare(`INSERT INTO spse_paket (kode_rup, kode_spse, jenis, tahun, nama_spse, tahap, hps, nilai_kontrak, metode, satker, url, ditemukan, diperbarui)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(kode_rup) DO UPDATE SET kode_spse=excluded.kode_spse, nama_spse=excluded.nama_spse, tahap=excluded.tahap, hps=excluded.hps,
              nilai_kontrak=excluded.nilai_kontrak, metode=excluded.metode, url=excluded.url, diperbarui=excluded.diperbarui
              WHERE excluded.tahap NOT LIKE '%Dibatalkan%' OR spse_paket.tahap LIKE '%Dibatalkan%'`)      // paket batal tidak menimpa paket ulang/aktif
              .bind(kodeRup, x.kode, jenis, tahun, x.nama ?? null, x.tahap ?? null, x.hps ?? null, nilaiKontrak(x.kontrak), x.metode ?? null, d.satker ?? null, d.url ?? null, t0, t0).run();
            await db.prepare('DELETE FROM spse_cari WHERE kode_rup=?').bind(kodeRup).run();
            hasil.ditemukan++; if (kodeRup === c.kode) ketemu = true;
          }
          sudah.add(x.kode);
          if (ketemu) break;
        }
        if (!ketemu) await db.prepare('INSERT INTO spse_cari (kode_rup, terakhir) VALUES (?,?) ON CONFLICT(kode_rup) DO UPDATE SET terakhir=excluded.terakhir, percobaan=percobaan+1').bind(c.kode, t0).run();
      } catch (e) {
        hasil.galat.push(c.kode + ': ' + String(e.message || e).slice(0, 160));
        if (/token|sesi|HTTP 4|HTTP 5/i.test(String(e.message || e))) break;   // sesi bermasalah: hentikan putaran
      }
    }
  }
  hasil.permintaan = budget.n;
  // catat hasil ke sync_log (tahun=0 menandai sinkron SPSE) agar bisa dilihat di /status
  try {
    await db.prepare('INSERT INTO sync_log (tahun, mulai, selesai, baru, ubah, status, pesan) VALUES (0,?,?,?,?,?,?)')
      .bind(t0, now(), hasil.ditemukan, hasil.diperbarui, hasil.galat.length ? 'spse-galat' : 'spse-ok',
        JSON.stringify({ tahun: tahunList, dicari: hasil.dicari, permintaan: budget.n, galat: hasil.galat.slice(0, 3), diag: hasil.diag.slice(0, 12) }).slice(0, 900)).run();
  } catch (e) {}
  console.log('sinkronSpse', JSON.stringify(hasil));
  return hasil;
}

async function apiSpse(env, tahun) {
  const db = env.DB;
  const { results: cocok } = await db.prepare(`SELECT s.*, p.nama, p.pagu, p.metode AS metode_rup, p.waktu FROM spse_paket s
      JOIN paket p ON p.kode = s.kode_rup AND p.jenis='penyedia' WHERE s.tahun=? ORDER BY p.pagu DESC`).bind(tahun).all();
  const { results: belum } = await db.prepare(`SELECT p.kode, p.nama, p.pagu, p.metode, p.waktu FROM paket p
      LEFT JOIN spse_paket s ON s.kode_rup = p.kode
      WHERE p.tahun=? AND p.jenis='penyedia' AND p.aktif=1 AND s.kode_rup IS NULL ORDER BY p.pagu DESC`).bind(tahun).all();
  const last = await db.prepare('SELECT MAX(diperbarui) AS t FROM spse_paket WHERE tahun=?').bind(tahun).first();
  return {
    tahun,
    paket: cocok.map(r => ({ kodeRup: r.kode_rup, kodeSpse: r.kode_spse, jenis: r.jenis, nama: r.nama, namaSpse: r.nama_spse, pagu: r.pagu,
      metode: r.metode || r.metode_rup, tahap: r.tahap, hps: r.hps, nilaiKontrak: r.nilai_kontrak, url: r.url, waktu: r.waktu })),
    belumDitemukan: belum.filter(b => metodeKeJenis(b.metode)).map(b => ({ kode: b.kode, nama: b.nama, pagu: b.pagu, metode: b.metode, waktu: b.waktu })),
    bukanSpse: belum.filter(b => !metodeKeJenis(b.metode)).length,
    diperbarui: last?.t || null,
    sumber: SPSE,
  };
}

/* ------------------------------ HANDLER ------------------------------ */
export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(request.url), p = url.pathname;
    try {
      if (p === '/tahun') return json(await apiTahun(env));
      if (p === '/paket') {
        const t = parseInt(url.searchParams.get('tahun') || tahunIni(), 10);
        if (!(t >= TAHUN_AWAL && t <= tahunIni() + 1)) return json({ error: 'tahun tidak valid' }, 60, 400);
        return json(await apiPaket(env, ctx, t));
      }
      if (p === '/riwayat') {
        const t = parseInt(url.searchParams.get('tahun') || '0', 10) || null;
        return json(await apiRiwayat(env, t));
      }
      if (p === '/spse') {
        const t = parseInt(url.searchParams.get('tahun') || tahunIni(), 10);
        if (!(t >= TAHUN_AWAL && t <= tahunIni() + 1)) return json({ error: 'tahun tidak valid' }, 60, 400);
        // Pemicu otomatis: bila tahun ini belum disinkron >50 menit, jalankan 1 putaran singkat di latar belakang
        const tanda = '__sync__' + t, mk = await env.DB.prepare('SELECT terakhir FROM spse_cari WHERE kode_rup=?').bind(tanda).first();
        const sinkronJalan = !mk || (Date.now() - Date.parse(mk.terakhir)) > 50 * 60000;
        if (sinkronJalan) {
          await env.DB.prepare('INSERT INTO spse_cari (kode_rup, terakhir) VALUES (?,?) ON CONFLICT(kode_rup) DO UPDATE SET terakhir=excluded.terakhir').bind(tanda, now()).run();
          ctx.waitUntil(sinkronSpse(env, [t], 14));
        }
        const data = await apiSpse(env, t);
        data.sinkronBerjalan = sinkronJalan;
        return json(data, sinkronJalan ? 30 : CACHE_API);
      }
      if (p === '/sync-spse') {
        if (!env.SYNC_KEY || url.searchParams.get('key') !== env.SYNC_KEY) return json({ error: 'tidak diizinkan' }, 0, 403);
        const t = parseInt(url.searchParams.get('tahun') || tahunIni(), 10);
        return json({ hasil: await sinkronSpse(env, [t]) }, 0);
      }
      if (p === '/detail') {
        const jenis = url.searchParams.get('jenis') === 'swakelola' ? 'swakelola' : 'penyedia';
        const kode = String(url.searchParams.get('kode') || '');
        if (!/^\d{4,12}$/.test(kode)) return json({ error: 'kode tidak valid' }, 60, 400);
        return await apiDetail(request, ctx, jenis, kode);
      }
      if (p === '/logo') {
        // Logo IAIN Parepare untuk kop PDF (diteruskan dengan header CORS, cache 7 hari)
        const cache = caches.default, key = new Request('https://cache.local/logo-iain');
        const hit = await cache.match(key); if (hit) return hit;
        const r = await fetch('https://www.iainpare.ac.id/web/image/36058-052d94e0/LOGO%20IAIN.png?height=256');
        if (!r.ok) return json({ error: 'logo tidak tersedia' }, 60, 502);
        const res = new Response(r.body, { headers: { 'Content-Type': r.headers.get('Content-Type') || 'image/png', 'Cache-Control': 'public, max-age=604800', ...CORS } });
        ctx.waitUntil(cache.put(key, res.clone()));
        return res;
      }
      if (p === '/status') {
        const { results } = await env.DB.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT 20').all();
        return json({ sync: results }, 60);
      }
      if (p === '/sync') {
        if (!env.SYNC_KEY || url.searchParams.get('key') !== env.SYNC_KEY) return json({ error: 'tidak diizinkan' }, 0, 403);
        const t = url.searchParams.get('tahun') || String(tahunIni());
        const daftar = t === 'semua' ? semuaTahun() : [parseInt(t, 10)];
        return json({ hasil: await sinkronBanyak(env, daftar) }, 0);
      }
      const info = { info: 'API SIRUP IAIN Parepare (arsip D1)', endpoint: ['/tahun', '/paket?tahun=2026', '/riwayat?tahun=2026', '/detail?jenis=penyedia&kode=23363543', '/spse?tahun=2026', '/status'] };
      // alamat tak dikenal: 404 dengan cache singkat (agar tidak tersimpan lama di browser)
      return p === '/' ? json(info, 300) : json({ error: 'endpoint tidak ditemukan', ...info }, 30, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 0, 500);
    }
  },

  // Cron Trigger (lihat wrangler.jsonc)
  async scheduled(event, env, ctx) {
    let daftar;
    if (event.cron === '30 19 * * 6') daftar = semuaTahun();                               // Mingguan: semua tahun
    else if (event.cron === '0 19 * * *') daftar = [tahunIni() + 1, tahunIni(), tahunIni() - 1]; // Harian
    else if (event.cron === '45 * * * *') {                                                   // Per jam: status SPSE
      await env.DB.prepare('INSERT INTO spse_cari (kode_rup, terakhir) VALUES (?,?) ON CONFLICT(kode_rup) DO UPDATE SET terakhir=excluded.terakhir').bind('__sync__' + tahunIni(), now()).run();
      // utamakan tahun berjalan; sisa kuota dipakai untuk tahun-tahun sebelumnya (s.d. TAHUN_AWAL)
      const urut = [tahunIni(), tahunIni() - 1, tahunIni() + 1];
      for (let t = tahunIni() - 2; t >= TAHUN_AWAL; t--) urut.push(t);
      ctx.waitUntil(sinkronSpse(env, urut));
      return;
    }
    else {                                                                                  // Per jam: ulangi yang gagal / belum ada
      const { results } = await env.DB.prepare(`SELECT tahun, (SELECT status FROM sync_log s2 WHERE s2.tahun=s1.tahun ORDER BY id DESC LIMIT 1) AS st
        FROM sync_log s1 GROUP BY tahun`).all();
      const ok = new Set(results.filter(r => r.st === 'ok').map(r => r.tahun));
      daftar = semuaTahun().filter(t => !ok.has(t)).slice(0, 2);
      if (!daftar.length) return;
    }
    ctx.waitUntil(sinkronBanyak(env, daftar));
  },
};
