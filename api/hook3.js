// Hook 3: รับผลสดทีละตา -> บันทึกลง Firebase (Firestore) -> ส่งต่อไปวิเคราะห์ (ไม่บังคับ)
// หน้าเว็บส่งมาที่ /api/hook3 (หรือ /hook3) ด้วย POST JSON ต้องล็อกอินสมาชิก (Authorization: Bearer <token>)
// หรือระบบภายนอกส่งด้วยโทเคนลับ (header X-Webhook-Token หรือ ?token=) เมื่อตั้ง HOOK3_TOKEN ไว้
//
// env ที่ต้องตั้งใน Vercel > Settings > Environment Variables
//   FIREBASE_SERVICE_ACCOUNT   เนื้อไฟล์ service account JSON ทั้งก้อน (หรือ base64 ของไฟล์นั้น)  <- แนะนำ
//   หรือแยกเป็น FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY
//   HOOK3_FORWARD_URL          (ไม่บังคับ) URL ปลายทางที่จะส่งข้อมูลต่อหลังบันทึกสำเร็จ
//   HOOK3_TOKEN                (ไม่บังคับ) โทเคนลับสำหรับระบบภายนอกที่ไม่ใช่สมาชิก
//
// เก็บใน Firestore 2 คอลเลกชัน
//   hands/{owner}_{game}_{shoe}_{round}   ผลทีละตา (ส่งซ้ำได้ ไม่เกิดข้อมูลซ้ำ เพราะ id คงที่)
//   shoes/{owner}_{game}_{shoe}           สรุปกระดาน: ลำดับผล สัดส่วน streak ปิงปอง (ฟังแบบเรียลไทม์ได้)
const crypto = require('crypto');
const A = require('../lib/auth');
const P = require('../lib/predict');

const GAMES = new Set(['baccarat', 'dragon_tiger']);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SEQ_RE = /^[BPT]{0,3000}$/;
const MAX_HANDS = 400;      // ต่อคำขอ
const MAX_UNDO = 50;
const T_FIREBASE = 8000, T_FORWARD = 4000;

/* ---------- Firebase ---------- */
function firebaseCred() {
  const e = process.env;
  let sa = null;
  const raw = (e.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (raw) {
    try { sa = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')); }
    catch { return { error: 'FIREBASE_SERVICE_ACCOUNT อ่านเป็น JSON ไม่ได้' }; }
  }
  const projectId = (sa && sa.project_id) || e.FIREBASE_PROJECT_ID;
  const clientEmail = (sa && sa.client_email) || e.FIREBASE_CLIENT_EMAIL;
  let privateKey = (sa && sa.private_key) || e.FIREBASE_PRIVATE_KEY || '';
  privateKey = privateKey.replace(/^"|"$/g, '').replace(/\\n/g, '\n');
  const missing = [];
  if (!projectId) missing.push('FIREBASE_PROJECT_ID');
  if (!clientEmail) missing.push('FIREBASE_CLIENT_EMAIL');
  if (!privateKey) missing.push('FIREBASE_PRIVATE_KEY');
  if (missing.length) return { error: 'ยังไม่ได้ตั้งค่า Firebase ที่เซิร์ฟเวอร์ (ขาด ' + missing.join(', ') + ' หรือ FIREBASE_SERVICE_ACCOUNT)' };
  return { projectId, clientEmail, privateKey };
}

async function fetchT(url, opts, ms) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ac.signal }); } finally { clearTimeout(t); }
}

let tokenCache = { key: '', tok: '', exp: 0 };
async function accessToken(cred) {
  const ck = cred.clientEmail + cred.projectId;
  if (tokenCache.key === ck && tokenCache.tok && tokenCache.exp > Date.now() + 60000) return tokenCache.tok;
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64u({ alg: 'RS256', typ: 'JWT' });
  const claim = b64u({ iss: cred.clientEmail, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  let sig;
  try { sig = crypto.createSign('RSA-SHA256').update(head + '.' + claim).sign(cred.privateKey, 'base64url'); }
  catch { throw new Error('private key ของ Firebase ไม่ถูกต้อง (ตรวจว่าวางครบทั้ง -----BEGIN…END----- )'); }
  const r = await fetchT('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig }).toString(),
  }, T_FIREBASE);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('ขอสิทธิ์ Firebase ไม่สำเร็จ: ' + (j.error_description || j.error || r.status));
  tokenCache = { key: ck, tok: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return tokenCache.tok;
}

const docName = (cred, path) => `projects/${cred.projectId}/databases/(default)/documents/${path}`;
const S = (v) => ({ stringValue: String(v) });
const I = (v) => ({ integerValue: String(Math.trunc(v)) });
const TS = (d) => ({ timestampValue: new Date(d).toISOString() });

async function commit(cred, writes) {
  const tok = await accessToken(cred);
  for (let i = 0; i < writes.length; i += 400) {             // จำกัดของ Firestore คือ 500 รายการต่อครั้ง
    const r = await fetchT(`https://firestore.googleapis.com/v1/projects/${cred.projectId}/databases/(default)/documents:commit`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
      body: JSON.stringify({ writes: writes.slice(i, i + 400) }),
    }, T_FIREBASE);
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error((j.error && j.error.message) || 'HTTP ' + r.status); }
  }
}

