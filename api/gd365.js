// ตัวกลางเรียก gamedata365 ฝั่งเซิร์ฟเวอร์ (API key อยู่ใน env ไม่ออกไปถึงหน้าเว็บ)
//   env: GAMEDATA365_KEY      API key (จำเป็น) ตั้งใน Vercel > Settings > Environment Variables เท่านั้น ห้ามใส่ใน index.html
//        GAMEDATA365_URL      (ไม่บังคับ) ค่าเริ่มต้น https://api.gamedata365.com/v1/baccarat/live
//        GD365_CACHE_MS       (ไม่บังคับ) เก็บผลไว้กี่ มิลลิวินาที ค่าเริ่มต้น 3000 (กันยิงถี่เกินโควตาของ API)
// หน้าเว็บเรียก GET /api/gd365 พร้อม Authorization: Bearer <token สมาชิก> ได้ผลดิบจาก API กลับมาใน data
// ไม่รับ URL หรือ path จากไคลเอนต์ (กันถูกใช้เป็นตัวกลางยิงที่อื่น)
const A = require('../lib/auth');

const DEFAULT_URL = 'https://api.gamedata365.com/v1/baccarat/live';
let cache = { at: 0, status: 0, data: null };
let inflight = null;

async function upstream(url, key) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 6000);
  try {
    const r = await fetch(url, { headers: { 'X-API-Key': key, Accept: 'application/json' }, signal: ac.signal });
    let data = null; try { data = await r.json(); } catch { /* ไม่ใช่ JSON */ }
    return { status: r.status, data };
  } finally { clearTimeout(t); }
}

module.exports = async (req, res) => {
  A.cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'ใช้ GET เท่านั้น' });

  const me = await A.currentUser(req);
  if (!me) return res.status(401).json({ ok: false, error: 'ต้องเข้าสู่ระบบสมาชิกก่อน' });

  const key = process.env.GAMEDATA365_KEY;
  if (!key) return res.status(500).json({ ok: false, error: 'ยังไม่ได้ตั้ง GAMEDATA365_KEY ที่เซิร์ฟเวอร์' });
  const url = process.env.GAMEDATA365_URL || DEFAULT_URL;
  if (!/^https:\/\//i.test(url)) return res.status(500).json({ ok: false, error: 'GAMEDATA365_URL ต้องเป็น https' });
  const ttl = Math.max(0, Number(process.env.GD365_CACHE_MS) || 3000);

  try {
    let cached = true;
    if (!cache.data || Date.now() - cache.at > ttl) {
      cached = false;
      inflight = inflight || upstream(url, key).finally(() => { inflight = null; }); // หลายคนเรียกพร้อมกัน ยิง API ครั้งเดียว
      const u = await inflight;
      if (u.status >= 200 && u.status < 300 && u.data !== null) cache = { at: Date.now(), status: u.status, data: u.data };
      else {
        const why = u.status === 401 || u.status === 403 ? 'API key ไม่ถูกต้องหรือหมดสิทธิ์ใช้งาน' : u.status === 429 ? 'เรียกถี่เกินโควตาของ gamedata365' : 'gamedata365 ตอบ HTTP ' + u.status + (u.data === null ? ' (ไม่ใช่ JSON)' : '');
        return res.status(502).json({ ok: false, error: why, upstreamStatus: u.status });
      }
    }
    return res.status(200).json({ ok: true, cached, fetchedAt: new Date(cache.at).toISOString(), data: cache.data });
  } catch (e) {
    return res.status(502).json({ ok: false, error: e.name === 'AbortError' ? 'gamedata365 ตอบช้าเกิน 6 วินาที' : 'ติดต่อ gamedata365 ไม่ได้' }); // ไม่แนบรายละเอียดที่อาจมี key
  }
};
