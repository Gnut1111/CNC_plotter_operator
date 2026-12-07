/* Hàm dùng chung cho các script test */
"use strict";
const zlib = require("zlib");

/* ---------- Giải mã PNG tối giản (8-bit, không interlace) ---------- */
function decodePng(buf) {
  let off = 8, w = 0, h = 0, ct = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error("PNG không hỗ trợ (cần 8-bit, không interlace)");
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  if (!ch) throw new Error("PNG color type " + ct + " không hỗ trợ");
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch, px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? px[y * stride + x - ch] : 0, b = y ? px[(y - 1) * stride + x] : 0;
      const c = x >= ch && y ? px[(y - 1) * stride + x - ch] : 0;
      let v = src[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 255;
    }
  }
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const s = i * ch;
    if (ch <= 2) { rgba[i*4] = rgba[i*4+1] = rgba[i*4+2] = px[s]; rgba[i*4+3] = ch === 2 ? px[s+1] : 255; }
    else { rgba[i*4] = px[s]; rgba[i*4+1] = px[s+1]; rgba[i*4+2] = px[s+2]; rgba[i*4+3] = ch === 4 ? px[s+3] : 255; }
  }
  return { rgba, w, h };
}

/* ---------- G-code → SVG: phân tích text như máy chạy, thêm G28 cuối job ---------- */
function gcodeToSvg(text, opt, title, colorful) {
  const S = 2; // px / mm
  const W = opt.frameW * S, H = opt.frameH * S;
  const Y = (y) => (opt.frameH - y) * S;
  let x = opt.homeX, y = opt.homeY, pen = false;
  const draws = [], travels = [];
  let cur = null;
  const lines = text.split("\n").concat(["G28"]); // ESP32 tự gửi G28 sau dòng cuối
  for (const raw of lines) {
    const c = raw.replace(/;.*$/, "").trim().toUpperCase();
    if (!c) continue;
    if (c.startsWith("G28")) { if (pen && cur) draws.push(cur); pen = false; travels.push([x, y, 0, 0]); x = 0; y = 0; continue; }
    const z = c.match(/(?:^|\s)Z(-?[\d.]+)/);
    if (z) {
      const down = parseFloat(z[1]) <= 0;
      if (down && !pen) cur = [[x, y]];
      if (!down && pen && cur) { draws.push(cur); cur = null; }
      pen = down;
    }
    const mx = c.match(/(?:^|\s)X(-?[\d.]+)/), my = c.match(/(?:^|\s)Y(-?[\d.]+)/);
    if (!mx && !my) continue;
    const nx = mx ? +mx[1] : x, ny = my ? +my[1] : y;
    if (pen) cur.push([nx, ny]); else travels.push([x, y, nx, ny]);
    x = nx; y = ny;
  }
  const pts = (p) => p.map(([a, b]) => `${(a * S).toFixed(1)},${Y(b).toFixed(1)}`).join(" ");
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H + 40}" viewBox="0 0 ${W} ${H + 40}">`);
  out.push(`<rect width="100%" height="100%" fill="#fff"/>`);
  out.push(`<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="none" stroke="#999"/>`);
  out.push(`<rect x="${opt.areaX * S}" y="${Y(opt.areaY + opt.areaH)}" width="${opt.areaW * S}" height="${opt.areaH * S}" fill="none" stroke="#3b82f6" stroke-dasharray="6 4"/>`);
  for (const [a, b, c, d] of travels)
    out.push(`<line x1="${(a*S).toFixed(1)}" y1="${Y(b).toFixed(1)}" x2="${(c*S).toFixed(1)}" y2="${Y(d).toFixed(1)}" stroke="#e11d48" stroke-width="0.8" stroke-dasharray="3 3" opacity="0.7"/>`);
  draws.forEach((p, i) => {
    const col = colorful ? `hsl(${(i * 137.5) % 360} 75% 40%)` : "#1e293b";
    out.push(`<polyline points="${pts(p)}" fill="none" stroke="${col}" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/>`);
  });
  out.push(`<circle cx="${opt.homeX * S}" cy="${Y(opt.homeY)}" r="5" fill="#16a34a"/>`);
  out.push(`<text x="10" y="${H + 26}" font-family="Segoe UI, sans-serif" font-size="15" fill="#111">${title}</text>`);
  out.push(`</svg>`);
  return out.join("\n");
}

module.exports = { decodePng, gcodeToSvg };