/* ---------- สถิติจากลำดับผล (คำนวณจาก seq ที่หน้าเว็บส่งมา เซิร์ฟเวอร์ไม่ต้องเก็บ state) ---------- */
function stats(seq) {
  let b = 0, p = 0, t = 0;
  for (const c of seq) { if (c === 'B') b++; else if (c === 'P') p++; else t++; }
  const nt = seq.replace(/T/g, '');
  let side = '', len = 0;
  if (nt) { side = nt[nt.length - 1]; for (let i = nt.length - 1; i >= 0 && nt[i] === side; i--) len++; }
  let max = 0, cur = 0, prev = '';
  for (const c of nt) { if (c === prev) cur++; else { cur = 1; prev = c; } if (cur > max) max = cur; }
  let alt = nt ? 1 : 0;                                         // ความยาวช่วงสลับ B/P ที่ปลายลำดับ (ปิงปอง)
  for (let i = nt.length - 1; i > 0 && nt[i] !== nt[i - 1]; i--) alt++;
  return { hands: seq.length, b, p, t, streakSide: side, streakLen: len, maxStreak: max, altRun: alt, pB: b + p ? +(b / (b + p)).toFixed(4) : null };
}

/* ---------- ตรวจสิทธิ์ ---------- */
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
async function who(req) {
  const tk = process.env.HOOK3_TOKEN;
  const given = req.headers['x-webhook-token'] || (req.query || {}).token || '';
  if (tk && given && safeEq(given, tk)) return { username: 'ext', role: 'token' };
  return await A.currentUser(req);
}

/* ---------- ตรวจข้อมูลที่ส่งมา ---------- */
function clean(b) {
  const ev = b.event;
  if (ev !== 'hands' && ev !== 'undo') return { error: 'event ต้องเป็น hands, undo หรือ test' };
  if (!GAMES.has(b.game)) return { error: 'game ต้องเป็น baccarat หรือ dragon_tiger' };
  if (!ID_RE.test(String(b.shoe || ''))) return { error: 'shoe ไม่ถูกต้อง (ใช้ a-z 0-9 _ - ไม่เกิน 64 ตัว)' };
  const seq = b.seq == null ? null : String(b.seq);
  if (seq !== null && !SEQ_RE.test(seq)) return { error: 'seq ต้องเป็นตัวอักษร B P T ไม่เกิน 3000 ตัว' };
  const table = String(b.table || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40);
  const out = { ev, game: b.game, shoe: String(b.shoe), table, seq };
  if (b.remaining !== undefined && b.remaining !== null) {       // ไพ่ที่เหลือในรอง (ไม่บังคับ) ใช้คำนวณผลคาดการณ์ตอบกลับ
    if (!P.valid(b.remaining)) return { error: 'remaining ต้องเป็นตัวเลข 10 ช่อง (แต้ม 0-9) รวมไม่เกิน 416 ใบ' };
    out.remaining = b.remaining.map(Number);
  }
  if (ev === 'hands') {
    if (!Array.isArray(b.hands) || !b.hands.length || b.hands.length > MAX_HANDS) return { error: `hands ต้องมี 1-${MAX_HANDS} รายการ` };
    out.hands = [];
    for (const h of b.hands) {
      const round = Number(h && h.round), result = h && h.result;
      if (!Number.isInteger(round) || round < 1 || round > 100000) return { error: 'round ไม่ถูกต้อง' };
      if (result !== 'B' && result !== 'P' && result !== 'T') return { error: 'result ต้องเป็น B, P หรือ T' };
      if (seq !== null && seq[round - 1] !== result) return { error: `seq ไม่ตรงกับผลตาที่ ${round}` };
      const ts = Number(h.ts);
      out.hands.push({ round, result, ts: Number.isFinite(ts) && Math.abs(ts - Date.now()) < 86400000 ? ts : null });
    }
  } else {
    if (!Array.isArray(b.rounds) || !b.rounds.length || b.rounds.length > MAX_UNDO) return { error: `rounds ต้องมี 1-${MAX_UNDO} รายการ` };
    out.rounds = b.rounds.map(Number);
    if (out.rounds.some((r) => !Number.isInteger(r) || r < 1 || r > 100000)) return { error: 'rounds ไม่ถูกต้อง' };
  }
  return { ok: out };
}

