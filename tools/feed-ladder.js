#!/usr/bin/env node
// Thang feed: vẽ CÙNG một hình ở nhiều mức F để chọn tốc độ vẽ cao nhất còn nét sạch.
//   node tools/feed-ladder.js [--out docs/feed-ladder.gcode] [--feeds 900,1500,1800,2400,3000]
//
// Mỗi ô 60 × 70 mm gồm:
//   - nhãn "F<feed>" (vẽ ở F900 cho mọi ô, để nhãn không làm nhiễu phép so)
//   - hình vuông 40 mm      → đoạn dài: máy đạt đủ tốc độ, lộ rung/trượt bước, góc có vuông không
//   - đường tròn Ø30, 120 cạnh (~0,8 mm/cạnh) → đoạn ngắn như G-code thật của server
//   - răng cưa 10 × 2 mm     → đổi hướng gắt
//   - 5 vạch song song cách 1 mm → nét có dính nhau không
// Cách đọc kết quả: chọn ô có F cao nhất mà tròn vẫn tròn, vuông khép kín, vạch còn tách rời.
// Ghi số đó vào machine-profile.json → drawFeedVerifiedMax, rồi nâng drawFeedDefault.
//
// G-code theo đúng dạng validateGcode của server (G21/G90/G0 Z…/…/G0 X0 Y0/M2),
// nên gửi được qua hàng đợi Pixel2Plot lẫn qua trang nhúng của esp32s3_plotter.
const fs = require("fs");
const path = require("path");
const { profile, validateGcode } = require("../server/src/machine-profile");
const { estimateGcode } = require("../server/src/firmware-model");

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
  if (a.startsWith("--")) acc.push([a.slice(2), arr[i + 1]]);
  return acc;
}, []));
const FEEDS = (args.feeds || "900,1500,1800,2400,3000").split(",").map(Number);
const OUT = path.resolve(args.out || path.join(__dirname, "..", "docs", "feed-ladder.gcode"));
const LABEL_FEED = 900;
const CELL_W = 60, CELL_H = 70, ORIGIN = { x: 10, y: 10 };
const COLS = Math.floor((profile.workArea.width - 2 * ORIGIN.x) / CELL_W);

for (const f of FEEDS) {
  if (!(f >= profile.minFeed && f <= profile.drawFeedMax)) {
    throw new Error(`F${f} ngoài dải ${profile.minFeed}–${profile.drawFeedMax} của machine-profile.json`);
  }
}

// Phông nét đơn kiểu 7 đoạn cho "F" và chữ số, ô chữ 4 × 7 mm.
const SEG = {
  a: [[0, 7], [4, 7]], b: [[4, 7], [4, 3.5]], c: [[4, 3.5], [4, 0]], d: [[0, 0], [4, 0]],
  e: [[0, 0], [0, 3.5]], f: [[0, 3.5], [0, 7]], g: [[0, 3.5], [4, 3.5]],
};
const GLYPH = {
  0: "abcdef", 1: "bc", 2: "abged", 3: "abgcd", 4: "fgbc", 5: "afgcd", 6: "afgedc", 7: "abc", 8: "abcdefg", 9: "abcdfg",
  F: "afeg",
};
function textStrokes(str, x0, y0) {
  const strokes = [];
  [...str].forEach((ch, i) => {
    for (const s of GLYPH[ch] || "") strokes.push(SEG[s].map(([x, y]) => ({ x: x0 + i * 6 + x, y: y0 + y })));
  });
  return strokes;
}

function cellStrokes(cx, cy) {
  const strokes = [];
  // Hình vuông 40 mm (khép kín)
  const sq = { x: cx + 5, y: cy + 5 };
  strokes.push([[0, 0], [40, 0], [40, 40], [0, 40], [0, 0]].map(([x, y]) => ({ x: sq.x + x, y: sq.y + y })));
  // Đường tròn Ø30 đồng tâm hình vuông, 120 cạnh
  const c = { x: sq.x + 20, y: sq.y + 20 }, r = 15, n = 120;
  strokes.push(Array.from({ length: n + 1 }, (_, i) => ({
    x: c.x + r * Math.cos((2 * Math.PI * i) / n), y: c.y + r * Math.sin((2 * Math.PI * i) / n),
  })));
  // Răng cưa 10 răng, mỗi cạnh 2 mm, ngay dưới nhãn
  strokes.push(Array.from({ length: 21 }, (_, i) => ({ x: cx + 5 + i * 2, y: cy + 50 + (i % 2) * 2 })));
  // 5 vạch dọc dài 8 mm, cách nhau 1 mm, đều đi lên (+Y)
  for (let k = 0; k < 5; k++) strokes.push([{ x: cx + 50 + k, y: cy + 5 }, { x: cx + 50 + k, y: cy + 13 }]);
  return strokes;
}

const fmt = (v) => (Math.round(v * 1000) / 1000).toString();
const lines = [
  "; Thang feed - Pixel2Plot - tools/feed-ladder.js",
  `; Muc F: ${FEEDS.join(", ")} mm/phut. Nhan ve o F${LABEL_FEED}.`,
  "G21", "G90", profile.penUp,
];
const cells = [];
FEEDS.forEach((feed, i) => {
  const cx = ORIGIN.x + (i % COLS) * CELL_W, cy = ORIGIN.y + Math.floor(i / COLS) * CELL_H;
  if (cx + CELL_W > profile.workArea.width || cy + CELL_H > profile.workArea.height) {
    throw new Error(`Không đủ chỗ cho ${FEEDS.length} ô trong vùng ${profile.workArea.width}×${profile.workArea.height}`);
  }
  const start = lines.length;
  lines.push(`; --- O ${i + 1}: F${feed} tai X${cx} Y${cy}`);
  const draw = (strokes, f) => {
    for (const s of strokes) {
      lines.push(`G0 X${fmt(s[0].x)} Y${fmt(s[0].y)}`, profile.penDown);
      for (const q of s.slice(1)) lines.push(`G1 X${fmt(q.x)} Y${fmt(q.y)} F${f}`);
      lines.push(profile.penUp);
    }
  };
  draw(textStrokes(`F${feed}`, cx + 5, cy + 57), LABEL_FEED);
  draw(cellStrokes(cx, cy), feed);
  cells.push({ feed, from: start, to: lines.length });
});
lines.push("G0 X0 Y0", "M2");
const gcode = lines.join("\n") + "\n";

const error = validateGcode(gcode, profile.workArea);
if (error) throw new Error(`File thang feed không qua validateGcode: ${error}`);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, gcode);

const total = estimateGcode(gcode);
console.log(`Đã ghi ${path.relative(process.cwd(), OUT)} — ${lines.length} dòng, ước tính ${total.minutes} phút`);
for (const c of cells) {
  const part = ["G21", "G90", profile.penUp, ...lines.slice(c.from, c.to)].join("\n");
  console.log(`  F${String(c.feed).padEnd(5)} ô vẽ ~${estimateGcode(part).seconds} s`);
}
