/* ================================================================
   PlotCore — chuyển ảnh đường nét sang G-code cho máy vẽ ESP32-S3
   ----------------------------------------------------------------
   JS thuần, không phụ thuộc DOM: chạy được trong trình duyệt
   (window.PlotCore) và trong Node (module.exports) để test.

   Pipeline:
     RGBA → xám → thu nhỏ → làm mờ → ngưỡng (Otsu/tay) → lọc đốm, lấp lỗ
       → [Đường tâm]  Zhang-Suen → dọn bậc thang → đồ thị → nối nét qua nút giao
       → [Đường viền] marching squares
     → làm mượt (px) → đổi sang mm → RDP → bỏ nét ngắn → nối đầu mút gần
     → sắp thứ tự láng giềng gần nhất → G-code → kiểm tra G-code
   ================================================================ */
(function (root) {
  "use strict";

  /* ----------------------------------------------------------------
     Hằng số lấy từ firmware — CHUẨN DUY NHẤT
     esp32s3_plotter/esp32s3_plotter.ino
     ---------------------------------------------------------------- */
  const FW = {
    stepsPerMmX: 80,      // STEPS_PER_MM_X
    stepsPerMmY: 79,      // STEPS_PER_MM_Y
    maxSpeedMmS: 80,      // MAX_SPEED_MM_S  → F tối đa 4800 mm/min
    accelMmS2: 400,       // ACCEL_MM_S2 (moveTo: accelSteps = v²/(2a)·maxSPMM)
    stepPulseUs: 10,      // STEP_PULSE_US
    dirSetupUs: 10,       // DIR_SETUP_US
    defaultFeedMmS: 25,   // DEFAULT_FEED_MM_S (G1 khi chưa có F)
    defaultRapidMmS: 50,  // DEFAULT_RAPID_MM_S (G0 khi chưa có F)
    zAngleUp: 50,         // Z_ANGLE_UP
    zAngleDown: 105,      // Z_ANGLE_DOWN
    zSlewMsPerDeg: 8,     // Z_SLEW_DELAY_MS
    zSettleMs: 120,       // Z_SETTLE_MS
    maxLineLen: 96,       // MAX_LINE_LEN (firmware cắt bỏ ký tự thừa)
    endOfJob: "G28",      // gcodeTask (ESP32) tự gửi sau khi hết file (nếu không STOP)
  };
  /** Thời gian 1 lần đổi trạng thái bút: (|DOWN−UP| − 1)·slew + settle.
      Bước servo đầu tiên chạy ngay, mỗi bước sau chờ 8 ms → 54·8 + 120 = 552 ms. */
  const PEN_MOVE_MS = (Math.abs(FW.zAngleDown - FW.zAngleUp) - 1) * FW.zSlewMsPerDeg + FW.zSettleMs;

  /* ---------------- Thông số mặc định ---------------- */
  const DEFAULTS = {
    // Xử lý ảnh
    maxProcessPx: 1000,   // cạnh dài tối đa khi xử lý
    blur: 1,              // 0 = không, 1 = 3x3, 2 = 5x5 (gần đúng)
    autoThreshold: true,  // Otsu
    threshold: 128,       // dùng khi autoThreshold = false
    invert: false,        // nét trắng trên nền đen
    minSpeckPx: 40,       // bỏ đốm mực nhỏ hơn N px² (tính ở 1000 px). Đo Anh_test: bụi scan ≤ 26, dấu/chấm chữ ≥ 71
    fillHoles: true,      // [bật/tắt] lấp lỗ trắng nhỏ trong nét
    fillHolesPx: 10,
    // Vector hóa
    mode: "centerline",   // "centerline" | "contour"
    spurPx: 0,            // cắt gai ngắn hơn N px (0 = tự động theo độ dày nét)
    smooth: true,         // [bật/tắt] làm mượt [1 2 1]/4
    smoothIter: 2,
    dotsAsCircles: true,  // [bật/tắt] chấm đặc → vòng tròn nhỏ (tắt: bỏ chấm)
    // Vùng vẽ (mm) — gốc (0,0) là vị trí logic sau G28 / G92 X0 Y0
    frameW: 350, frameH: 350,  // hành trình đo trên máy thật: jog 7 × 50 mm mỗi trục (Y còn dư ~30 mm)
    areaX: 10, areaY: 10, areaW: 330, areaH: 330,  // vùng vẽ 10..340 mm, chừa 10 mm mỗi đầu
    margin: 5,
    sizeMode: "fit",      // "fit" | "width" | "height"
    sizeMm: 200,
    cropToContent: true,  // [bật/tắt] bỏ nền trắng thừa quanh hình
    // Tối ưu
    rdpTol: 0.25,         // mm (0.15 → 0.25: mandala 2022 → 1602 dòng, 7:46 → 7:27)
    minStrokeMm: 1,       // mm
    joinTolMm: 0.5,       // mm
    optimizeOrder: true,
    // Máy
    drawFeed: 3000,       // mm/min — G1 F (modal, ghi 1 lần ở đầu file)
    travelFeed: 4800,     // mm/min — G0 F (modal riêng của G0: rapidRate)
    maxFeed: FW.maxSpeedMmS * 60,
    penTimeMs: PEN_MOVE_MS,
    lineOverheadMs: 0.1,  // trễ mỗi dòng: core 0 xếp sẵn dòng cho core 1 (không còn UART/chờ "ok") — ước lượng
    maxFileKB: 4000,      // chặn gửi nếu vượt (bộ nhớ job trong PSRAM: JOB_MAX_PSRAM = 4 MB)
    homeX: 0, homeY: 0,   // vị trí bút khi bắt đầu job & sau G28
  };

  const MAX_LINE_LEN = FW.maxLineLen;
  const PEN_UP = "G0 Z1";    // Z > 0 → Z_ANGLE_UP   (Z_MAP_MODE 0)
  const PEN_DOWN = "G1 Z0";  // Z ≤ 0 → Z_ANGLE_DOWN

  /* ================================================================
     1. TIỀN XỬ LÝ
     ================================================================ */

  /** RGBA → xám (0..255), ghép lên nền trắng theo kênh alpha. */
  function rgbaToGray(rgba, w, h) {
    const g = new Float32Array(w * h);
    for (let i = 0, p = 0; i < g.length; i++, p += 4) {
      const lum = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      const a = rgba[p + 3] / 255;
      g[i] = 255 - a * (255 - lum);
    }
    return g;
  }

  /** Thu nhỏ theo trung bình diện tích (không phóng to). */
  function resizeGray(src, sw, sh, maxDim) {
    const scale = Math.min(1, maxDim / Math.max(sw, sh));
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));
    if (dw === sw && dh === sh) return { gray: src, w: sw, h: sh };

    const tmp = new Float32Array(dw * sh);
    const fx = sw / dw;
    for (let x = 0; x < dw; x++) {
      const x0 = x * fx, x1 = x0 + fx;
      const i0 = Math.floor(x0), i1 = Math.min(sw, Math.ceil(x1));
      for (let y = 0; y < sh; y++) {
        let acc = 0;
        const row = y * sw;
        for (let i = i0; i < i1; i++) acc += src[row + i] * (Math.min(i + 1, x1) - Math.max(i, x0));
        tmp[y * dw + x] = acc / fx;
      }
    }
    const out = new Float32Array(dw * dh);
    const fy = sh / dh;
    for (let y = 0; y < dh; y++) {
      const y0 = y * fy, y1 = y0 + fy;
      const j0 = Math.floor(y0), j1 = Math.min(sh, Math.ceil(y1));
      for (let x = 0; x < dw; x++) {
        let acc = 0;
        for (let j = j0; j < j1; j++) acc += tmp[j * dw + x] * (Math.min(j + 1, y1) - Math.max(j, y0));
        out[y * dw + x] = acc / fy;
      }
    }
    return { gray: out, w: dw, h: dh };
  }

  /** Làm mờ Gauss [1 2 1]/4 tách trục, lặp `passes` lần. */
  function blurGray(src, w, h, passes) {
    let a = Float32Array.from(src);
    let b = new Float32Array(w * h);
    for (let p = 0; p < passes; p++) {
      for (let y = 0; y < h; y++) {
        const r = y * w;
        for (let x = 0; x < w; x++) {
          const l = a[r + (x > 0 ? x - 1 : x)], c = a[r + x], rr = a[r + (x < w - 1 ? x + 1 : x)];
          b[r + x] = (l + 2 * c + rr) * 0.25;
        }
      }
      for (let y = 0; y < h; y++) {
        const u = (y > 0 ? y - 1 : y) * w, c = y * w, d = (y < h - 1 ? y + 1 : y) * w;
        for (let x = 0; x < w; x++) a[c + x] = (b[u + x] + 2 * b[c + x] + b[d + x]) * 0.25;
      }
    }
    return a;
  }

  /** Ngưỡng Otsu trên histogram 256 mức. */
  function otsuThreshold(gray) {
    const hist = new Float64Array(256);
    for (let i = 0; i < gray.length; i++) hist[Math.max(0, Math.min(255, gray[i] | 0))]++;
    const total = gray.length;
    let sumAll = 0;
    for (let t = 0; t < 256; t++) sumAll += t * hist[t];
    let wB = 0, sumB = 0, best = 0, bestT = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      const wF = total - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sumAll - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; bestT = t; }
    }
    return bestT + 1; // ink = gray < T  ⇔  gray ≤ bestT
  }

  /** Gán nhãn thành phần liên thông; trả về mảng nhãn và kích thước. */
  function labelComponents(mask, w, h, value, eight) {
    const labels = new Int32Array(w * h).fill(-1);
    const sizes = [];
    const touchesBorder = [];
    const stack = new Int32Array(w * h);
    for (let s = 0; s < mask.length; s++) {
      if (mask[s] !== value || labels[s] !== -1) continue;
      const id = sizes.length;
      let sp = 0, count = 0, border = false;
      stack[sp++] = s;
      labels[s] = id;
      while (sp > 0) {
        const i = stack[--sp];
        count++;
        const x = i % w, y = (i / w) | 0;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border = true;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (!eight && dx && dy) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const j = ny * w + nx;
            if (mask[j] === value && labels[j] === -1) { labels[j] = id; stack[sp++] = j; }
          }
        }
      }
      sizes.push(count);
      touchesBorder.push(border);
    }
    return { labels, sizes, touchesBorder };
  }

  /**
   * Ảnh xám → ảnh nhị phân (1 = mực).
   * Trả về { bin, w, h, threshold, inkCount, bbox }.
   */
  function binarize(gray, w, h, opt) {
    const T = opt.autoThreshold ? otsuThreshold(gray) : opt.threshold;
    const bin = new Uint8Array(w * h);
    for (let i = 0; i < bin.length; i++) {
      const ink = opt.invert ? gray[i] >= T : gray[i] < T;
      bin[i] = ink ? 1 : 0;
    }
    // Bỏ đốm mực nhỏ
    // Ngưỡng diện tích tính ở độ phân giải chuẩn 1000 px → co giãn theo (cạnh dài/1000)²
    const areaScale = Math.pow(Math.max(w, h) / 1000, 2);
    if (opt.minSpeckPx > 0) {
      const lim = opt.minSpeckPx * areaScale;
      const { labels, sizes } = labelComponents(bin, w, h, 1, true);
      for (let i = 0; i < bin.length; i++) if (bin[i] && sizes[labels[i]] < lim) bin[i] = 0;
    }
    // Lấp lỗ trắng nhỏ nằm trong nét (giúp làm mảnh không sinh vòng lặp giả)
    if (opt.fillHoles && opt.fillHolesPx > 0) {
      const { labels, sizes, touchesBorder } = labelComponents(bin, w, h, 0, false);
      for (let i = 0; i < bin.length; i++) {
        if (!bin[i]) {
          const l = labels[i];
          if (!touchesBorder[l] && sizes[l] < opt.fillHolesPx * areaScale) bin[i] = 1;
        }
      }
    }
    let inkCount = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (bin[y * w + x]) {
          inkCount++;
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
    }
    const bbox = inkCount ? { x0, y0, x1: x1 + 1, y1: y1 + 1 } : null;
    return { bin, w, h, threshold: T, inkCount, bbox };
  }

  /** Thêm viền 1 px giá trị 0 để khỏi phải kiểm tra biên. */
  function pad1(bin, w, h) {
    const W = w + 2, H = h + 2;
    const out = new Uint8Array(W * H);
    for (let y = 0; y < h; y++) out.set(bin.subarray(y * w, y * w + w), (y + 1) * W + 1);
    return { img: out, W, H };
  }

  /* ================================================================
     2a. ĐƯỜNG TÂM — Zhang-Suen + dò đồ thị
     ================================================================ */

  /** Làm mảnh Zhang-Suen (ảnh đã có viền 0). Sửa trực tiếp `img`. */
  function zhangSuen(img, W, H) {
    let list = [];
    for (let i = 0; i < img.length; i++) if (img[i]) list.push(i);
    const del = [];
    let changed = true;
    while (changed) {
      changed = false;
      for (let step = 0; step < 2; step++) {
        del.length = 0;
        for (let k = 0; k < list.length; k++) {
          const i = list[k];
          if (!img[i]) continue;
          const p2 = img[i - W], p3 = img[i - W + 1], p4 = img[i + 1], p5 = img[i + W + 1];
          const p6 = img[i + W], p7 = img[i + W - 1], p8 = img[i - 1], p9 = img[i - W - 1];
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          const A = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) +
                    (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2);
          if (A !== 1) continue;
          if (step === 0) { if (p2 && p4 && p6) continue; if (p4 && p6 && p8) continue; }
          else            { if (p2 && p4 && p8) continue; if (p2 && p6 && p8) continue; }
          del.push(i);
        }
        if (del.length) {
          changed = true;
          for (let k = 0; k < del.length; k++) img[del[k]] = 0;
        }
      }
      if (changed) list = list.filter((i) => img[i]);
    }
  }

  /** Số liên thông Yokoi (8-liên thông). =1 ⇔ xóa điểm không đổi topo. */
  function yokoi8(img, i, W) {
    // x1=E x2=NE x3=N x4=NW x5=W x6=SW x7=S x8=SE
    const n = [img[i + 1], img[i - W + 1], img[i - W], img[i - W - 1],
               img[i - 1], img[i + W - 1], img[i + W], img[i + W + 1]];
    let s = 0;
    for (let k = 0; k < 8; k += 2) {
      const a = 1 - n[k], b = 1 - n[(k + 1) % 8], c = 1 - n[(k + 2) % 8];
      s += a - a * b * c;
    }
    return s;
  }

  /** Xóa điểm "góc bậc thang" để khung xương đúng 1 px, nét thẳng có bậc 2. */
  function removeStaircase(img, W, H) {
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        if (!img[i]) continue;
        const N = img[i - W], E = img[i + 1], S = img[i + W], Wt = img[i - 1];
        if (!((N && E) || (E && S) || (S && Wt) || (Wt && N))) continue;
        if (yokoi8(img, i, W) === 1) img[i] = 0;
      }
    }
  }

  const NB8 = (W) => [-W - 1, -W, -W + 1, -1, 1, W - 1, W, W + 1];

  /** Biến đổi khoảng cách chamfer 3-4: khoảng cách (px) từ mỗi pixel mực tới nền gần nhất. */
  function distanceTransform(img, W, H) {
    const INF = 1e9;
    const d = new Float32Array(img.length);
    for (let i = 0; i < img.length; i++) d[i] = img[i] ? INF : 0;
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      if (!d[i]) continue;
      d[i] = Math.min(d[i], d[i - 1] + 3, d[i - W] + 3, d[i - W - 1] + 4, d[i - W + 1] + 4);
    }
    for (let y = H - 2; y > 0; y--) for (let x = W - 2; x > 0; x--) {
      const i = y * W + x;
      if (!d[i]) continue;
      d[i] = Math.min(d[i], d[i + 1] + 3, d[i + W] + 3, d[i + W + 1] + 4, d[i + W - 1] + 4);
    }
    for (let i = 0; i < d.length; i++) d[i] /= 3;
    return d;
  }

  /**
   * Khung xương → đồ thị { nodes:[{x,y}], edges:[{a,b,pts:[[x,y]...]}] }.
   * Các pixel giao nhau kề nhau được gom thành một nút (trọng tâm).
   * pts chỉ gồm các pixel nằm giữa hai nút (không gồm vị trí nút).
   */
  function skeletonGraph(img, W, H, dt) {
    const nb = NB8(W);
    const deg = new Uint8Array(img.length);
    for (let i = 0; i < img.length; i++) {
      if (!img[i]) continue;
      let d = 0;
      for (const o of nb) d += img[i + o];
      deg[i] = d;
    }
    const xy = (i) => [(i % W) - 0.5, ((i / W) | 0) - 0.5]; // tâm pixel, tọa độ ảnh gốc

    // Gom nút: pixel bậc ≠ 2. Pixel giao (≥3) kề nhau gộp chung.
    const nodeOf = new Int32Array(img.length).fill(-1);
    const nodes = [];
    for (let s = 0; s < img.length; s++) {
      if (!img[s] || deg[s] === 2 || nodeOf[s] !== -1) continue;
      const id = nodes.length;
      let sx = 0, sy = 0, cnt = 0, r = 0;
      const stack = [s];
      nodeOf[s] = id;
      while (stack.length) {
        const i = stack.pop();
        const [px, py] = xy(i);
        sx += px; sy += py; cnt++;
        if (dt && dt[i] > r) r = dt[i];
        if (deg[i] < 3) continue; // điểm đầu mút không lan
        for (const o of nb) {
          const j = i + o;
          if (img[j] && deg[j] >= 3 && nodeOf[j] === -1) { nodeOf[j] = id; stack.push(j); }
        }
      }
      nodes.push({ x: sx / cnt, y: sy / cnt, r: r || 1 });
    }

    const edges = [];
    const visited = new Uint8Array(img.length);
    const directPairs = new Set();
    for (let p = 0; p < img.length; p++) {
      if (!img[p] || nodeOf[p] === -1) continue;
      const a = nodeOf[p];
      for (const o of nb) {
        const q = p + o;
        if (!img[q]) continue;
        if (nodeOf[q] === a) continue;
        if (nodeOf[q] !== -1) {
          const key = Math.min(p, q) + "_" + Math.max(p, q);
          if (!directPairs.has(key)) {
            directPairs.add(key);
            edges.push({ a, b: nodeOf[q], pts: [] });
          }
          continue;
        }
        if (visited[q]) continue;
        // Đi dọc các pixel bậc 2
        const pts = [xy(q)];
        visited[q] = 1;
        let prev = p, cur = q, end = -1;
        for (;;) {
          let next = -1;
          for (const o2 of nb) {
            const n = cur + o2;
            if (img[n] && n !== prev) {
              if (nodeOf[n] !== -1) { if (n !== p || pts.length > 1) { next = n; break; } }
              else if (!visited[n]) { next = n; }
            }
          }
          if (next === -1) break;
          if (nodeOf[next] !== -1) { end = nodeOf[next]; break; }
          visited[next] = 1;
          pts.push(xy(next));
          prev = cur; cur = next;
        }
        edges.push({ a, b: end === -1 ? a : end, pts });
      }
    }
    // Vòng kín không có nút (ví dụ chữ O)
    for (let s = 0; s < img.length; s++) {
      if (!img[s] || visited[s] || nodeOf[s] !== -1) continue;
      const id = nodes.length;
      const [sx, sy] = xy(s);
      nodes.push({ x: sx, y: sy, r: dt ? dt[s] : 1 });
      visited[s] = 1;
      const pts = [];
      let prev = s, cur = -1;
      for (const o of nb) if (img[s + o]) { cur = s + o; break; }
      while (cur !== -1 && !visited[cur]) {
        visited[cur] = 1;
        pts.push(xy(cur));
        let next = -1;
        for (const o of nb) {
          const n = cur + o;
          if (img[n] && n !== prev && !visited[n]) { next = n; break; }
        }
        prev = cur; cur = next;
      }
      edges.push({ a: id, b: id, pts });
    }
    return { nodes, edges };
  }

  function edgeLenPx(g, e) {
    let len = 0, px = g.nodes[e.a].x, py = g.nodes[e.a].y;
    for (const [x, y] of e.pts) { len += Math.hypot(x - px, y - py); px = x; py = y; }
    return len + Math.hypot(g.nodes[e.b].x - px, g.nodes[e.b].y - py);
  }

  /** Cắt gai ngắn, gộp các nút giao sát nhau (vd. chữ X thành 1 nút bậc 4). */
  function graphDegree(g) {
    const d = new Int32Array(g.nodes.length);
    for (const e of g.edges) { d[e.a]++; d[e.b]++; }
    return d;
  }

  /**
   * Tách các "chấm đặc" (đốm tròn: khung xương chỉ còn 1 điểm hoặc 1 đoạn rất ngắn
   * so với bán kính nét). Trả về [{x, y, r}] và bỏ chúng khỏi đồ thị.
   */
  function extractDots(g) {
    const d = graphDegree(g);
    const dots = [];
    g.nodes.forEach((n, i) => { if (d[i] === 0) dots.push({ x: n.x, y: n.y, r: n.r }); });
    g.edges = g.edges.filter((e) => {
      if (e.a === e.b || d[e.a] !== 1 || d[e.b] !== 1) return true;
      const A = g.nodes[e.a], B = g.nodes[e.b], r = Math.max(A.r, B.r);
      if (edgeLenPx(g, e) >= 1.5 * r + 1) return true;
      dots.push({ x: (A.x + B.x) / 2, y: (A.y + B.y) / 2, r });
      return false;
    });
    return dots;
  }

  /**
   * Cắt gai và gộp nút giao sát nhau (vd. chữ X thành 1 nút bậc 4).
   * Ngưỡng dựa trên bán kính nét CỤC BỘ tại nút (từ distance transform),
   * nên nét dày và nét mảnh trong cùng ảnh đều được xử lý đúng.
   */
  function cleanGraph(g, spurPx) {
    const spurLimit = (j) => (spurPx > 0 ? spurPx : 1.2 * g.nodes[j].r + 1.5);
    // 1) Cắt gai: cạnh nối đầu mút (bậc 1) với nút giao (bậc ≥3) mà ngắn hơn bán kính nét
    let d = graphDegree(g);
    g.edges = g.edges.filter((e) => {
      if (e.a === e.b) return true;
      if (d[e.a] === 1 && d[e.b] >= 3) return edgeLenPx(g, e) >= spurLimit(e.b);
      if (d[e.b] === 1 && d[e.a] >= 3) return edgeLenPx(g, e) >= spurLimit(e.a);
      return true;
    });
    // 2) Gộp nút giao nối nhau bằng cạnh ngắn hơn bán kính nét
    d = graphDegree(g);
    const mergeLimit = (a, b) => Math.max(2, Math.max(g.nodes[a].r, g.nodes[b].r) + 1);
    const parent = g.nodes.map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
    const merged = [];
    g.edges = g.edges.filter((e) => {
      if (e.a !== e.b && d[e.a] >= 3 && d[e.b] >= 3 && edgeLenPx(g, e) <= mergeLimit(e.a, e.b)) {
        merged.push([e.a, e.b]);
        return false;
      }
      return true;
    });
    if (merged.length) {
      for (const [a, b] of merged) { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; }
      const acc = new Map();
      g.nodes.forEach((n, i) => {
        const root = find(i);
        const s = acc.get(root) || { x: 0, y: 0, c: 0, r: 0 };
        s.x += n.x; s.y += n.y; s.c++; s.r = Math.max(s.r, n.r);
        acc.set(root, s);
      });
      for (const [root, s] of acc) g.nodes[root] = { x: s.x / s.c, y: s.y / s.c, r: s.r };
      for (const e of g.edges) { e.a = find(e.a); e.b = find(e.b); }
    }
    // Vòng tự thân rất ngắn quanh nút giao (do gộp nút hoặc pixel "u lồi") → bỏ.
    // Vòng kín thật (chữ O) dài hơn nhiều nên được giữ.
    g.edges = g.edges.filter((e) => !(e.a === e.b && edgeLenPx(g, e) < 2 * mergeLimit(e.a, e.a) + 2));
    return g;
  }

  /** Chấm đặc → vòng tròn nhỏ (polyline kín) theo bán kính thật của chấm. */
  function dotToCircle(dot) {
    const r = Math.max(0.5, dot.r - 0.5);
    const n = Math.max(8, Math.ceil((2 * Math.PI * r) / 1.5));
    const pts = [];
    for (let k = 0; k <= n; k++) {
      const a = (k % n) / n * 2 * Math.PI;
      pts.push([dot.x + r * Math.cos(a), dot.y + r * Math.sin(a)]);
    }
    return pts;
  }

  /** Dãy điểm của cạnh e đi từ đầu `side` (0 = từ a, 1 = từ b), gồm cả vị trí nút. */
  function orientedEdge(g, e, side) {
    const A = g.nodes[e.a], B = g.nodes[e.b];
    const seq = [[A.x, A.y], ...e.pts, [B.x, B.y]];
    return side === 0 ? seq : seq.reverse();
  }

  /**
   * Ghép cạnh thành nét: tại mỗi nút, ghép cặp các đầu cạnh sao cho đi
   * thẳng nhất (góc gần 180°). Nút bậc chẵn → không phải nhấc bút tại đó;
   * nút bậc lẻ để lại đúng 1 đầu cạnh. Số nét ≈ (số nút bậc lẻ)/2.
   */
  function graphToStrokes(g, lookPx) {
    const ends = g.nodes.map(() => []);
    g.edges.forEach((e, ei) => { ends[e.a].push([ei, 0]); ends[e.b].push([ei, 1]); });
    const partner = new Map(); // "ei:side" → [ej, side]
    const key = (ei, s) => ei * 2 + s;

    ends.forEach((list, ni) => {
      if (list.length < 2) return;
      const node = g.nodes[ni];
      const dirs = list.map(([ei, s]) => {
        const seq = orientedEdge(g, g.edges[ei], s);
        // điểm cách nút khoảng lookPx dọc theo cạnh
        let acc = 0, k = 1;
        for (; k < seq.length - 1; k++) {
          acc += Math.hypot(seq[k][0] - seq[k - 1][0], seq[k][1] - seq[k - 1][1]);
          if (acc >= Math.max(lookPx, 2 * (node.r || 0) + 2)) break;
        }
        const dx = seq[k][0] - node.x, dy = seq[k][1] - node.y;
        const L = Math.hypot(dx, dy) || 1;
        return [dx / L, dy / L];
      });
      const pairs = [];
      for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++)
          pairs.push([dirs[i][0] * dirs[j][0] + dirs[i][1] * dirs[j][1], i, j]);
      pairs.sort((p, q) => p[0] - q[0]); // dot càng âm càng thẳng
      const used = new Uint8Array(list.length);
      for (const [, i, j] of pairs) {
        if (used[i] || used[j]) continue;
        used[i] = used[j] = 1;
        const [ei, si] = list[i], [ej, sj] = list[j];
        partner.set(key(ei, si), [ej, sj]);
        partner.set(key(ej, sj), [ei, si]);
      }
    });

    const usedEdge = new Uint8Array(g.edges.length);
    const strokes = [];
    const walk = (e0, s0) => {
      const pts = [];
      let e = e0, s = s0;
      for (;;) {
        usedEdge[e] = 1;
        const seq = orientedEdge(g, g.edges[e], s);
        for (let k = pts.length ? 1 : 0; k < seq.length; k++) pts.push(seq[k]);
        const p = partner.get(key(e, 1 - s));
        if (!p || usedEdge[p[0]]) break;
        e = p[0]; s = p[1];
      }
      return pts;
    };
    // Bắt đầu từ các đầu cạnh không được ghép (đầu mút, nút bậc lẻ)
    g.edges.forEach((e, ei) => {
      for (const s of [0, 1]) {
        if (!usedEdge[ei] && !partner.has(key(ei, s))) strokes.push(walk(ei, s));
      }
    });
    // Phần còn lại là các vòng kín
    g.edges.forEach((e, ei) => { if (!usedEdge[ei]) strokes.push(walk(ei, 0)); });
    return strokes.filter((s) => s.length >= 2);
  }

  function centerlineStrokes(binRes, opt) {
    const { img, W, H } = pad1(binRes.bin, binRes.w, binRes.h);
    const dt = distanceTransform(img, W, H);
    zhangSuen(img, W, H);
    removeStaircase(img, W, H);
    let skelCount = 0;
    for (let i = 0; i < img.length; i++) skelCount += img[i];
    const strokeW = skelCount ? binRes.inkCount / skelCount : 1; // độ dày nét trung bình (để báo cáo)
    const g = skeletonGraph(img, W, H, dt);
    const dots = extractDots(g);
    cleanGraph(g, opt.spurPx);
    const strokes = graphToStrokes(g, Math.max(3, 2 * strokeW));
    if (opt.dotsAsCircles) for (const dot of dots) strokes.push(dotToCircle(dot));
    return { strokes, skeleton: img, skelW: W, skelH: H, strokeWidthPx: strokeW,
             dots: opt.dotsAsCircles ? dots.length : 0, dotsDropped: opt.dotsAsCircles ? 0 : dots.length,
             graphNodes: g.nodes.length, graphEdges: g.edges.length };
  }

  /* ================================================================
     2b. ĐƯỜNG VIỀN — marching squares trên ảnh nhị phân
     ================================================================ */
  function contourStrokes(binRes) {
    const { img, W, H } = pad1(binRes.bin, binRes.w, binRes.h);
    // id cạnh: ngang (x,y)-(x+1,y) = 2*(y*W+x); dọc (x,y)-(x,y+1) = 2*(y*W+x)+1
    const hE = (x, y) => 2 * (y * W + x);
    const vE = (x, y) => 2 * (y * W + x) + 1;
    const link = new Map();
    const add = (a, b) => {
      (link.get(a) || link.set(a, []).get(a)).push(b);
      (link.get(b) || link.set(b, []).get(b)).push(a);
    };
    for (let y = 0; y < H - 1; y++) {
      for (let x = 0; x < W - 1; x++) {
        const tl = img[y * W + x], tr = img[y * W + x + 1];
        const br = img[(y + 1) * W + x + 1], bl = img[(y + 1) * W + x];
        const c = tl * 8 + tr * 4 + br * 2 + bl;
        if (c === 0 || c === 15) continue;
        const T = hE(x, y), B = hE(x, y + 1), L = vE(x, y), R = vE(x + 1, y);
        switch (c) {
          case 1: case 14: add(L, B); break;
          case 2: case 13: add(B, R); break;
          case 3: case 12: add(L, R); break;
          case 4: case 11: add(T, R); break;
          case 6: case 9: add(T, B); break;
          case 7: case 8: add(T, L); break;
          case 5: add(T, L); add(B, R); break;   // mực chéo nối liền (8-liên thông)
          case 10: add(T, R); add(L, B); break;
        }
      }
    }
    const pt = (id) => {
      const cell = id >> 1, x = cell % W, y = (cell / W) | 0;
      return (id & 1) ? [x - 0.5, y + 0.5 - 0.5] : [x + 0.5 - 0.5, y - 0.5];
    };
    const seen = new Set();
    const strokes = [];
    for (const start of link.keys()) {
      if (seen.has(start)) continue;
      const loop = [];
      let prev = -1, cur = start;
      while (cur !== undefined && !seen.has(cur)) {
        seen.add(cur);
        loop.push(pt(cur));
        const nbs = link.get(cur);
        const next = nbs[0] !== prev ? nbs[0] : nbs[1];
        prev = cur; cur = next;
      }
      if (loop.length >= 3) { loop.push(loop[0].slice()); strokes.push(loop); }
    }
    return { strokes };
  }

  /* ================================================================
     3. HÌNH HỌC NÉT
     ================================================================ */
  const isClosed = (s, eps = 1e-6) =>
    s.length > 2 && Math.abs(s[0][0] - s[s.length - 1][0]) < eps && Math.abs(s[0][1] - s[s.length - 1][1]) < eps;

  function polyLength(s) {
    let L = 0;
    for (let i = 1; i < s.length; i++) L += Math.hypot(s[i][0] - s[i - 1][0], s[i][1] - s[i - 1][1]);
    return L;
  }

  /** Làm mượt [1 2 1]/4, giữ nguyên 2 đầu mút của nét hở. */
  function smoothStroke(s, iter) {
    if (iter <= 0 || s.length < 3) return s;
    const closed = isClosed(s);
    let pts = closed ? s.slice(0, -1) : s.slice();
    const n = pts.length;
    for (let it = 0; it < iter; it++) {
      const out = new Array(n);
      for (let i = 0; i < n; i++) {
        if (!closed && (i === 0 || i === n - 1)) { out[i] = pts[i]; continue; }
        const a = pts[(i - 1 + n) % n], b = pts[i], c = pts[(i + 1) % n];
        out[i] = [(a[0] + 2 * b[0] + c[0]) / 4, (a[1] + 2 * b[1] + c[1]) / 4];
      }
      pts = out;
    }
    if (closed) pts.push(pts[0].slice());
    return pts;
  }

  /** Ramer-Douglas-Peucker (không đệ quy). */
  function rdp(pts, tol) {
    const n = pts.length;
    if (n < 3 || tol <= 0) return pts.slice();
    const keep = new Uint8Array(n);
    keep[0] = keep[n - 1] = 1;
    const stack = [[0, n - 1]];
    while (stack.length) {
      const [i0, i1] = stack.pop();
      const [ax, ay] = pts[i0], [bx, by] = pts[i1];
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      let maxD = -1, idx = -1;
      for (let i = i0 + 1; i < i1; i++) {
        const [px, py] = pts[i];
        let d;
        if (L2 === 0) d = Math.hypot(px - ax, py - ay);
        else {
          const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2));
          d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
        }
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (maxD > tol) { keep[idx] = 1; stack.push([i0, idx], [idx, i1]); }
    }
    const out = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i]);
    return out;
  }

  /**
   * Nối các nét có đầu mút cách nhau < tol (ghép cặp tham lam theo khoảng cách,
   * cho phép đảo chiều). Hai đầu của cùng một nét gần nhau → khép kín nét.
   */
  function joinStrokes(strokes, tol) {
    if (tol <= 0 || strokes.length === 0) return strokes;
    const n = strokes.length;
    const endPt = (k) => { const s = strokes[k >> 1]; return (k & 1) ? s[s.length - 1] : s[0]; };
    const closed = strokes.map((s) => isClosed(s));
    // Lưới không gian để tìm cặp đầu mút gần
    const cell = tol;
    const grid = new Map();
    for (let k = 0; k < 2 * n; k++) {
      if (closed[k >> 1]) continue;
      const [x, y] = endPt(k);
      const gk = Math.floor(x / cell) + "," + Math.floor(y / cell);
      (grid.get(gk) || grid.set(gk, []).get(gk)).push(k);
    }
    const cand = [];
    for (let k = 0; k < 2 * n; k++) {
      if (closed[k >> 1]) continue;
      const [x, y] = endPt(k);
      const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
      for (let gx = cx - 1; gx <= cx + 1; gx++) {
        for (let gy = cy - 1; gy <= cy + 1; gy++) {
          const list = grid.get(gx + "," + gy);
          if (!list) continue;
          for (const m of list) {
            if (m <= k) continue;
            if ((m >> 1) === (k >> 1) && strokes[k >> 1].length < 3) continue;
            const [mx, my] = endPt(m);
            const d = Math.hypot(mx - x, my - y);
            if (d < tol) cand.push([d, k, m]);
          }
        }
      }
    }
    if (!cand.length) return strokes;
    cand.sort((a, b) => a[0] - b[0]);
    const link = new Int32Array(2 * n).fill(-1);
    for (const [, k, m] of cand) {
      if (link[k] !== -1 || link[m] !== -1) continue;
      link[k] = m; link[m] = k;
    }
    const used = new Uint8Array(n);
    const out = [];
    const walk = (startEnd) => {
      const pts = [];
      let k = startEnd;
      for (;;) {
        const si = k >> 1;
        used[si] = 1;
        const s = strokes[si];
        const seq = (k & 1) ? s.slice().reverse() : s; // vào từ đầu k
        for (let i = 0; i < seq.length; i++) {
          if (i === 0 && pts.length) {
            const last = pts[pts.length - 1];
            if (Math.hypot(last[0] - seq[0][0], last[1] - seq[0][1]) < 1e-9) continue;
          }
          pts.push(seq[i]);
        }
        const exitEnd = k ^ 1;
        const nk = link[exitEnd];
        if (nk === -1) break;
        if (used[nk >> 1]) { // quay về nét đầu → khép vòng
          pts.push(pts[0].slice());
          break;
        }
        k = nk;
      }
      return pts;
    };
    for (let k = 0; k < 2 * n; k++) if (!used[k >> 1] && link[k] === -1) out.push(walk(k));
    for (let si = 0; si < n; si++) if (!used[si]) out.push(walk(2 * si));
    return out;
  }

  /** Sắp thứ tự nét: láng giềng gần nhất, cho phép đảo chiều nét hở và xoay điểm bắt đầu nét kín. */
  function orderStrokes(strokes, start) {
    const n = strokes.length;
    const rem = strokes.map((s, i) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of s) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      return { s, i, closed: isClosed(s), box: [x0, y0, x1, y1] };
    });
    const out = [];
    let cx = start[0], cy = start[1];
    while (rem.length) {
      let best = Infinity, bi = -1, mode = 0, vi = 0;
      for (let r = 0; r < rem.length; r++) {
        const it = rem[r], s = it.s;
        if (!it.closed) {
          const d0 = Math.hypot(s[0][0] - cx, s[0][1] - cy);
          if (d0 < best) { best = d0; bi = r; mode = 0; }
          const e = s[s.length - 1];
          const d1 = Math.hypot(e[0] - cx, e[1] - cy);
          if (d1 < best) { best = d1; bi = r; mode = 1; }
        } else {
          const [x0, y0, x1, y1] = it.box;
          const bx = Math.max(x0 - cx, 0, cx - x1), by = Math.max(y0 - cy, 0, cy - y1);
          if (Math.hypot(bx, by) >= best) continue;
          for (let k = 0; k < s.length - 1; k++) {
            const d = Math.hypot(s[k][0] - cx, s[k][1] - cy);
            if (d < best) { best = d; bi = r; mode = 2; vi = k; }
          }
        }
      }
      const it = rem[bi];
      rem[bi] = rem[rem.length - 1];
      rem.pop();
      let s = it.s;
      if (mode === 1) s = s.slice().reverse();
      else if (mode === 2 && vi > 0) { const body = s.slice(0, -1); s = body.slice(vi).concat(body.slice(0, vi)); s.push(s[0].slice()); }
      out.push(s);
      const e = s[s.length - 1];
      cx = e[0]; cy = e[1];
    }
    return out;
  }

  function travelLength(strokes, start, end) {
    let L = 0, cx = start[0], cy = start[1];
    for (const s of strokes) {
      L += Math.hypot(s[0][0] - cx, s[0][1] - cy);
      const e = s[s.length - 1];
      cx = e[0]; cy = e[1];
    }
    if (end) L += Math.hypot(end[0] - cx, end[1] - cy);
    return L;
  }

  /* ================================================================
     4. ĐỔI SANG MM
     ================================================================ */
  /** Khung bao (px) của các nét vector. */
  function strokesBox(strokes) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of strokes) for (const [x, y] of s) {
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    return x1 >= x0 ? { x0, y0, x1, y1 } : null;
  }

  /**
   * contentBox: khung bao của các nét SẼ VẼ (px). Khi "bỏ nền trắng thừa" bật, khung này
   * quyết định tỉ lệ — rác bị lọc ở bước sau không làm co bản vẽ.
   */
  function computePlacement(binRes, opt, contentBox) {
    const box = opt.cropToContent && contentBox
      ? contentBox
      : { x0: 0, y0: 0, x1: binRes.w, y1: binRes.h };
    const cw = Math.max(1, box.x1 - box.x0), ch = Math.max(1, box.y1 - box.y0);
    const availW = Math.max(1, opt.areaW - 2 * opt.margin);
    const availH = Math.max(1, opt.areaH - 2 * opt.margin);
    let scale;
    if (opt.sizeMode === "width") scale = opt.sizeMm / cw;
    else if (opt.sizeMode === "height") scale = opt.sizeMm / ch;
    else scale = Math.min(availW / cw, availH / ch);
    const drawW = cw * scale, drawH = ch * scale;
    const ox = opt.areaX + (opt.areaW - drawW) / 2;
    const oy = opt.areaY + (opt.areaH - drawH) / 2;
    return {
      scale, drawW, drawH, ox, oy, box,
      // ảnh: gốc trên-trái, Y xuống  →  máy: gốc dưới-trái, Y lên
      map: ([x, y]) => [ox + (x - box.x0) * scale, oy + (box.y1 - y) * scale],
    };
  }

  /* ================================================================
     5. SINH G-CODE
     ================================================================ */
  function fmt(v) {
    const r = Math.round(v * 100) / 100;
    return (Object.is(r, -0) ? 0 : r).toString();
  }

  /* ---------------- Mô phỏng firmware để ước lượng thời gian ---------------- */
  const arduinoConstrain = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  /** Arduino String.toFloat(): đọc số ở đầu chuỗi, không có số → 0. */
  function toFloatArduino(s) {
    const m = /^\s*[-+]?(\d+\.?\d*|\.\d+)/.exec(s);
    return m ? parseFloat(m[0]) : 0;
  }
  /** hasParm/parseParm của firmware: khóa ở đầu dòng hoặc ngay sau dấu cách/tab. */
  function fwParm(line, key) {
    for (let i = 0; i < line.length; i++) {
      if (line[i] === key && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t"))
        return toFloatArduino(line.substring(i + 1));
    }
    return NaN;
  }

  /**
   * Thời gian (µs) của moveTo() trong esp32s3_plotter.ino cho N bước trục chính:
   *   dMin = 1e6/(v·maxSPMM), dMax = 4·dMin
   *   accelSteps = constrain(v²/(2a)·maxSPMM, 1, N/2)
   *   ratio tuyến tính theo số bước, kẹp ≥ 0.15; mỗi bước = STEP_PULSE_US + d
   * Mỗi dòng G-code là 1 lần moveTo → máy dừng hẳn ở cuối mỗi dòng.
   */
  const _rampCache = new Map();
  function fwMoveTimeUs(N, spdMmS) {
    if (N <= 0) return 0;
    const spd = arduinoConstrain(spdMmS, 1, FW.maxSpeedMmS);
    const spmm = Math.max(FW.stepsPerMmX, FW.stepsPerMmY);
    const dMin = 1e6 / (spd * spmm), dMax = dMin * 4;
    const A = arduinoConstrain(Math.trunc((spd * spd) / (2 * FW.accelMmS2) * spmm), 1, Math.trunc(N / 2));
    const key = spd + "|" + A;
    let ramp = _rampCache.get(key);
    if (ramp === undefined) {
      ramp = 0;
      for (let k = 1; k <= A; k++) ramp += Math.trunc(dMax - (dMax - dMin) * Math.max(0.15, k / A));
      _rampCache.set(key, ramp);
    }
    return FW.dirSetupUs + N * FW.stepPulseUs + 2 * ramp + (N - 2 * A) * Math.trunc(dMin);
  }

  /**
   * Chạy "khô" G-code theo đúng cách firmware ESP32-S3 xử lý:
   *  - ESP32 bỏ dòng trống/";"/"(", cắt comment ";", gửi từng dòng, chờ "ok"
   *  - firmware: G90/G91/G20/G21/G94 modal; F của G0 → rapidRate, F khác → feedRate
   *  - Tọa độ → bước bằng (long)(mm·steps/mm) (cắt phần lẻ)
   *  - Z>0 → góc UP, Z≤0 → DOWN; chỉ tốn thời gian khi góc thực sự đổi
   *  - Hết file (không STOP): ESP32 gửi thêm G28 → nhấc bút, về (0,0) bằng rapidRate
   */
  function estimateJob(text, opt) {
    const st = {
      linesSent: 0, moveUs: 0, penMs: 0, commMs: 0, penChanges: 0, penDowns: 0,
      drawLen: 0, travelLen: 0, homeReturnLen: 0, segments: 0,
    };
    let abs = true, mm = true;
    let feed = FW.defaultFeedMmS, rapid = FW.defaultRapidMmS;
    let sx = 0, sy = 0; // vị trí theo bước (firmware khởi động ở 0,0)
    let angle = FW.zAngleUp;
    const run = (raw, isHomeReturn) => {
      let line = raw.trim();
      const sc = line.indexOf(";");
      if (sc >= 0) line = line.substring(0, sc).trim();
      if (!line || line[0] === "(") return;
      st.linesSent++;
      st.commMs += opt.lineOverheadMs;
      line = line.toUpperCase();
      line = line.split(/[ \t]+/).filter((w) => {
        if (w === "G90") { abs = true; return false; }
        if (w === "G91") { abs = false; return false; }
        if (w === "G21") { mm = true; return false; }
        if (w === "G20") { mm = false; return false; }
        return w !== "G94" && w !== "";
      }).join(" ");
      if (!line) return;
      const isRapid = line.startsWith("G00") || line.startsWith("G0 ") || line === "G0";
      const px = fwParm(line, "X"), py = fwParm(line, "Y"), pz = fwParm(line, "Z"), pf = fwParm(line, "F");
      const uf = mm ? 1 : 25.4;
      if (!isNaN(pf)) {
        const v = arduinoConstrain(pf / 60 * uf, 0.1, FW.maxSpeedMmS);
        if (isRapid) rapid = v; else feed = v;
      }
      const curX = sx / FW.stepsPerMmX, curY = sy / FW.stepsPerMmY;
      const tx = isNaN(px) ? curX : abs ? px * uf : curX + px * uf;
      const ty = isNaN(py) ? curY : abs ? py * uf : curY + py * uf;
      const setAngle = (a) => {
        if (a === angle) return;
        st.penMs += opt.penTimeMs; st.penChanges++;
        if (a === FW.zAngleDown) st.penDowns++;
        angle = a;
      };
      if (!isNaN(pz)) setAngle(pz > 0 ? FW.zAngleUp : FW.zAngleDown);
      const move = (x, y, spd) => {
        const nx = Math.trunc(x * FW.stepsPerMmX), ny = Math.trunc(y * FW.stepsPerMmY);
        const dx = nx - sx, dy = ny - sy;
        if (!dx && !dy) return;
        st.moveUs += fwMoveTimeUs(Math.max(Math.abs(dx), Math.abs(dy)), spd);
        st.segments++;
        const len = Math.hypot(dx / FW.stepsPerMmX, dy / FW.stepsPerMmY);
        if (isHomeReturn) st.homeReturnLen += len;
        if (angle === FW.zAngleDown) st.drawLen += len; else st.travelLen += len;
        sx = nx; sy = ny;
      };
      if (line.startsWith("G01") || line.startsWith("G1 ") || line === "G1") move(tx, ty, feed);
      else if (isRapid) move(tx, ty, rapid);
      else if (line.startsWith("G28")) { setAngle(FW.zAngleUp); move(0, 0, rapid); }
      else if (line.startsWith("G92")) {
        if (!isNaN(px)) sx = Math.trunc(px * uf * FW.stepsPerMmX);
        if (!isNaN(py)) sy = Math.trunc(py * uf * FW.stepsPerMmY);
      }
    };
    for (const raw of text.split("\n")) run(raw, false);
    run(FW.endOfJob, true); // ESP32 tự gửi khi hết file
    st.timeSec = st.moveUs / 1e6 + st.penMs / 1000 + st.commMs / 1000;
    return st;
  }

  /**
   * Phân tích file G-code BẤT KỲ (file có sẵn, không do web sinh) theo đúng cách
   * firmware ESP32-S3 xử lý từng dòng. Trả về lỗi/cảnh báo có số dòng, nét để xem trước
   * và thống kê thời gian (cùng mô hình với estimateJob, có thêm cung G2/G3, G4).
   *
   * Lỗi (chặn gửi): dòng > 96 ký tự, dòng Z đứng một mình, M3/M5, STOP trong file,
   *   thiếu dấu cách (G1X10 — firmware không đọc được tham số), dòng tọa độ không có G
   *   (firmware không có G1 modal → bỏ qua dòng), nhiều lệnh/dòng, G2/G3 dạng R,
   *   điểm (cả G0 và điểm trên cung) ngoài vùng vẽ, file vượt ngưỡng bộ nhớ job.
   * Cảnh báo: lệnh firmware bỏ qua, F > 4800 (bị kẹp), G0 khi bút hạ, G92/M18/RELEASE trong file.
   */
  function analyzeGcode(text, userOpt) {
    const opt = Object.assign({}, DEFAULTS, userOpt);
    const errors = [], warnings = [];
    let outside = 0;
    const MAXMSG = 200;
    const err = (ln, msg) => { if (errors.length < MAXMSG) errors.push(`Dòng ${ln}: ${msg}`); };
    const warn = (ln, msg) => { if (warnings.length < MAXMSG) warnings.push(`Dòng ${ln}: ${msg}`); };
    const st = {
      linesSent: 0, moveUs: 0, penMs: 0, commMs: 0, dwellMs: 0, penChanges: 0, penDowns: 0,
      drawLen: 0, travelLen: 0, homeReturnLen: 0, segments: 0,
    };
    const ax0 = opt.areaX - 1e-6, ax1 = opt.areaX + opt.areaW + 1e-6;
    const ay0 = opt.areaY - 1e-6, ay1 = opt.areaY + opt.areaH + 1e-6;
    let abs = true, mm = true, feed = FW.defaultFeedMmS, rapid = FW.defaultRapidMmS;
    let sx = 0, sy = 0, angle = FW.zAngleUp;
    const strokes = [];
    let cur = null;
    let fWarned = false;
    const posMm = () => [sx / FW.stepsPerMmX, sy / FW.stepsPerMmY];

    const setAngle = (a) => {
      if (a === angle) return;
      st.penMs += opt.penTimeMs; st.penChanges++;
      if (a === FW.zAngleDown) { st.penDowns++; cur = [posMm()]; }
      else { if (cur && cur.length > 1) strokes.push(cur); cur = null; }
      angle = a;
    };
    const inArea = (x, y) => x >= ax0 && x <= ax1 && y >= ay0 && y <= ay1;
    const checkPt = (ln, x, y, what) => {
      if (inArea(x, y)) return true;
      outside++;
      err(ln, `${what} X${+x.toFixed(2)} Y${+y.toFixed(2)} nằm ngoài vùng vẽ`);
      return false;
    };
    const stepTo = (x, y) => {
      const nx = Math.trunc(x * FW.stepsPerMmX), ny = Math.trunc(y * FW.stepsPerMmY);
      const dx = nx - sx, dy = ny - sy;
      sx = nx; sy = ny;
      return [dx, dy];
    };
    const addLen = (len, isHome) => {
      if (isHome) st.homeReturnLen += len;
      if (angle === FW.zAngleDown) st.drawLen += len; else st.travelLen += len;
    };
    const move = (x, y, spd, isHome) => {
      const [dx, dy] = stepTo(x, y);
      if (!dx && !dy) return;
      st.moveUs += fwMoveTimeUs(Math.max(Math.abs(dx), Math.abs(dy)), spd);
      st.segments++;
      addLen(Math.hypot(dx / FW.stepsPerMmX, dy / FW.stepsPerMmY), isHome);
      if (cur) cur.push(posMm());
    };
    /** arcInterpolate() của firmware: tâm = vị trí + (I,J), chia đoạn theo ARC_TOLERANCE 0.05 mm. */
    const arc = (ln, I, J, tx, ty, cw, reqSpd, check) => {
      const [curX, curY] = posMm();
      const cx = curX + I, cy = curY + J, r = Math.hypot(I, J);
      if (r <= 0) return;
      const vArc = arduinoConstrain(Math.min(reqSpd, Math.sqrt(FW.accelMmS2 * r) * 0.75), 1, FW.maxSpeedMmS);
      const a0 = Math.atan2(curY - cy, curX - cx), a1 = Math.atan2(ty - cy, tx - cx);
      let delta = a1 - a0;
      if (Math.abs(delta) < 0.0001) delta = cw ? -2 * Math.PI : 2 * Math.PI;
      else { if (cw && delta > 0) delta -= 2 * Math.PI; if (!cw && delta < 0) delta += 2 * Math.PI; }
      const tol = Math.min(0.05, r * 0.5);
      const dAng = 2 * Math.acos(1 - tol / r);
      const nSeg = arduinoConstrain(Math.ceil(Math.abs(delta) / dAng), 4, 512);
      const totalEst = Math.max(Math.trunc(r * Math.abs(delta) * Math.max(FW.stepsPerMmX, FW.stepsPerMmY)), 1);
      st.moveUs += fwMoveTimeUs(totalEst, vArc);
      st.segments++;
      let reported = false;
      for (let k = 1; k <= nSeg; k++) {
        const a = a0 + delta * (k / nSeg);
        const px = cx + r * Math.cos(a), py = cy + r * Math.sin(a);
        if (check && !reported && !inArea(px, py)) { reported = !checkPt(ln, px, py, "điểm trên cung"); }
        const [dx, dy] = stepTo(px, py);
        addLen(Math.hypot(dx / FW.stepsPerMmX, dy / FW.stepsPerMmY), false);
        if (cur) cur.push(posMm());
      }
    };

    const lines = text.split("\n");
    const runLine = (raw, ln, isEnd) => {
      // ---- core 0 (gcodeTask + queueLine)
      let line = raw.trim();
      if (!line || line[0] === ";" || line[0] === "(") return;
      const sc = line.indexOf(";");
      if (sc >= 0) line = line.substring(0, sc).trim();
      if (!line) return;
      st.linesSent++;
      st.commMs += opt.lineOverheadMs;
      const check = !isEnd;
      if (check && line.length > FW.maxLineLen) err(ln, `dài ${line.length} ký tự — firmware chỉ giữ ${FW.maxLineLen} ký tự đầu`);
      // ---- executeLine(): lệnh đặc biệt so khớp nguyên dòng
      const U = line.toUpperCase();
      if (U === "STOP") { err(ln, "STOP nằm trong file — firmware sẽ dừng và xóa bộ đệm"); return; }
      if (U === "PENUP") { setAngle(FW.zAngleUp); return; }
      if (U === "PENDOWN") { setAngle(FW.zAngleDown); return; }
      if (U === "STATUS") return;
      if (U === "HOLD") return;
      if (U === "RELEASE") { warn(ln, "RELEASE tắt motor giữa job — mất vị trí"); return; }
      // ---- processGCode()
      let L = U;
      const p1 = L.indexOf("("), p2 = L.indexOf(")");
      if (p1 >= 0 && p2 > p1) L = (L.substring(0, p1) + L.substring(p2 + 1));
      L = L.trim();
      L = L.split(/[ \t]+/).filter((w) => {
        if (w === "G90") { abs = true; return false; }
        if (w === "G91") { abs = false; return false; }
        if (w === "G21") { mm = true; return false; }
        if (w === "G20") { mm = false; return false; }
        return w !== "G94" && w !== "";
      }).join(" ");
      if (!L) return;
      if (check) {
        if (/^Z/.test(L)) { err(ln, `"${raw.trim()}" — dòng Z đứng một mình, firmware hiểu là GÓC SERVO`); return; }
        if (/^M0*[35](\s|$)/.test(L)) { err(ln, `"${raw.trim()}" — M3/M5 bật/tắt chân spindle, không dùng cho bút`); return; }
        if (/[0-9.][A-Z]/.test(L)) { err(ln, `"${raw.trim()}" — thiếu dấu cách giữa các từ, firmware không đọc được tham số`); return; }
        if (/^[XYIJF]/.test(L)) { err(ln, `"${raw.trim()}" — không có lệnh G (firmware không nhớ G1/G0 modal) → bị bỏ qua`); return; }
        if (/^N\d+/.test(L)) { err(ln, `"${raw.trim()}" — số thứ tự dòng N… làm firmware bỏ qua cả dòng`); return; }
        const words = L.match(/(^|\s)[GM]\d+/g) || [];
        if (words.length > 1) { err(ln, `"${raw.trim()}" — nhiều lệnh trên 1 dòng, firmware chỉ chạy lệnh đầu`); return; }
      }
      const isRapid = L.startsWith("G00") || L.startsWith("G0 ") || L === "G0";
      const isG1 = L.startsWith("G01") || L.startsWith("G1 ") || L === "G1";
      const isG2 = L.startsWith("G02") || L.startsWith("G2 ") || L.startsWith("G2\t");
      const isG3 = L.startsWith("G03") || L.startsWith("G3 ") || L.startsWith("G3\t");
      const px = fwParm(L, "X"), py = fwParm(L, "Y"), pz = fwParm(L, "Z");
      const pi = fwParm(L, "I"), pj = fwParm(L, "J"), pf = fwParm(L, "F");
      const uf = mm ? 1 : 25.4;
      if (!isNaN(pf)) {
        if (check && pf * uf > FW.maxSpeedMmS * 60 && !fWarned) {
          warn(ln, `F${pf} vượt ${FW.maxSpeedMmS * 60} mm/min — firmware kẹp ở ${FW.maxSpeedMmS} mm/s`); fWarned = true;
        }
        const v = arduinoConstrain(pf / 60 * uf, 0.1, FW.maxSpeedMmS);
        if (isRapid) rapid = v; else feed = v;
      }
      const [curX, curY] = posMm();
      const tx = isNaN(px) ? curX : abs ? px * uf : curX + px * uf;
      const ty = isNaN(py) ? curY : abs ? py * uf : curY + py * uf;
      if (!isNaN(pz)) setAngle(pz > 0 ? FW.zAngleUp : FW.zAngleDown);
      const hasXY = !isNaN(px) || !isNaN(py);
      if (isG2 || isG3) {
        if (check && isNaN(pi) && isNaN(pj)) {
          err(ln, `"${raw.trim()}" — cung dạng R không được hỗ trợ (firmware chỉ hiểu I/J)`); return;
        }
        if (check) checkPt(ln, tx, ty, "điểm cuối cung");
        arc(ln, isNaN(pi) ? 0 : pi * uf, isNaN(pj) ? 0 : pj * uf, tx, ty, isG2, feed, check);
      } else if (isG1) {
        if (check && hasXY) checkPt(ln, tx, ty, "điểm");
        move(tx, ty, feed, false);
      } else if (isRapid) {
        if (check && hasXY) {
          checkPt(ln, tx, ty, "điểm G0");
          if (angle === FW.zAngleDown && (tx !== curX || ty !== curY)) warn(ln, "G0 khi bút đang hạ — sẽ vẽ đường chạy không");
        }
        move(tx, ty, rapid, false);
      } else if (L.startsWith("G28")) {
        setAngle(FW.zAngleUp);
        move(0, 0, rapid, isEnd);
      } else if (L.startsWith("G92")) {
        if (check) warn(ln, "G92 đổi gốc tọa độ giữa job — kiểm tra vùng vẽ không còn chính xác");
        if (!isNaN(px)) sx = Math.trunc(px * uf * FW.stepsPerMmX);
        if (!isNaN(py)) sy = Math.trunc(py * uf * FW.stepsPerMmY);
      } else if (L.startsWith("G04") || L.startsWith("G4 ")) {
        const p = fwParm(L, "P");
        st.dwellMs += isNaN(p) ? 0 : p;
      } else if (L.startsWith("M114") || L.startsWith("M17")) {
        // không đổi trạng thái
      } else if (L.startsWith("M18") || L.startsWith("M84")) {
        if (check) warn(ln, "M18/M84 tắt motor giữa job — mất vị trí");
      } else if (L.startsWith("M30") || L.startsWith("M2 ") || L === "M2") {
        setAngle(FW.zAngleUp);
      } else if (check && !/^Z/.test(L)) {
        warn(ln, `"${raw.trim()}" — firmware không hỗ trợ, bỏ qua`);
      }
    };
    lines.forEach((raw, i) => runLine(raw, i + 1, false));
    runLine(FW.endOfJob, lines.length + 1, true); // ESP32 tự gửi G28 khi hết file
    if (cur && cur.length > 1) strokes.push(cur);
    if (text.length > opt.maxFileKB * 1000)
      errors.unshift(`File ${(text.length / 1000).toFixed(0)} KB vượt ngưỡng an toàn ${opt.maxFileKB} KB (PSRAM) — chặn gửi`);
    st.timeSec = st.moveUs / 1e6 + st.penMs / 1000 + st.commMs / 1000 + st.dwellMs / 1000;
    return { ok: errors.length === 0, errors, warnings, outside, strokes, est: st, lines: lines.length };
  }

  /**
   * Sinh G-code CHỈ gồm các lệnh mà parser firmware hiểu:
   *   G21 G90           — modal (applyModalWords)
   *   G0 Z1 / G1 Z0     — nhấc / hạ bút (Z_MAP_MODE 0)
   *   G0 F.. / G1 F..   — đặt rapidRate / feedRate một lần (F modal riêng cho G0 và G1)
   *   G0 X Y / G1 X Y   — di chuyển (2 chữ số thập phân; 1 bước = 0.0125 mm)
   * Không có lệnh kết thúc: ESP32 tự gửi G28 (nhấc bút + về 0,0) sau dòng cuối.
   */
  function generateGcode(strokes, opt, info) {
    const drawFeed = Math.round(Math.max(60, Math.min(opt.drawFeed, opt.maxFeed, FW.maxSpeedMmS * 60)));
    const travelFeed = Math.round(Math.max(60, Math.min(opt.travelFeed, opt.maxFeed, FW.maxSpeedMmS * 60)));
    const body = [];
    let strokesOut = 0;
    for (const s of strokes) {
      // làm tròn trước, bỏ điểm trùng sau làm tròn
      const pts = [];
      for (const [x, y] of s) {
        const p = [fmt(x), fmt(y)];
        const last = pts[pts.length - 1];
        if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push(p);
      }
      if (pts.length < 2) continue;
      strokesOut++;
      body.push(`G0 X${pts[0][0]} Y${pts[0][1]}`);
      body.push(PEN_DOWN);
      for (let k = 1; k < pts.length; k++) body.push(`G1 X${pts[k][0]} Y${pts[k][1]}`);
      body.push(PEN_UP);
    }
    const setup = ["G21 G90", PEN_UP, `G0 F${travelFeed}`, `G1 F${drawFeed}`];
    // Ước lượng trên chính text sẽ gửi (không tính comment — ESP32 bỏ qua comment)
    const est = estimateJob(setup.concat(body).join("\n"), opt);
    const mmss = (t) => `${Math.floor(t / 60)} min ${Math.round(t % 60)} s`;
    const header = [
      "; Image to G-code - May ve IoT (ESP32-S3)",
      `; Che do: ${info.label || (opt.mode === "contour" ? "duong vien" : "duong tam")}`,
      `; Ban ve: ${fmt(info.drawW)} x ${fmt(info.drawH)} mm, goc X${fmt(info.ox)} Y${fmt(info.oy)}`,
      `; Vung ve: X${fmt(opt.areaX)}..${fmt(opt.areaX + opt.areaW)} Y${fmt(opt.areaY)}..${fmt(opt.areaY + opt.areaH)}`,
      `; Feed: G1 ${drawFeed} mm/min, G0 ${travelFeed} mm/min (modal)`,
      `; So net: ${strokesOut}, so lan nhac but: ${strokesOut}`,
      `; Quang duong ve: ${fmt(est.drawLen)} mm, chay khong: ${fmt(est.travelLen)} mm`,
      `; Thoi gian uoc tinh: ${mmss(est.timeSec)} (gom G28 do ESP32 gui cuoi job)`,
    ];
    const text = header.concat(setup, body).join("\n") + "\n";
    return {
      text,
      stats: {
        strokes: strokesOut, penLifts: strokesOut, penOps: est.penChanges,
        drawLen: est.drawLen, travelLen: est.travelLen, homeReturnLen: est.homeReturnLen,
        timeSec: est.timeSec, moveSec: est.moveUs / 1e6, penSec: est.penMs / 1000, commSec: est.commMs / 1000,
        lines: header.length + setup.length + body.length, linesSent: est.linesSent, bytes: text.length,
        drawFeed, travelFeed,
      },
    };
  }

  /* ================================================================
     5b. MẪU HIỆU CHUẨN — sinh trực tiếp, không qua xử lý ảnh
     Đặt ở góc dưới-trái vùng vẽ (gốc + lề + 5 mm):
       - hình vuông 100 × 100 mm (đo kích thước X/Y, độ vuông góc)
       - đường tròn Ø80, 360 cạnh (đo méo tròn, độ khép kín)
       - 8 nhóm × 5 vạch dọc dài 30 mm, khoảng cách 2; 1,5; 1; 0,8; 0,6; 0,4; 0,3; 0,2 mm
         (độ phân giải / độ rơ). Mọi vạch tiếp cận theo cùng chiều +X.
     Không RDP, không sắp thứ tự — giữ nguyên hình học để đo.
     ================================================================ */
  const CALIB_SPACINGS = [2, 1.5, 1, 0.8, 0.6, 0.4, 0.3, 0.2];

  function calibrationStrokes(opt) {
    const ox = opt.areaX + opt.margin + 5, oy = opt.areaY + opt.margin + 5;
    const strokes = [];
    // Hình vuông 100 mm (1 nét kín)
    strokes.push([[ox, oy], [ox + 100, oy], [ox + 100, oy + 100], [ox, oy + 100], [ox, oy]]);
    // Đường tròn Ø80, 360 cạnh, tâm bên phải hình vuông
    const cx = ox + 100 + 20 + 40, cy = oy + 50, R = 40, N = 360;
    const circle = [];
    for (let k = 0; k <= N; k++) {
      const a = (k % N) / N * 2 * Math.PI;
      circle.push([cx + R * Math.cos(a), cy + R * Math.sin(a)]);
    }
    strokes.push(circle);
    // Vạch song song: mỗi nhóm 5 vạch, nhóm cách nhau 8 mm; đi lên/xuống xen kẽ để bớt chạy không
    const y0 = oy + 120, y1 = y0 + 30;
    let x = ox, up = true;
    for (const s of CALIB_SPACINGS) {
      for (let i = 0; i < 5; i++) {
        const xi = x + i * s;
        strokes.push(up ? [[xi, y0], [xi, y1]] : [[xi, y1], [xi, y0]]);
        up = !up;
      }
      x += 4 * s + 8;
    }
    const box = { x0: ox, y0: oy, x1: Math.max(cx + R, x - 8), y1: y1 };
    return { strokes, box, spacings: CALIB_SPACINGS.slice() };
  }

  /** G-code mẫu hiệu chuẩn + thống kê + kiểm tra, cùng định dạng với job từ ảnh. */
  function calibrationJob(userOpt) {
    const opt = Object.assign({}, DEFAULTS, userOpt);
    const { strokes, box, spacings } = calibrationStrokes(opt);
    const info = { label: "mau hieu chuan (vuong 100, tron D80, vach 2..0.2)",
      drawW: box.x1 - box.x0, drawH: box.y1 - box.y0, ox: box.x0, oy: box.y0 };
    const gcode = generateGcode(strokes, opt, info);
    gcode.validation = validateGcode(gcode.text, opt);
    const home = [opt.homeX, opt.homeY];
    return { opt, strokes, info, spacings, gcode, travelBefore: travelLength(strokes, home, home) };
  }

  /* ================================================================
     6. KIỂM TRA G-CODE (độc lập với bộ sinh — phân tích lại text)
     ================================================================ */
  function validateGcode(text, opt) {
    const errors = [];
    const warnings = [];
    const x0 = opt.areaX - 1e-6, x1 = opt.areaX + opt.areaW + 1e-6;
    const y0 = opt.areaY - 1e-6, y1 = opt.areaY + opt.areaH + 1e-6;
    let abs = true, outside = 0, penDown = false;
    let x = opt.homeX, y = opt.homeY;
    const maxF = FW.maxSpeedMmS * 60;
    const NUM = "(\\d+(?:\\.\\d{1,3})?)";
    // Tập lệnh web được phép sinh — mỗi mẫu là 1 lệnh mà parser firmware xử lý đúng ý
    const RE_MODAL = /^(G21|G90)( (G21|G90))*$/;
    const RE_PEN = new RegExp(`^G([01]) Z(-?${NUM})$`);
    const RE_FEED = new RegExp(`^G([01]) F${NUM}$`);
    const RE_MOVE = new RegExp(`^G([01]) X${NUM} Y${NUM}$`);
    const lines = text.split("\n");
    const push = (arr, msg) => { if (arr.length < 50) arr.push(msg); };
    lines.forEach((raw, i) => {
      const ln = i + 1;
      if (raw.length > MAX_LINE_LEN) push(errors, `Dòng ${ln}: dài ${raw.length} ký tự (> ${MAX_LINE_LEN}, firmware cắt bỏ phần thừa)`);
      const code = raw.replace(/;.*$/, "").trim().toUpperCase();
      if (!code) return;
      // Lỗi cụ thể, dễ hiểu
      if (/^Z/.test(code)) { push(errors, `Dòng ${ln}: dòng Z đứng một mình "${raw}" (firmware hiểu là góc servo)`); return; }
      if (/(^|\s)M0*[35](\s|$|[A-Z])/.test(code)) { push(errors, `Dòng ${ln}: không được dùng M3/M5 (firmware bật chân spindle)`); return; }
      const words = code.match(/[GM]\d+(\.\d+)?/g) || [];
      const modalWords = words.filter((w) => /^G(20|21|90|91|94)$/.test(w));
      if (words.length - modalWords.length > 1) { push(errors, `Dòng ${ln}: nhiều hơn 1 lệnh "${raw}"`); return; }
      if (modalWords.includes("G91")) { push(errors, `Dòng ${ln}: G91 (tọa độ tương đối) không được dùng`); abs = false; return; }
      if (modalWords.includes("G20")) { push(errors, `Dòng ${ln}: G20 (inch) không được dùng`); return; }
      let m;
      if (RE_MODAL.test(code)) { abs = true; return; }
      if ((m = RE_PEN.exec(code))) {
        const down = parseFloat(m[2]) <= 0;
        if (down && m[1] !== "1") push(errors, `Dòng ${ln}: hạ bút phải là "${PEN_DOWN}"`);
        if (!down && m[1] !== "0") push(errors, `Dòng ${ln}: nhấc bút phải là "${PEN_UP}"`);
        penDown = down;
        return;
      }
      if ((m = RE_FEED.exec(code))) {
        if (parseFloat(m[2]) > maxF) push(errors, `Dòng ${ln}: F${m[2]} vượt ${maxF} mm/min (firmware kẹp ở ${FW.maxSpeedMmS} mm/s)`);
        return;
      }
      if ((m = RE_MOVE.exec(code))) {
        if (!abs) { push(errors, `Dòng ${ln}: đang ở chế độ G91`); return; }
        if (m[1] === "0" && penDown) push(errors, `Dòng ${ln}: G0 khi bút đang hạ (sẽ vẽ đường chạy không)`);
        if (m[1] === "1" && !penDown) push(errors, `Dòng ${ln}: G1 khi bút đang nhấc`);
        x = parseFloat(m[2]); y = parseFloat(m[3]);
        if (x < x0 || x > x1 || y < y0 || y > y1) {
          outside++;
          push(errors, `Dòng ${ln}: điểm X${x} Y${y} nằm ngoài vùng vẽ`);
        }
        return;
      }
      push(errors, `Dòng ${ln}: lệnh "${raw}" không thuộc tập lệnh web được phép sinh`);
    });
    if (penDown) push(errors, "Cuối file bút vẫn đang hạ");
    if (text.length > opt.maxFileKB * 1000)
      push(errors, `File ${(text.length / 1000).toFixed(0)} KB vượt ngưỡng an toàn ${opt.maxFileKB} KB (PSRAM) — chặn gửi. ` +
        "Tăng dung sai RDP, giảm kích thước bản vẽ hoặc bỏ bớt chi tiết.");
    return { ok: errors.length === 0, errors, warnings, outside };
  }

  /* ================================================================
     7. PIPELINE CÓ BỘ NHỚ ĐỆM THEO TỪNG BƯỚC
     ================================================================ */
  function createPipeline() {
    const cache = {};
    const keyOf = (opt, names) => names.map((n) => String(opt[n])).join("|");
    const stage = (name, key, fn) => {
      if (cache[name] && cache[name].key === key) return cache[name].val;
      const val = fn();
      cache[name] = { key, val };
      // các bước sau phụ thuộc → xóa
      const order = ["gray", "bin", "vec", "mm", "gcode"];
      for (const n of order.slice(order.indexOf(name) + 1)) delete cache[n];
      return val;
    };
    let imgId = 0, image = null;
    return {
      /** rgba: Uint8ClampedArray/Uint8Array, w, h */
      setImage(rgba, w, h) { image = { rgba, w, h }; imgId++; for (const k in cache) delete cache[k]; },
      hasImage: () => !!image,
      imageSize: () => (image ? { w: image.w, h: image.h } : null),
      run(userOpt) {
        if (!image) return null;
        const opt = Object.assign({}, DEFAULTS, userOpt);
        const t0 = Date.now();
        const timing = {};
        const g = stage("gray", imgId + "|" + keyOf(opt, ["maxProcessPx", "blur"]), () => {
          const gray0 = rgbaToGray(image.rgba, image.w, image.h);
          const r = resizeGray(gray0, image.w, image.h, opt.maxProcessPx);
          return { gray: opt.blur > 0 ? blurGray(r.gray, r.w, r.h, opt.blur) : r.gray, w: r.w, h: r.h };
        });
        timing.gray = Date.now() - t0;
        const bin = stage("bin", keyOf(opt, ["autoThreshold", "threshold", "invert", "minSpeckPx", "fillHoles", "fillHolesPx"]),
          () => binarize(g.gray, g.w, g.h, opt));
        timing.bin = Date.now() - t0;
        const vec = stage("vec", keyOf(opt, ["mode", "spurPx", "smooth", "smoothIter", "dotsAsCircles"]), () => {
          const r = opt.mode === "contour" ? contourStrokes(bin) : centerlineStrokes(bin, opt);
          if (opt.smooth) r.strokes = r.strokes.map((s) => smoothStroke(s, opt.smoothIter));
          return r;
        });
        timing.vec = Date.now() - t0;
        const mm = stage("mm", keyOf(opt, ["areaX", "areaY", "areaW", "areaH", "margin", "sizeMode", "sizeMm",
          "cropToContent", "rdpTol", "minStrokeMm", "joinTolMm", "optimizeOrder", "homeX", "homeY"]), () => {
          // Lượt 1: đặt theo khung vector đầy đủ → lọc nét ngắn (mm)
          let place = computePlacement(bin, opt, strokesBox(vec.strokes));
          const mapAll = (list, pl) => list.map((s) => rdp(s.map(pl.map), opt.rdpTol));
          let strokes = mapAll(vec.strokes, place);
          const rawCount = strokes.length;
          const kept = vec.strokes.filter((_, i) => polyLength(strokes[i]) >= opt.minStrokeMm);
          // Lượt 2: khung bao chỉ gồm nét được giữ (rác đã lọc không kéo rộng khung)
          if (opt.cropToContent && kept.length) place = computePlacement(bin, opt, strokesBox(kept));
          strokes = mapAll(kept, place).filter((s) => polyLength(s) >= opt.minStrokeMm);
          const afterFilter = strokes.length;
          strokes = joinStrokes(strokes, opt.joinTolMm).map((s) => rdp(s, opt.rdpTol));
          // Job bắt đầu ở (0,0) và kết thúc bằng G28 về (0,0)
          const home = [opt.homeX, opt.homeY];
          const travelBefore = travelLength(strokes, home, home);
          if (opt.optimizeOrder) strokes = orderStrokes(strokes, home);
          return { strokes, place, rawCount, afterFilter, travelBefore };
        });
        timing.mm = Date.now() - t0;
        const gc = stage("gcode", keyOf(opt, ["drawFeed", "travelFeed", "maxFeed", "penTimeMs", "lineOverheadMs", "maxFileKB"]), () => {
          const res = generateGcode(mm.strokes, opt, mm.place);
          res.validation = validateGcode(res.text, opt);
          return res;
        });
        timing.total = Date.now() - t0;
        return { opt, gray: g, bin, vec, mm, gcode: gc, timing };
      },
    };
  }

  const PlotCore = {
    FW, PEN_MOVE_MS, DEFAULTS, MAX_LINE_LEN, PEN_UP, PEN_DOWN, estimateJob, fwMoveTimeUs,
    rgbaToGray, resizeGray, blurGray, otsuThreshold, binarize, labelComponents,
    distanceTransform, zhangSuen, removeStaircase, skeletonGraph, extractDots, cleanGraph, graphToStrokes,
    centerlineStrokes, contourStrokes, smoothStroke, rdp, joinStrokes, orderStrokes,
    travelLength, polyLength, computePlacement, generateGcode, validateGcode, createPipeline,
    calibrationStrokes, calibrationJob, CALIB_SPACINGS, analyzeGcode,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = PlotCore;
  else root.PlotCore = PlotCore;
})(typeof self !== "undefined" ? self : this);
