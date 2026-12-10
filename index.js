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
      return json({ info: 'API SIRUP IAIN Parepare (arsip D1)', endpoint: ['/tahun', '/paket?tahun=2026', '/riwayat?tahun=2026', '/detail?jenis=penyedia&kode=23363543', '/status'] }, 3600);
    } catch (e) {
      return json({ error: String(e.message || e) }, 0, 500);
    }
  },

  // Cron Trigger (lihat wrangler.jsonc)
  async scheduled(event, env, ctx) {
    let daftar;
    if (event.cron === '30 19 * * 6') daftar = semuaTahun();                               // Mingguan: semua tahun
    else if (event.cron === '0 19 * * *') daftar = [tahunIni() + 1, tahunIni(), tahunIni() - 1]; // Harian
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
