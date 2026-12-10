/**
 * Cloudflare Worker — Proxy data SIRUP untuk IAIN Parepare
 * -------------------------------------------------------------------------
 * Mengambil data RUP (Penyedia & Swakelola) Kementerian Agama (K1) dari
 * sirup.inaproc.id, menyaring hanya Satker IAIN PAREPARE, lalu menyajikannya
 * sebagai JSON ber-CORS untuk landing page https://sirup.iainpare.ac.id
 *
 * Endpoint:
 *   GET /tahun                 -> daftar tahun anggaran yang punya data + jumlah paket
 *   GET /paket?tahun=2026      -> paket penyedia + swakelola tahun tsb.
 *
 * Deploy: Cloudflare Dashboard > Workers & Pages > Create Worker > tempel kode ini > Deploy.
 * (opsional) Tambah Custom Domain, mis. api-sirup.iainpare.ac.id
 */

const SIRUP = 'https://sirup.inaproc.id/sirup/datatablectr/';
const KLDI = 'K1';                 // Kementerian Agama
const SATKER = 'IAIN PAREPARE';    // filter nama satuan kerja
const TAHUN_AWAL = 2020;
const CACHE_PAKET = 3 * 3600;      // 3 jam
const CACHE_TAHUN = 12 * 3600;     // 12 jam
const CACHE_VER = 'v3';            // naikkan bila logika berubah, agar cache lama tidak dipakai

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(data, maxAge) {
  return new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${maxAge}`, ...CORS },
  });
}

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

async function sirupFetch(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (IAIN Parepare SIRUP Portal)', 'Accept': 'application/json, text/javascript, */*', 'X-Requested-With': 'XMLHttpRequest' },
    cf: { cacheTtl: 600 },
  });
  if (!r.ok) throw new Error('SIRUP HTTP ' + r.status);
  return r.json();
}

async function ambilSemua(jenis, tahun) {
  const size = 500; let start = 0, rows = [], total = Infinity;
  while (start < total && start < 5000) {
    const j = await sirupFetch(buildUrl(jenis, tahun, start, size));
    total = Number(j.iTotalDisplayRecords || 0);
    rows = rows.concat(j.aaData || []);
    start += size;
    if (!j.aaData || j.aaData.length === 0) break;
  }
  const isSatker = r => String(r[1] || '').toUpperCase().startsWith(SATKER);
  if (jenis === 'penyedia') {
    // [id, satker, nama, pagu, metode, sumberDana, kodeRup, waktuPemilihan]
    return rows.filter(isSatker).map(r => ({
      kode: String(r[6] || r[0]), nama: String(r[2] || '').trim(), pagu: Number(r[3] || 0),
      metode: String(r[4] || '-'), sumberDana: String(r[5] || '-'), waktu: String(r[7] || '-'), satker: String(r[1] || ''),
    }));
  }
  // swakelola: [id, satker, nama, pagu, sumberDana, kodeRup, waktuPelaksanaan, -]
  return rows.filter(isSatker).map(r => ({
    kode: String(r[5] || r[0]), nama: String(r[2] || '').trim(), pagu: Number(r[3] || 0),
    metode: 'Swakelola', sumberDana: String(r[4] || '-'), waktu: String(r[6] || '-'), satker: String(r[1] || ''),
  }));
}

// Hitung cepat: cukup ambil total record (iTotalDisplayRecords) tanpa data lengkap
async function hitung(jenis, tahun) {
  try {
    const j = await sirupFetch(buildUrl(jenis, tahun, 0, 1));
    return Number(j.iTotalDisplayRecords || 0);
  } catch (e) { return 0; }
}

async function withCache(request, ctx, maxAge, producer) {
  const cache = caches.default;
  const u = new URL(request.url); u.searchParams.set('_v', CACHE_VER);
  const key = new Request(u.toString(), { method: 'GET' });
  const hit = await cache.match(key);
  if (hit) return hit;
  const res = json(await producer(), maxAge);
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    try {
      if (url.pathname === '/tahun') {
        return withCache(request, ctx, CACHE_TAHUN, async () => {
          const akhir = new Date().getFullYear() + 1, years = [];
          for (let t = akhir; t >= TAHUN_AWAL; t--) years.push(t);
          // semua tahun diproses paralel agar cepat
          const hasil = await Promise.all(years.map(async t => {
            const [p, s] = await Promise.all([hitung('penyedia', t), hitung('swakelola', t)]);
            return { tahun: t, penyedia: p, swakelola: s };
          }));
          const list = hasil.filter(x => x.penyedia + x.swakelola > 0);
          return { satker: SATKER, tahun: list, diperbarui: new Date().toISOString() };
        });
      }
      if (url.pathname === '/paket') {
        const tahun = parseInt(url.searchParams.get('tahun') || new Date().getFullYear(), 10);
        if (!(tahun >= TAHUN_AWAL && tahun <= new Date().getFullYear() + 1)) return json({ error: 'tahun tidak valid' }, 60);
        return withCache(request, ctx, CACHE_PAKET, async () => {
          const [penyedia, swakelola] = await Promise.all([ambilSemua('penyedia', tahun), ambilSemua('swakelola', tahun)]);
          return { satker: SATKER, tahun, penyedia, swakelola, sumber: 'https://sirup.inaproc.id', diperbarui: new Date().toISOString() };
        });
      }
      return json({ info: 'Proxy SIRUP IAIN Parepare', endpoint: ['/tahun', '/paket?tahun=2026'] }, 3600);
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 502, headers: { 'Content-Type': 'application/json', ...CORS } });
    }
  },
};
