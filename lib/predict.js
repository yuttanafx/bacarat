// คำนวณโอกาส Banker / Player / Tie ของตาถัดไปจากจำนวนไพ่ที่เหลือในรอง (8 สำรับ)
// นับทุกลำดับการแจกที่เป็นไปได้ตามกติกาใบที่สาม ไม่ใช้การสุ่ม
// remaining = [n0..n9]  n0 = ไพ่ 10/J/Q/K (0 แต้ม, สูงสุด 128 ใบ)  n1..n9 = A..9 (สูงสุด 32 ใบต่อแต้ม)
function valid(r) {
  return Array.isArray(r) && r.length === 10 &&
    r.every((x, i) => Number.isInteger(x) && x >= 0 && x <= (i === 0 ? 128 : 32)) &&
    r.reduce((a, b) => a + b, 0) <= 416;
}

function predict(rem) {
  const c = rem.slice(), r = { B: 0, P: 0, T: 0 };
  let T = c.reduce((a, b) => a + b, 0);
  if (T < 6) return null;
  const fin = (p, pt, bt) => { if (pt > bt) r.P += p; else if (bt > pt) r.B += p; else r.T += p; };
  for (let a = 0; a < 10; a++) { if (!c[a]) continue; const pa = c[a] / T; c[a]--; T--;
  for (let b = 0; b < 10; b++) { if (!c[b]) continue; const pb = pa * c[b] / T; c[b]--; T--;
  for (let e = 0; e < 10; e++) { if (!c[e]) continue; const pe = pb * c[e] / T; c[e]--; T--;
  for (let d = 0; d < 10; d++) { if (!c[d]) continue; const p = pe * c[d] / T; c[d]--; T--;
    const pt = (a + e) % 10, bt = (b + d) % 10;                  // ลำดับแจก: P1 B1 P2 B2
    if (pt >= 8 || bt >= 8) fin(p, pt, bt);                      // ป๊อก
    else if (pt <= 5) {                                          // Player จั่วใบที่สาม
      for (let x = 0; x < 10; x++) { if (!c[x]) continue; const px = p * c[x] / T; c[x]--; T--; const p2 = (pt + x) % 10;
        const dr = bt <= 2 || (bt === 3 && x !== 8) || (bt === 4 && x >= 2 && x <= 7) || (bt === 5 && x >= 4 && x <= 7) || (bt === 6 && x >= 6 && x <= 7);
        if (dr) { for (let y = 0; y < 10; y++) { if (!c[y]) continue; fin(px * c[y] / T, p2, (bt + y) % 10); } } else fin(px, p2, bt);
        c[x]++; T++; }
    } else if (bt <= 5) { for (let y = 0; y < 10; y++) { if (!c[y]) continue; fin(p * c[y] / T, pt, (bt + y) % 10); } }
    else fin(p, pt, bt);
    c[d]++; T++; }
  c[e]++; T++; }
  c[b]++; T++; }
  c[a]++; T++; }
  const s = r.B + r.P + r.T;
  return { B: +(r.B / s).toFixed(6), P: +(r.P / s).toFixed(6), T: +(r.T / s).toFixed(6) };
}

module.exports = { valid, predict };