module.exports = async (req, res) => {
  A.cors(res);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Webhook-Token');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'GET') return res.status(200).json({ ok: true, message: 'Hook 3 พร้อมรับข้อมูลสด (POST JSON)' });
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'ใช้ POST เท่านั้น' });

  const me = await who(req);
  if (!me) return res.status(401).json({ ok: false, error: 'ต้องเข้าสู่ระบบสมาชิกก่อน' });

  const body = A.body(req);
  const cred = firebaseCred();

  if (body.event === 'test') {                                   // ตรวจว่าเชื่อม Firebase ได้จริง
    if (cred.error) return res.status(500).json({ ok: false, error: cred.error });
    try {
      const tok = await accessToken(cred);
      const r = await fetchT(`https://firestore.googleapis.com/v1/projects/${cred.projectId}/databases/(default)/documents/hands?pageSize=1`, { headers: { Authorization: 'Bearer ' + tok } }, T_FIREBASE);
      if (!r.ok) { const j = await r.json().catch(() => ({})); return res.status(502).json({ ok: false, error: 'Firestore ตอบกลับ: ' + ((j.error && j.error.message) || r.status) + ' (ตรวจว่าเปิดใช้ Firestore Database แล้ว)' }); }
      return res.status(200).json({ ok: true, firebase: true, project: cred.projectId, user: me.username, forward: !!process.env.HOOK3_FORWARD_URL, prediction: P.valid(body.remaining) ? P.predict(body.remaining) : null });
    } catch (e) { return res.status(502).json({ ok: false, error: e.message }); }
  }

  const c = clean(body);
  if (c.error) return res.status(400).json({ ok: false, error: c.error });
  const d = c.ok;
  if (cred.error) return res.status(500).json({ ok: false, error: cred.error });

  const owner = String(me.username).replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 40);
  const base = `${owner}_${d.game}_${d.shoe}`;
  const now = new Date().toISOString();
  const writes = [];
  if (d.ev === 'hands') {
    for (const h of d.hands) {
      const f = { owner: S(owner), game: S(d.game), shoe: S(d.shoe), round: I(h.round), result: S(h.result), receivedAt: TS(now) };
      if (d.table) f.table = S(d.table);
      if (h.ts) f.clientAt = TS(h.ts);
      writes.push({ update: { name: docName(cred, `hands/${base}_${h.round}`), fields: f } });
    }
  } else {
    for (const r of d.rounds) writes.push({ delete: docName(cred, `hands/${base}_${r}`) });
  }
  const st = d.seq !== null ? stats(d.seq) : null;
  if (st) {
    const f = { owner: S(owner), game: S(d.game), shoe: S(d.shoe), seq: S(d.seq), hands: I(st.hands), b: I(st.b), p: I(st.p), t: I(st.t),
      streakSide: S(st.streakSide), streakLen: I(st.streakLen), maxStreak: I(st.maxStreak), altRun: I(st.altRun), updatedAt: TS(now) };
    if (d.table) f.table = S(d.table);
    writes.push({ update: { name: docName(cred, `shoes/${base}`), fields: f } });
  }

  try { await commit(cred, writes); }                            // บันทึกก่อนเสมอ แล้วค่อยส่งต่อ
  catch (e) { return res.status(502).json({ ok: false, error: 'บันทึก Firebase ไม่สำเร็จ: ' + e.message }); }

  let forward = null, fwdPred = null;
  if (/^https?:\/\//i.test(process.env.HOOK3_FORWARD_URL || '')) {
    try {
      const r = await fetchT(process.env.HOOK3_FORWARD_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: d.ev, game: d.game, table: d.table, shoe: d.shoe, owner, seq: d.seq, hands: d.hands || null, rounds: d.rounds || null, remaining: d.remaining || null, stats: st, receivedAt: now }),
      }, T_FORWARD);
      forward = r.status;
      const fj = await r.json().catch(() => null);                // ถ้าปลายทางตอบ {prediction:{B,P,T}} กลับมา ใช้ค่านั้นแทน
      const fp = fj && (fj.prediction || fj.pred);
      if (fp && typeof fp === 'object' && ['B', 'P', 'T'].every((k) => Number.isFinite(Number(fp[k])))) fwdPred = { B: Number(fp.B), P: Number(fp.P), T: Number(fp.T) };
    } catch (e) { forward = 'error: ' + (e.name === 'AbortError' ? 'หมดเวลา' : e.message); } // ส่งต่อไม่ได้ก็ไม่ทำให้ข้อมูลที่บันทึกแล้วเสียหาย
  }
  const own = d.ev === 'hands' && d.remaining ? P.predict(d.remaining) : null;
  const prediction = fwdPred || own;
  return res.status(200).json({ ok: true, saved: d.ev === 'hands' ? d.hands.length : 0, deleted: d.ev === 'undo' ? d.rounds.length : 0, stats: st, forward, prediction, predictionSource: fwdPred ? 'forward' : own ? 'server' : null });
};
