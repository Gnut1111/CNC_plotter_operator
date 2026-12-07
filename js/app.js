/* ================================================================
   Giao diện: nạp ảnh → chạy PlotCore → vẽ xem trước → gửi ESP32
   ESP32 API (esp32s3_plotter.ino):
     POST /gcode  (text/plain, toàn bộ file)  → 200 ok | 409 busy | 400 empty
     POST /cmd    (text/plain, lệnh đơn/đa dòng)
     POST /stop
     WS   /ws     → {"x":..,"y":..,"status":"Idle|Running 45%|..","ready":bool,"ver":".."}
   ================================================================ */
(function () {
  "use strict";
  const C = window.PlotCore;
  const $ = (id) => document.getElementById(id);
  const STORE_KEY = "imgToGcode.settings.v4"; // v4: firmware ESP32-S3 (trễ mỗi dòng 0.1 ms, file tối đa 4000 KB) — bỏ cấu hình cũ đã lưu
  const pipe = C.createPipeline();

  let result = null;        // kết quả pipeline gần nhất
  let fileBase = "drawing"; // tên file tải về
  let srcMode = "image";    // nguồn G-code: "image" | "calib" | "ext"
  let extFile = null;       // { text, name } khi mở file .gcode có sẵn
  let ws = null, wsWanted = false, wsTimer = null;
  let penPos = null, penTrail = [], machineRunning = false;
  let sentText = null;      // G-code đã gửi lên máy — vết bút chỉ hiện khi xem trước đúng file này

  /* ---------------- Thông số ---------------- */
  const inputs = Array.from(document.querySelectorAll("[data-key]"));

  function readOpt() {
    const o = {};
    for (const el of inputs) {
      const k = el.dataset.key;
      if (el.type === "checkbox") o[k] = el.checked;
      else if (el.type === "radio") { if (el.checked) o[k] = el.value; }
      else if (el.tagName === "SELECT") o[k] = el.value !== "" && !isNaN(+el.value) ? +el.value : el.value;
      else o[k] = parseFloat(el.value);
    }
    for (const k in o) if (typeof o[k] === "number" && !isFinite(o[k])) o[k] = C.DEFAULTS[k];
    o.maxFeed = Math.min(4800, Math.max(60, o.maxFeed));
    return o;
  }

  function writeOpt(o) {
    for (const el of inputs) {
      const k = el.dataset.key;
      if (!(k in o)) continue;
      if (el.type === "checkbox") el.checked = !!o[k];
      else if (el.type === "radio") el.checked = el.value === o[k];
      else el.value = o[k];
    }
  }

  function saveOpt() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(readOpt())); } catch (e) { /* bỏ qua */ }
  }
  function loadOpt() {
    try {
      const s = localStorage.getItem(STORE_KEY);
      if (s) writeOpt(JSON.parse(s));
      const h = localStorage.getItem(STORE_KEY + ".host");
      if (h) $("espHost").value = h;
    } catch (e) { /* bỏ qua */ }
  }

  function syncControls() {
    const o = readOpt();
    $("thresholdOut").textContent = document.querySelector('[data-key="threshold"]').value;
    $("sizeMmRow").querySelector("input").disabled = o.sizeMode === "fit";
    document.querySelector('[data-key="fillHolesPx"]').disabled = !o.fillHoles;
    document.querySelector('[data-key="smoothIter"]').disabled = !o.smooth;
    document.querySelector('[data-key="dotsAsCircles"]').disabled = o.mode === "contour";
    for (const k of ["drawFeed", "travelFeed"]) {
      const el = document.querySelector(`[data-key="${k}"]`);
      el.max = o.maxFeed;
    }
  }

  for (const el of inputs) {
    el.addEventListener("input", () => {
      if (el.dataset.key === "threshold") document.querySelector('[data-key="autoThreshold"]').checked = false;
      syncControls();
      saveOpt();
      schedule();
    });
  }
  $("btnReset").addEventListener("click", () => {
    writeOpt(C.DEFAULTS);
    syncControls(); saveOpt(); schedule();
    log("Đã khôi phục thông số mặc định");
  });
  $("showVectors").addEventListener("change", () => drawBinary());

  /* ---------------- Nạp ảnh ---------------- */
  async function loadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.src = url;
    try { await img.decode(); }
    catch (e) { log("Không đọc được ảnh: " + name, "err"); return; }
    const MAX_SIDE = 3000;
    const s = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * s)), h = Math.max(1, Math.round(img.naturalHeight * s));
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    pipe.setImage(ctx.getImageData(0, 0, w, h).data, w, h);
    const thumb = $("srcThumb");
    if (thumb.dataset.url) URL.revokeObjectURL(thumb.dataset.url);
    thumb.src = url; thumb.dataset.url = url; thumb.hidden = false;
    $("dropZone").classList.add("has-img");
    fileBase = (name || "drawing").replace(/\.[^.]+$/, "").replace(/[^\w\-]+/g, "_") || "drawing";
    $("srcMeta").textContent = `${name} · ${img.naturalWidth}×${img.naturalHeight} px · ${(blob.size / 1024).toFixed(0)} KB`;
    log(`Nạp ảnh ${name} (${img.naturalWidth}×${img.naturalHeight})`);
    setMode("image");
    schedule(0);
  }

  $("fileInput").addEventListener("change", (e) => {
    const f = e.target.files[0];
    if (f) loadBlob(f, f.name);
  });
  const dz = $("dropZone");
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
  dz.addEventListener("drop", (e) => {
    e.preventDefault(); dz.classList.remove("drag");
    const f = e.dataTransfer.files[0];
    if (f) loadBlob(f, f.name);
  });

  /* ---------------- Chạy pipeline ---------------- */
  let timer = null;
  function schedule(delay = 150) {
    clearTimeout(timer);
    if (!pipe.hasImage() && srcMode === "image") return;
    $("binMeta").textContent = "Đang xử lý…";
    timer = setTimeout(process, delay);
  }

  /** Kết quả "giả" cùng cấu trúc với pipeline để preview/thống kê/gửi dùng chung. */
  function calibResult(opt) {
    const j = C.calibrationJob(opt);
    return {
      calib: true, opt: j.opt, gcode: j.gcode, bin: null, vec: { strokes: [] }, timing: { total: 0 },
      mm: { strokes: j.strokes, place: { drawW: j.info.drawW, drawH: j.info.drawH },
            rawCount: j.strokes.length, afterFilter: j.strokes.length, travelBefore: j.travelBefore },
    };
  }

  /** File .gcode có sẵn: mô phỏng theo firmware (analyzeGcode), gửi nguyên văn nếu hợp lệ. */
  function extResult(userOpt) {
    const opt = Object.assign({}, C.DEFAULTS, userOpt);
    const a = C.analyzeGcode(extFile.text, opt);
    const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (const s of a.strokes) for (const [x, y] of s) {
      box.x0 = Math.min(box.x0, x); box.x1 = Math.max(box.x1, x);
      box.y0 = Math.min(box.y0, y); box.y1 = Math.max(box.y1, y);
    }
    const has = a.strokes.length > 0;
    const e = a.est;
    return {
      ext: true, opt, bin: null, vec: { strokes: [] }, timing: { total: 0 },
      gcode: {
        text: extFile.text,
        validation: { ok: a.ok, errors: a.errors, warnings: a.warnings, outside: a.outside },
        stats: {
          strokes: a.strokes.length, penLifts: e.penDowns, penOps: e.penChanges,
          drawLen: e.drawLen, travelLen: e.travelLen, homeReturnLen: e.homeReturnLen,
          timeSec: e.timeSec, moveSec: e.moveUs / 1e6 + e.dwellMs / 1000, penSec: e.penMs / 1000, commSec: e.commMs / 1000,
          lines: a.lines, linesSent: e.linesSent, bytes: new TextEncoder().encode(extFile.text).length,
        },
      },
      mm: { strokes: a.strokes, place: { drawW: has ? box.x1 - box.x0 : 0, drawH: has ? box.y1 - box.y0 : 0 },
            rawCount: a.strokes.length, afterFilter: a.strokes.length, travelBefore: e.travelLen },
    };
  }

  /** Nguồn G-code: "image" (từ ảnh) | "calib" (mẫu hiệu chuẩn) | "ext" (file .gcode có sẵn). */
  function setMode(mode) {
    srcMode = mode;
    const c = $("btnCalib"), x = $("btnExtFile");
    c.textContent = mode === "calib" ? "Thoát mẫu hiệu chuẩn" : "Mẫu hiệu chuẩn";
    c.classList.toggle("primary", mode === "calib");
    x.textContent = mode === "ext" ? "Thoát file .gcode" : "Gửi file .gcode có sẵn";
    x.classList.toggle("primary", mode === "ext");
  }

  function backToImage() {
    setMode("image");
    log("Trở về G-code từ ảnh");
    if (pipe.hasImage()) schedule(0);
    else { result = null; drawBinary(); drawPreview(); renderStats(); renderValidation(); updateGcodeView(); }
  }

  $("btnCalib").addEventListener("click", () => {
    if (srcMode === "calib") return backToImage();
    setMode("calib");
    log("Mẫu hiệu chuẩn: vuông 100 mm, tròn Ø80 (360 cạnh), vạch 2/1,5/1/0,8/0,6/0,4/0,3/0,2 mm");
    schedule(0);
  });

  $("btnExtFile").addEventListener("click", () => {
    if (srcMode === "ext") return backToImage();
    $("extFileInput").value = "";
    $("extFileInput").click();
  });
  $("extFileInput").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    let text;
    try { text = await f.text(); } catch (err) { log(`Không đọc được ${f.name}`, "err"); return; }
    extFile = { text, name: f.name };
    setMode("ext");
    log(`Mở file G-code ${f.name} (${(f.size / 1000).toFixed(1)} KB, ${text.split("\n").length} dòng) — kiểm tra tương thích firmware`);
    schedule(0);
  });

  function process() {
    try {
      const o = readOpt();
      result = srcMode === "calib" ? calibResult(o) : srcMode === "ext" ? extResult(o) : pipe.run(o);
    } catch (e) {
      result = null;
      log("Lỗi xử lý: " + (e && e.message ? e.message : e), "err");
      console.error(e);
    }
    if (result && result.bin && result.opt.autoThreshold) {
      document.querySelector('[data-key="threshold"]').value = result.bin.threshold;
      $("thresholdOut").textContent = result.bin.threshold;
    }
    drawBinary();
    drawPreview();
    renderStats();
    renderValidation();
    updateGcodeView();
    document.body.dataset.ready = "1";
  }

  // Cho script test đọc kết quả (test/run-browser.js)
  window.PlotApp = {
    summary() {
      if (!result) return null;
      const st = result.gcode.stats, v = result.vec;
      if (result.calib || result.ext) return { calib: !!result.calib, ext: !!result.ext, strokes: st.strokes, lines: st.lines, timeSec: +st.timeSec.toFixed(1),
        kB: +(st.bytes / 1000).toFixed(1), valid: result.gcode.validation.ok, errors: result.gcode.validation.errors.slice(0, 5) };
      return {
        image: `${pipe.imageSize().w}x${pipe.imageSize().h}`, process: `${result.bin.w}x${result.bin.h}`,
        threshold: result.bin.threshold, inkPct: +(result.bin.inkCount / (result.bin.w * result.bin.h) * 100).toFixed(2),
        strokeWidthPx: v.strokeWidthPx ? +v.strokeWidthPx.toFixed(2) : null, dots: v.dots || 0,
        strokesRaw: result.mm.rawCount, strokesAfterFilter: result.mm.afterFilter, strokes: st.strokes,
        drawingMm: `${result.mm.place.drawW.toFixed(1)} x ${result.mm.place.drawH.toFixed(1)}`,
        drawLenMm: +st.drawLen.toFixed(1), travelMm: +st.travelLen.toFixed(1),
        travelBeforeOptMm: +result.mm.travelBefore.toFixed(1), homeReturnMm: +st.homeReturnLen.toFixed(1),
        timeSec: +st.timeSec.toFixed(1), moveSec: +st.moveSec.toFixed(1), penSec: +st.penSec.toFixed(1),
        commSec: +st.commSec.toFixed(1), penOps: st.penOps, lines: st.lines, linesSent: st.linesSent,
        kB: +(st.bytes / 1000).toFixed(1), valid: result.gcode.validation.ok,
        errors: result.gcode.validation.errors.slice(0, 5), ms: result.timing.total,
      };
    },
    gcode: () => (result ? result.gcode.text : ""),
    vectorsPx: () => (result ? result.vec.strokes : []),
  };

  /* ---------------- Vẽ ảnh nhị phân ---------------- */
  function drawBinary() {
    const cv = $("binCanvas");
    if (!result) { cv.width = cv.height = 1; return; }
    if (result.calib || result.ext) {
      cv.width = cv.height = 1;
      $("binMeta").textContent = result.calib
        ? "Mẫu hiệu chuẩn — không dùng ảnh. Bấm \"Thoát mẫu hiệu chuẩn\" để quay về ảnh."
        : `File G-code có sẵn: ${extFile.name} — không dùng ảnh. Bấm "Thoát file .gcode" để quay về ảnh.`;
      return;
    }
    const { bin, w, h, threshold, inkCount } = result.bin;
    cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d");
    const im = ctx.createImageData(w, h);
    for (let i = 0, p = 0; i < bin.length; i++, p += 4) {
      const v = bin[i] ? 20 : 255;
      im.data[p] = v; im.data[p + 1] = v; im.data[p + 2] = bin[i] ? 30 : 255; im.data[p + 3] = 255;
    }
    ctx.putImageData(im, 0, 0);
    if ($("showVectors").checked) {
      ctx.lineWidth = Math.max(1, Math.max(w, h) / 450);
      ctx.lineJoin = ctx.lineCap = "round";
      result.vec.strokes.forEach((s, i) => {
        ctx.strokeStyle = `hsl(${(i * 137.5) % 360} 85% 50%)`;
        ctx.beginPath();
        s.forEach(([x, y], k) => (k ? ctx.lineTo(x + 0.5, y + 0.5) : ctx.moveTo(x + 0.5, y + 0.5)));
        ctx.stroke();
      });
    }
    const o = result.opt, v = result.vec;
    const parts = [`${w}×${h} px`, `ngưỡng ${threshold}${o.autoThreshold ? " (Otsu)" : ""}`,
      `${((inkCount / (w * h)) * 100).toFixed(1)}% mực`];
    if (o.mode === "centerline") {
      parts.push(`nét dày ~${v.strokeWidthPx.toFixed(1)} px`);
      if (v.dots) parts.push(`${v.dots} chấm đặc → vòng tròn`);
      if (v.dotsDropped) parts.push(`bỏ ${v.dotsDropped} chấm đặc`);
    }
    parts.push(`${v.strokes.length} đường vector`, `${result.timing.total} ms`);
    $("binMeta").textContent = parts.join(" · ");
  }

  /* ---------------- Xem trước đường vẽ ---------------- */
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  function previewTransform(cv, o) {
    const pad = 14 * (window.devicePixelRatio || 1);
    const s = Math.min((cv.width - 2 * pad) / o.frameW, (cv.height - 2 * pad) / o.frameH);
    const ox = (cv.width - o.frameW * s) / 2, oy = (cv.height - o.frameH * s) / 2;
    return { s, X: (x) => ox + x * s, Y: (y) => oy + (o.frameH - y) * s };
  }

  function fitCanvas(cv) {
    const dpr = window.devicePixelRatio || 1;
    const r = cv.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  }

  function drawPreview() {
    const cv = $("previewCanvas");
    fitCanvas(cv);
    const ctx = cv.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    const o = result ? result.opt : Object.assign({}, C.DEFAULTS, readOpt());
    const T = previewTransform(cv, o);
    ctx.clearRect(0, 0, cv.width, cv.height);

    // Khung máy + lưới 50 mm
    ctx.fillStyle = css("--surface-2");
    ctx.fillRect(T.X(0), T.Y(o.frameH), o.frameW * T.s, o.frameH * T.s);
    ctx.strokeStyle = css("--border");
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 50; x < o.frameW; x += 50) { ctx.moveTo(T.X(x), T.Y(0)); ctx.lineTo(T.X(x), T.Y(o.frameH)); }
    for (let y = 50; y < o.frameH; y += 50) { ctx.moveTo(T.X(0), T.Y(y)); ctx.lineTo(T.X(o.frameW), T.Y(y)); }
    ctx.stroke();
    ctx.strokeStyle = css("--muted");
    ctx.strokeRect(T.X(0), T.Y(o.frameH), o.frameW * T.s, o.frameH * T.s);

    // Vùng vẽ
    ctx.setLineDash([6 * dpr, 4 * dpr]);
    ctx.strokeStyle = css("--area");
    ctx.lineWidth = 1.2 * dpr;
    ctx.strokeRect(T.X(o.areaX), T.Y(o.areaY + o.areaH), o.areaW * T.s, o.areaH * T.s);
    ctx.setLineDash([]);

    // Nhãn trục
    ctx.fillStyle = css("--muted");
    ctx.font = `${11 * dpr}px Segoe UI, sans-serif`;
    ctx.fillText("0,0", T.X(0) + 4 * dpr, T.Y(0) - 4 * dpr);
    ctx.textAlign = "right";
    ctx.fillText(`khung ${o.frameW}×${o.frameH} mm`, T.X(o.frameW) - 4 * dpr, T.Y(0) - 4 * dpr);
    ctx.textAlign = "left";

    if (result) {
      const strokes = result.mm.strokes;
      // Chạy không
      ctx.setLineDash([4 * dpr, 4 * dpr]);
      ctx.strokeStyle = css("--travel");
      ctx.lineWidth = 1 * dpr;
      ctx.globalAlpha = 0.75;
      ctx.beginPath();
      let cx = o.homeX, cy = o.homeY;
      for (const s of strokes) {
        ctx.moveTo(T.X(cx), T.Y(cy)); ctx.lineTo(T.X(s[0][0]), T.Y(s[0][1]));
        const e = s[s.length - 1]; cx = e[0]; cy = e[1];
      }
      ctx.moveTo(T.X(cx), T.Y(cy)); ctx.lineTo(T.X(o.homeX), T.Y(o.homeY)); // G28 do ESP32 gửi cuối job
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
      // Nét vẽ
      ctx.strokeStyle = css("--draw");
      ctx.lineWidth = 1.3 * dpr;
      ctx.lineJoin = ctx.lineCap = "round";
      ctx.beginPath();
      for (const s of strokes) {
        ctx.moveTo(T.X(s[0][0]), T.Y(s[0][1]));
        for (let k = 1; k < s.length; k++) ctx.lineTo(T.X(s[k][0]), T.Y(s[k][1]));
      }
      ctx.stroke();
    }
    // Vị trí Home
    ctx.fillStyle = css("--muted");
    ctx.beginPath(); ctx.arc(T.X(o.homeX), T.Y(o.homeY), 3.5 * dpr, 0, 7); ctx.fill();
    drawPen();
  }

  function drawPen() {
    const cv = $("penCanvas");
    fitCanvas(cv);
    const ctx = cv.getContext("2d");
    ctx.clearRect(0, 0, cv.width, cv.height);
    if (!penPos) return;
    const dpr = window.devicePixelRatio || 1;
    const o = result ? result.opt : Object.assign({}, C.DEFAULTS, readOpt());
    const T = previewTransform(cv, o);
    const pen = css("--pen");
    // Vết bút thật thuộc về job đã gửi: mở ảnh/file khác hoặc đổi thông số → ẩn vết cũ,
    // tránh vẽ chồng 2 hình. Quay lại đúng file đã gửi thì vết hiện lại.
    const trailMatches = !!(result && sentText !== null && result.gcode.text === sentText);
    if (trailMatches && penTrail.length > 1) {
      ctx.strokeStyle = pen; ctx.globalAlpha = 0.55; ctx.lineWidth = 2.2 * dpr;
      ctx.beginPath();
      penTrail.forEach(([x, y], i) => (i ? ctx.lineTo(T.X(x), T.Y(y)) : ctx.moveTo(T.X(x), T.Y(y))));
      ctx.stroke(); ctx.globalAlpha = 1;
    }
    const [x, y] = penPos;
    ctx.fillStyle = pen;
    ctx.strokeStyle = css("--surface");
    ctx.lineWidth = 2 * dpr;
    ctx.beginPath(); ctx.arc(T.X(x), T.Y(y), 6 * dpr, 0, 7); ctx.fill(); ctx.stroke();
  }

  window.addEventListener("resize", () => { drawPreview(); });

  /* ---------------- Thống kê & kiểm tra ---------------- */
  function fmtTime(sec) {
    const m = Math.floor(sec / 60), s = Math.round(sec % 60);
    return m ? `${m} ph ${String(s).padStart(2, "0")} s` : `${s} s`;
  }
  function renderStats() {
    const el = $("stats");
    if (!result) { el.innerHTML = ""; return; }
    const st = result.gcode.stats, mm = result.mm, p = mm.place;
    const saved = mm.travelBefore > 0 ? (1 - st.travelLen / mm.travelBefore) * 100 : 0;
    const items = [
      ["Số nét", st.strokes, `${mm.rawCount} nét thô → lọc, nối`],
      ["Số lần nhấc bút", st.penLifts, `${st.penOps} lệnh nhấc/hạ`],
      ["Quãng vẽ", `${(st.drawLen / 1000).toFixed(2)} m`, ""],
      ["Quãng chạy không", `${(st.travelLen / 1000).toFixed(2)} m`,
        (result.calib ? "thứ tự cố định (mẫu đo)" : result.ext ? "theo thứ tự trong file"
          : result.opt.optimizeOrder ? `giảm ${saved.toFixed(0)}% so với chưa sắp` : "chưa sắp thứ tự") +
        ` · gồm ${st.homeReturnLen.toFixed(0)} mm G28 về gốc`],
      ["Thời gian ước tính", fmtTime(st.timeSec),
        `chạy ${fmtTime(st.moveSec)} · bút ${fmtTime(st.penSec)} · truyền ${fmtTime(st.commSec)}`],
      ["Kích thước bản vẽ", `${p.drawW.toFixed(1)}×${p.drawH.toFixed(1)}`, "mm"],
      ["Dung lượng", `${(st.bytes / 1000).toFixed(1)} KB`, `${st.linesSent} dòng chạy (gồm G28)`],
    ];
    el.innerHTML = items.map(([k, v, s]) =>
      `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${s}</div></div>`).join("");
  }

  function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

  function renderValidation() {
    const el = $("validation");
    const send = $("btnSend"), dl = $("btnDownload");
    if (!result) {
      el.className = "validation";
      el.innerHTML = pipe.hasImage() ? '<span class="t-err">Lỗi xử lý ảnh — xem log</span>' : "Chưa có ảnh. Chọn ảnh ở bước 1.";
      send.disabled = dl.disabled = true;
      return;
    }
    const v = result.gcode.validation, st = result.gcode.stats, o = result.opt;
    const errors = v.errors.slice();
    if (st.strokes === 0) errors.unshift(result.ext
      ? "File không có nét vẽ nào (không có đoạn nào bút hạ)"
      : "Không có nét nào để vẽ — thử chỉnh ngưỡng hoặc đảo màu");
    const SHOW = 20;
    const list = (arr) => "<ul>" + arr.slice(0, SHOW).map((e) => `<li>${esc(e)}</li>`).join("") +
      (arr.length > SHOW ? `<li>… và ${arr.length - SHOW}${arr.length >= 200 ? "+" : ""} mục nữa</li>` : "") + "</ul>";
    const src = result.ext ? `File ${esc(extFile.name)}: ` : "";
    let html = "";
    if (errors.length) {
      el.className = "validation err";
      html += `<span class="t-err">${src}Không thể gửi — ${errors.length}${errors.length >= 200 ? "+" : ""} lỗi</span>`;
      if (v.outside) html += result.ext
        ? ` — ${v.outside} điểm ngoài vùng vẽ: dịch file vào X ${o.areaX}…${o.areaX + o.areaW}, Y ${o.areaY}…${o.areaY + o.areaH} hoặc đổi vùng vẽ.`
        : ` — ${v.outside} điểm nằm ngoài vùng vẽ. Giảm kích thước bản vẽ hoặc lề.`;
      html += list(errors);
    } else {
      el.className = v.warnings.length ? "validation warn" : "validation ok";
      html += `<span class="t-ok">${src}G-code hợp lệ</span> — mọi điểm (cả G0${result.ext ? " và điểm trên cung" : ""}) nằm trong ` +
        `X ${o.areaX}…${o.areaX + o.areaW}, Y ${o.areaY}…${o.areaY + o.areaH} mm; dòng dài nhất ≤ ${C.MAX_LINE_LEN} ký tự.`;
    }
    if (v.warnings.length) html += `<div><span class="t-warn">Cảnh báo (${v.warnings.length})</span>${list(v.warnings)}</div>`;
    el.innerHTML = html;
    send.disabled = errors.length > 0;
    dl.disabled = st.strokes === 0;
  }

  function updateGcodeView() {
    const det = $("gcodeText").closest("details");
    $("gcodeInfo").textContent = result ? `(${result.gcode.stats.lines} dòng)` : "";
    if (det.open) $("gcodeText").value = result ? result.gcode.text : "";
  }
  $("gcodeText").closest("details").addEventListener("toggle", updateGcodeView);

  /* ---------------- Log ---------------- */
  function log(msg, kind) {
    const el = $("log");
    const line = document.createElement("div");
    if (kind) line.className = kind;
    const t = new Date().toTimeString().slice(0, 8);
    line.textContent = `${t}  ${msg}`;
    el.appendChild(line);
    while (el.childNodes.length > 300) el.removeChild(el.firstChild);
    el.scrollTop = el.scrollHeight;
  }

  /* ---------------- Kết nối ESP32 ---------------- */
  function host() {
    return $("espHost").value.trim().replace(/^https?:\/\//i, "").replace(/^wss?:\/\//i, "").replace(/\/.*$/, "");
  }
  $("espHost").addEventListener("change", () => {
    try { localStorage.setItem(STORE_KEY + ".host", host()); } catch (e) { /* bỏ qua */ }
  });

  const NET_HINT = "Không gọi được ESP32. Kiểm tra: laptop đã bắt Wi-Fi máy vẽ, địa chỉ đúng, firmware đã có header CORS.";

  /** POST text/plain (request "simple" → trình duyệt không cần preflight). */
  function post(path, body, onProgress, timeoutMs) {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `http://${host()}${path}`);
      xhr.setRequestHeader("Content-Type", "text/plain");
      xhr.timeout = timeoutMs || (path === "/gcode" ? 180000 : 6000);
      if (onProgress) xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, text: xhr.responseText });
      xhr.onerror = () => resolve({ ok: false, status: 0, text: "network/CORS" });
      xhr.ontimeout = () => resolve({ ok: false, status: 0, text: "timeout" });
      xhr.send(body);
    });
  }

  const CMD_MAX_BYTES = 191; // CmdJob.line[192] trong esp32s3_plotter.ino

  /** Gửi /cmd. 409 = ESP32 bỏ lệnh vì máy đang bận (firmware có bản vá 409). */
  async function sendCmd(cmd, label, showReply) {
    log(`> ${label || cmd.replace(/\n/g, " | ")}`);
    const r = await post("/cmd", cmd);
    if (r.status === 409) log("← 409 Máy đang bận — lệnh bị bỏ, chưa chạy", "warn");
    else if (!r.ok) log(r.status ? `← Lỗi ${r.status}: ${r.text}` : NET_HINT, "err");
    else if (showReply) log(`← ${r.status} ${r.text || "ok"}`, "ok");
    return r;
  }

  /* ---------------- STOP: kiểm tra phản hồi, thất bại → cảnh báo đỏ + tự gửi lại ---------------- */
  let stopChain = 0, stopTimer = null;
  async function doStop(chain, attempt) {
    const r = await post("/stop", "", null, 2000);
    if (chain !== stopChain) return; // đã có lần bấm STOP mới hơn
    const warn = $("stopWarn");
    if (r.ok) {
      warn.hidden = true;
      log(attempt ? `Đã dừng (sau ${attempt} lần gửi lại)` : "Đã dừng — ESP32 xác nhận STOP", "ok");
      return;
    }
    const why = r.status ? `HTTP ${r.status}` : r.text === "timeout" ? "không phản hồi sau 2 s" : "không kết nối được ESP32";
    warn.innerHTML = `⚠ CHƯA DỪNG ĐƯỢC — đang tự gửi lại STOP (lần ${attempt + 1})` +
      `<small>${why} · ${esc(host())}. Nếu không được: tắt nguồn motor.</small>`;
    warn.hidden = false;
    log(`STOP thất bại (${why}) — gửi lại sau 1 s`, "err");
    clearTimeout(stopTimer);
    stopTimer = setTimeout(() => doStop(chain, attempt + 1), 1000);
  }

  function setPill(el, text, cls) { el.textContent = text; el.className = "pill " + (cls || ""); }

  function openWs() {
    clearTimeout(wsTimer);
    const url = `ws://${host()}/ws`;
    try { ws = new WebSocket(url); }
    catch (e) { setPill($("connPill"), "Địa chỉ sai", "err"); return; }
    setPill($("connPill"), "Đang kết nối…", "busy");
    ws.onopen = () => { setPill($("connPill"), "Đã kết nối", "ok"); log(`WebSocket ${url} đã kết nối`, "ok"); };
    ws.onclose = () => {
      if (!wsWanted) { setPill($("connPill"), "Chưa kết nối"); return; }
      setPill($("connPill"), "Mất kết nối — thử lại…", "err");
      wsTimer = setTimeout(openWs, 2500);
    };
    ws.onerror = () => {};
    ws.onmessage = (ev) => {
      let d;
      try { d = JSON.parse(ev.data); } catch (e) { return; }
      if (d.status !== undefined) {
        const s = String(d.status);
        const wasRunning = machineRunning;
        machineRunning = /^Running/i.test(s);
        // Job mới bắt đầu (kể cả gửi từ web nhúng) → bỏ vết của job trước
        if (machineRunning && !wasRunning) penTrail = [];
        const cls = /error|timeout|stop/i.test(s) ? "err" : machineRunning ? "busy" : "ok";
        setPill($("machineStatus"), s, cls);
      }
      if (d.ver) $("machineStatus").title = "Firmware " + d.ver;
      if (d.x !== undefined && d.y !== undefined) {
        const x = parseFloat(d.x), y = parseFloat(d.y);
        if (isFinite(x) && isFinite(y)) {
          penPos = [x, y];
          if (machineRunning) penTrail.push(penPos);
          $("penPos").textContent = `X ${x.toFixed(2)}  Y ${y.toFixed(2)}`;
          drawPen();
        }
      }
    };
  }

  $("btnConnect").addEventListener("click", () => {
    try { localStorage.setItem(STORE_KEY + ".host", host()); } catch (e) { /* bỏ qua */ }
    if (wsWanted) {
      wsWanted = false; clearTimeout(wsTimer);
      if (ws) ws.close();
      $("btnConnect").textContent = "Kết nối";
      setPill($("connPill"), "Chưa kết nối");
      return;
    }
    wsWanted = true;
    $("btnConnect").textContent = "Ngắt";
    openWs();
  });

  /* ---------------- Nút điều khiển ---------------- */
  $("btnSend").addEventListener("click", async () => {
    if (!result || !result.gcode.validation.ok) return;
    const g = result.gcode;
    if (machineRunning) { log("Máy đang chạy job — chờ xong hoặc bấm STOP", "warn"); return; }
    const btn = $("btnSend");
    btn.disabled = true;
    penTrail = [];
    sentText = g.text;
    log(`Gửi ${g.stats.lines} dòng (${(g.stats.bytes / 1000).toFixed(1)} KB) → http://${host()}/gcode`);
    let lastPct = -1;
    const r = await post("/gcode", g.text, (f) => {
      const pct = Math.floor(f * 10) * 10;
      if (pct !== lastPct) { lastPct = pct; btn.textContent = `Đang gửi ${pct}%`; }
    });
    btn.textContent = "Gửi lên máy";
    btn.disabled = false;
    if (r.ok) log("ESP32 đã nhận file, bắt đầu vẽ", "ok");
    else if (r.status === 409) log("Máy đang chạy job khác (409) — chờ xong hoặc bấm STOP", "err");
    else if (r.status === 507) log("File lớn hơn bộ nhớ job của ESP32-S3 (507) — máy không chạy. Kiểm tra đã bật PSRAM (OPI) khi nạp firmware", "err");
    else if (r.status) log(`Lỗi ${r.status}: ${r.text}`, "err");
    else log(NET_HINT, "err");
  });

  $("btnStop").addEventListener("click", () => {
    log("STOP", "warn");
    clearTimeout(stopTimer);
    doStop(++stopChain, 0);
  });

  $("btnDownload").addEventListener("click", () => {
    if (!result) return;
    const blob = new Blob([result.gcode.text], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const name = result.calib ? "mau_hieu_chuan" : result.ext ? extFile.name.replace(/\.[^.]+$/, "") : fileBase;
    a.download = `${name}.gcode`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    log(`Đã tải ${name}.gcode`);
  });

  $("btnHome").addEventListener("click", () => sendCmd("G28", "Home (G28) — về gốc logic (0,0)"));
  $("btnSetZero").addEventListener("click", () => sendCmd("G92 X0 Y0", "Set Zero (G92 X0 Y0)"));
  $("btnPenUp").addEventListener("click", () => sendCmd(C.PEN_UP));
  $("btnPenDown").addEventListener("click", () => sendCmd(C.PEN_DOWN));
  $("btnMotorsOff").addEventListener("click", async () => {
    const r = await sendCmd("M18", "Tắt motor (M18)");
    if (r.ok) log("Motor đã thả — vị trí không còn tin được. Đẩy bút về gốc, gửi M17 (ô lệnh trực tiếp) để bật lại motor, rồi bấm Set Zero. " +
      "Firmware KHÔNG tự bật motor khi jog/vẽ.", "warn");
  });

  /* ---------------- Lệnh trực tiếp (/cmd) ---------------- */
  async function sendConsole() {
    const inp = $("cmdInput");
    const cmd = inp.value.trim();
    if (!cmd) return;
    const n = new TextEncoder().encode(cmd).length;
    if (n > CMD_MAX_BYTES) {
      log(`Lệnh dài ${n} byte (tối đa ${CMD_MAX_BYTES}) — chương trình dài hãy dùng "Gửi file .gcode có sẵn"`, "err");
      return;
    }
    const r = await sendCmd(cmd, null, true);
    if (r.ok) inp.value = "";
  }
  $("btnCmdSend").addEventListener("click", sendConsole);
  $("cmdInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); sendConsole(); } });
  document.querySelectorAll("[data-jog]").forEach((b) => {
    b.addEventListener("click", () => {
      const [dx, dy] = b.dataset.jog.split(",").map(Number);
      const step = +$("jogStep").value;
      const f = Math.round(Math.min(readOpt().travelFeed, 4800));
      // Cùng dạng với UI gốc trong esp32s3_plotter.ino: "G91 G1 X.. Y.. F..\nG90"
      const jx = (dx * step).toFixed(3), jy = (dy * step).toFixed(3);
      sendCmd(`G91 G1 X${jx} Y${jy} F${f}\nG90`, `Jog X${jx} Y${jy}`);
    });
  });

  /* ---------------- Khởi động ---------------- */
  writeOpt(C.DEFAULTS); // mặc định lấy từ core.js (đồng bộ firmware)
  loadOpt();
  const params = new URLSearchParams(location.search);
  if (params.get("mode")) writeOpt({ mode: params.get("mode") });
  syncControls();
  drawPreview();
  renderValidation();
  log("Sẵn sàng. Chọn ảnh đường nét để bắt đầu.");
  // ?img=duong/dan/anh.png — nạp ảnh mẫu khi chạy qua HTTP server (dùng cho demo/test)
  const demo = params.get("img");
  if (demo) {
    fetch(demo).then((r) => { if (!r.ok) throw new Error(r.status); return r.blob(); })
      .then((b) => loadBlob(b, demo.split("/").pop()))
      .catch((e) => log(`Không nạp được ${demo}: ${e.message}`, "err"));
  }
})();
