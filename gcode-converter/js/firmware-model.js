/* ================================================================
   FirmwareModel — mô hình thời gian chạy G-code của firmware ESP32-S3
   ----------------------------------------------------------------
   Một module, hai nơi dùng:
     - web tĩnh (js/core.js, trình duyệt: window.FirmwareModel)
     - server Pixel2Plot (Node: require) — ước lượng thời gian từ G-code
   Không chứa hằng số máy: nhận FW từ nơi gọi. Server dựng FW từ
   machine-profile.json; core.js giữ bản sao FW, được kiểm bằng
   tools/check-firmware-profile.js.

   Mô phỏng đúng esp32s3_plotter.ino:
     - core 0 (gcodeTask/queueLine): bỏ dòng trống, ";" và "(", cắt comment ";"
     - core 1 (processGCode): G90/G91/G20/G21/G94 modal; F của G0 → rapidRate,
       F khác → feedRate; Z>0 → góc UP, Z≤0 → DOWN; tọa độ → bước bằng
       (long)(mm·steps/mm); moveTo() Bresenham + ramp, dừng hẳn cuối mỗi dòng
   ================================================================ */
(function (root) {
  "use strict";

  const arduinoConstrain = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  /**
   * String::toFloat() của arduino-esp32 = (float)atof(chuỗi) (WString.cpp). atof đọc tiền tố
   * dài nhất theo cú pháp strtod: số thập phân có mũ ("1e2" → 100), hex ("0x10" → 16, "0x1p3" → 8),
   * "inf"/"infinity", "nan"; không có số → 0.
   */
  function toFloatArduino(s) {
    const t = /^[ \t\n\v\f\r]*([-+]?)([\s\S]*)$/.exec(s);
    const sign = t[1] === "-" ? -1 : 1, r = t[2];
    let m;
    if (/^inf/i.test(r)) return sign * Infinity;
    if (/^nan/i.test(r)) return NaN;
    if ((m = /^0x([0-9a-f]*)(?:\.([0-9a-f]*))?/i.exec(r)) && (m[1] || m[2])) {
      const frac = m[2] || "";
      let v = parseInt((m[1] || "0") + frac, 16) / Math.pow(16, frac.length);
      const e = /^p([-+]?\d+)/i.exec(r.slice(m[0].length));
      if (e) v *= Math.pow(2, Number(e[1]));
      return sign * v;
    }
    m = /^(\d+\.?\d*|\.\d+)(e[-+]?\d+)?/i.exec(r);
    return m ? sign * parseFloat(m[0]) : 0;
  }

  /** hasParm của firmware: khóa ở đầu dòng hoặc ngay sau dấu cách/tab. */
  function fwHas(line, key) {
    for (let i = 0; i < line.length; i++) {
      if (line[i] === key && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) return true;
    }
    return false;
  }

  /** parseParm của firmware (giá trị sau khóa), không có khóa → NaN. */
  function fwParm(line, key) {
    for (let i = 0; i < line.length; i++) {
      if (line[i] === key && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t"))
        return toFloatArduino(line.substring(i + 1));
    }
    return NaN;
  }

  const f32 = Math.fround;

  /**
   * zValueToAngle() của firmware (esp32s3_plotter.ino), tính bằng float32 như C:
   *   Z_MAP_MODE 0: Z > 0 → Z_ANGLE_UP, Z ≤ 0 → Z_ANGLE_DOWN
   *   Z_MAP_MODE 1: t = constrain((Z − Z_LINEAR_MIN)/(Z_LINEAR_MAX − Z_LINEAR_MIN), 0, 1)
   *                 góc = (int)(Z_ANGLE_MIN + t·(Z_ANGLE_MAX − Z_ANGLE_MIN) + 0.5)
   * Hằng số lấy từ FW (zMapMode, zLinearMin/Max, zAngleMin/Max, zAngleUp/Down), là bản sao
   * của #define trong .ino được tools/check-firmware-profile.js kiểm.
   */
  function zValueToAngle(z, FW) {
    if (FW.zMapMode === 0) return f32(z) > 0 ? FW.zAngleUp : FW.zAngleDown;
    let t = f32(f32(f32(z) - f32(FW.zLinearMin)) / f32(f32(FW.zLinearMax) - f32(FW.zLinearMin)));
    t = arduinoConstrain(t, 0, 1);
    return Math.trunc(f32(f32(FW.zAngleMin + f32(t * (FW.zAngleMax - FW.zAngleMin))) + 0.5));
  }

  /**
   * Chuẩn hóa một dòng job ở core 0 trước khi đưa sang core 1 — CHỈ dùng cho
   * job MQTT (firmware esp32s3_mqtt). Firmware C++ phải làm đúng như hàm này
   * (và gọi chính zValueToAngle() của khối chuyển động).
   *  1. Dòng chỉ gồm G0/G1 + Z (+ F): tính góc bằng zValueToAngle(Z) như firmware.
   *     Góc = Z_ANGLE_UP → "PENUP", góc = Z_ANGLE_DOWN → "PENDOWN" (vd "G0 Z5" của server,
   *     "G0 Z1" của web tĩnh, "G1 Z0 F300"). executeLine chạy PENUP/PENDOWN bằng đúng
   *     zServoMoveTo + zServoWaitDone như dòng Z nên thời gian và zCurrentAngle không đổi,
   *     nhưng KHÔNG gọi moveTo(curX, curY): hết lệch 1 bước Y do posY/79·79 tính bằng
   *     float, và F trên dòng bút không còn ghi đè feedRate modal (G1 Z0 F300 → 5 mm/s).
   *  2. Dòng G0/G1 có Z nhưng không X, Y, I, J, mà không đổi được theo (1) (góc ra khác
   *     UP/DOWN, hoặc dòng có thêm từ khác như G90): KHÔNG đổi thành lệnh bút, chỉ bỏ F,
   *     và báo onWarn.
   *  3. feedRate và rapidRate của firmware là modal, chỉ đặt lúc khởi động và GIỮ QUA CÁC JOB.
   *     Để mỗi job chạy như trên máy vừa khởi động: CHỪNG NÀO job chưa tự đặt F,
   *       - dòng G0 không có F được thêm F = DEFAULT_RAPID_MM_S·60,
   *       - dòng G1/G2/G3 có tọa độ mà không có F được thêm F = DEFAULT_FEED_MM_S·60.
   *     Khi job đã tự đặt F (vd dòng "G0 F4800" của web tĩnh) thì tôn trọng F đó.
   *     Không dùng dòng "G0 F3000" đứng riêng để reset: processGCode vẫn gọi
   *     moveTo(curX, curY), và posY/79·79 tính bằng float có thể lệch 1 bước.
   * job: trạng thái theo job { rapidSet, feedSet }, tạo mới bằng newJobState() lúc bắt đầu
   *      mỗi job. Bỏ trống = coi như job chưa đặt F nào.
   * Dòng vào: đã trim và cắt comment như queueLine. Trả về dòng đã chuẩn hóa.
   * Tiến độ job vẫn tính theo byte của file GỐC, không theo dòng đã viết lại.
   */
  const newJobState = () => ({ rapidSet: false, feedSet: false });

  function normalizeJobLine(line, FW, onWarn, job) {
    job = job || newJobState();
    const U = line.toUpperCase();
    const words = U.split(/[ \t]+/).filter(Boolean);
    const cmd = words.find((w) => !/^G(20|21|90|91|94)$/.test(w));
    if (!cmd) return line;
    const isG0 = cmd === "G0" || cmd === "G00";
    const isG1 = cmd === "G1" || cmd === "G01";
    const isArc = /^G0?[23]$/.test(cmd);
    const has = (k) => fwHas(U, k);
    if (!isG0 && !isG1) {
      // processGCode: F trên mọi dòng không phải G0 ghi vào feedRate
      if (has("F")) job.feedSet = true;
      else if (isArc && !job.feedSet) {
        const withF = words.concat("F" + Math.round(FW.defaultFeedMmS * 60));
        if (withF.join(" ").length <= FW.maxLineLen) return withF.join(" ");
      }
      return line;
    }
    let out = words;
    if (has("Z") && !has("X") && !has("Y") && !has("I") && !has("J")) {
      const angle = zValueToAngle(fwParm(U, "Z"), FW);
      const onlyPen = words.every((w) => w === cmd || w[0] === "Z" || w[0] === "F");
      if (onlyPen && angle === FW.zAngleUp) return "PENUP";
      if (onlyPen && angle === FW.zAngleDown) return "PENDOWN";
      if (onWarn) onWarn(onlyPen
        ? `dòng Z ra góc servo ${angle}°, không phải nâng (${FW.zAngleUp}°) hay hạ (${FW.zAngleDown}°): giữ nguyên dòng: ${line}`
        : `dòng Z có thêm từ khác, không đổi thành lệnh bút: ${line}`);
      out = out.filter((w) => w[0] !== "F");
    }
    const hasF = out.some((w) => w[0] === "F");
    if (hasF) {
      if (isG0) job.rapidSet = true; else job.feedSet = true;
    } else {
      const moves = has("X") || has("Y");
      const def = isG0 ? (job.rapidSet ? null : FW.defaultRapidMmS) : (job.feedSet || !moves ? null : FW.defaultFeedMmS);
      if (def != null) {
        const withF = out.concat("F" + Math.round(def * 60));
        if (withF.join(" ").length <= FW.maxLineLen) out = withF;
        else if (onWarn) onWarn(`không thêm được F mặc định (vượt ${FW.maxLineLen} ký tự): ${line}`);
      }
    }
    return out === words ? line : out.join(" ");
  }

  /* ================================================================
     scanJob — jl_scanJob() của firmware/esp32s3_mqtt/job_logic.h, từng bước một (float32 như C).
     Firmware MQTT chạy khô cả file TRƯỚC FILE_OK và từ chối:
       1 G91_NOT_ALLOWED · 2 OUT_OF_BOUNDS · 3 BAD_NUMBER
     tools/check-job-logic.js so hàm này với bản C (g++) trên cùng các ca.
     area: { width, height } (mm) = WORK_AREA_*; startX/startY: vị trí hiện tại theo BƯỚC.
     ================================================================ */
  const SCAN = { OK: 0, G91: 1, OOB: 2, BAD_NUMBER: 3 };
  const SCAN_CODES = ["", "G91_NOT_ALLOWED", "OUT_OF_BOUNDS", "BAD_NUMBER"];
  const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;
  const EXEC_WORDS = new Set(["PENUP", "PENDOWN", "STATUS", "STOP", "HOLD", "RELEASE"]);
  const isTrim = (ch) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
  function arduinoTrim(s) {   // String::trim(): isspace() hai đầu
    let a = 0, b = s.length;
    while (a < b && isTrim(s[a])) a++;
    while (b > a && isTrim(s[b - 1])) b--;
    return s.slice(a, b);
  }
  function stripFirstParen(s) {   // processGCode: bỏ cặp "(...)" ĐẦU TIÊN
    const p1 = s.indexOf("("), p2 = s.indexOf(")");
    return p1 >= 0 && p2 > p1 ? s.slice(0, p1) + s.slice(p2 + 1) : s;
  }
  const splitWords = (s) => s.split(/[ \t]+/).filter(Boolean);
  /** jl_wordNumberOk: từ tham số (X Y Z I J F S P) phải là số thập phân thường và hữu hạn khi ép float */
  function wordNumberOk(w) {
    if (!"XYZIJFSP".includes(w[0])) return true;
    const v = w.slice(1);
    return PLAIN_NUMBER.test(v) && Number.isFinite(Math.fround(parseFloat(v)));
  }
  function lineNumbersOk(line) {
    const W = arduinoTrim(stripFirstParen(line.slice(0, 255).toUpperCase()));
    if (EXEC_WORDS.has(W)) return true;
    return splitWords(W).every(wordNumberOk);
  }

  function scanJob(text, FW, area, startX = 0, startY = 0) {
    if (!(FW.arcTolerance > 0)) throw new Error("scanJob cần FW.arcTolerance (ARC_TOLERANCE của firmware, machine-profile.json arcToleranceMm)");
    if (!(area && area.width > 0 && area.height > 0)) throw new Error("scanJob cần area { width, height } (WORK_AREA_* của firmware)");
    const f = Math.fround;
    const r = { err: SCAN.OK, code: "", lineNo: 0, x: 0, y: 0 };
    const st = newJobState();
    const spmX = f(FW.stepsPerMmX), spmY = f(FW.stepsPerMmY);
    const maxX = Math.trunc(f(f(area.width) * spmX)), maxY = Math.trunc(f(f(area.height) * spmY));
    const PI_F = f(3.14159265358979323846);
    let mm = true, px = startX, py = startY, ox = 0, oy = 0, lineNo = 0;
    const fail = (err) => { r.err = err; r.code = SCAN_CODES[err]; r.lineNo = lineNo; return r; };
    const oob = (sx, sy) => {
      const X = sx + ox, Y = sy + oy;
      if (X >= 0 && Y >= 0 && X <= maxX && Y <= maxY) return false;
      r.x = f(X) / spmX; r.y = f(Y) / spmY;
      return true;
    };
    const parm = (L, k) => (fwHas(L, k) ? f(fwParm(L, k)) : NaN);
    for (const raw of text.split("\n")) {
      // jl_nextLine: chép tối đa 255 byte, trim, bỏ dòng trống / ";" / "(", cắt ";", trim
      let line = arduinoTrim(raw.slice(0, 255));
      if (!line || line[0] === ";" || line[0] === "(") continue;
      const sc = line.indexOf(";");
      if (sc >= 0) line = line.slice(0, sc);
      line = arduinoTrim(line);
      if (!line) continue;
      lineNo++;
      if (!lineNumbersOk(line)) return fail(SCAN.BAD_NUMBER);
      let q = normalizeJobLine(line, FW, null, st);
      if (q === "PENUP" || q === "PENDOWN") continue;
      if (!lineNumbersOk(q)) return fail(SCAN.BAD_NUMBER);
      q = q.slice(0, FW.maxLineLen);                                   // queueLine
      let tmp = arduinoTrim(q).toUpperCase();
      const sc2 = tmp.indexOf(";");
      if (sc2 >= 0) tmp = tmp.slice(0, sc2);
      const words = [];
      for (const w of splitWords(arduinoTrim(stripFirstParen(tmp)))) {
        if (w === "G91") return fail(SCAN.G91);
        if (w === "G21") mm = true;
        if (w === "G20") mm = false;
        if (!/^G(20|21|90|91|94)$/.test(w)) words.push(w);
      }
      const L = words.join(" ");
      if (!L) continue;
      const isRapid = L.startsWith("G00") || L.startsWith("G0 ") || L === "G0";
      const fx = parm(L, "X"), fy = parm(L, "Y");
      const fi = fwHas(L, "I") ? parm(L, "I") : 0, fj = fwHas(L, "J") ? parm(L, "J") : 0;
      if ((fwHas(L, "X") && !Number.isFinite(fx)) || (fwHas(L, "Y") && !Number.isFinite(fy))
          || !Number.isFinite(fi) || !Number.isFinite(fj)) return fail(SCAN.BAD_NUMBER);
      const uf = mm ? 1 : f(25.4);
      const curX = f(f(px) / spmX), curY = f(f(py) / spmY);
      const tx = Number.isNaN(fx) ? curX : f(fx * uf);
      const ty = Number.isNaN(fy) ? curY : f(fy * uf);
      const g2 = L.startsWith("G02") || L.startsWith("G2 ") || L.startsWith("G2\t");
      const g3 = L.startsWith("G03") || L.startsWith("G3 ") || L.startsWith("G3\t");
      const g1 = L.startsWith("G01") || L.startsWith("G1 ") || L.startsWith("G1\t") || L === "G1";
      if (g2 || g3) {
        const cx = f(curX + fi), cy = f(curY + fj), rr = f(Math.sqrt(f(f(fi * fi) + f(fj * fj))));
        if (rr <= 0) continue;
        const a0 = f(Math.atan2(f(curY - cy), f(curX - cx))), a1 = f(Math.atan2(f(ty - cy), f(tx - cx)));
        let delta = f(a1 - a0);
        if (Math.abs(delta) < f(0.0001)) delta = g2 ? f(-2 * PI_F) : f(2 * PI_F);
        else { if (g2 && delta > 0) delta = f(delta - f(2 * PI_F)); if (g3 && delta < 0) delta = f(delta + f(2 * PI_F)); }
        const tol = Math.min(f(FW.arcTolerance), f(rr * 0.5));
        const dAng = f(2 * f(Math.acos(f(1 - f(tol / rr)))));
        const nSeg = Math.min(512, Math.max(4, Math.ceil(f(Math.abs(delta) / dAng))));
        for (let s = 1; s <= nSeg; s++) {
          const a = f(a0 + f(delta * f(s / nSeg)));
          const sx = Math.trunc(f(f(cx + f(rr * f(Math.cos(a)))) * spmX));
          const sy = Math.trunc(f(f(cy + f(rr * f(Math.sin(a)))) * spmY));
          if (oob(sx, sy)) return fail(SCAN.OOB);
          px = sx; py = sy;
        }
      } else if (g1 || isRapid) {
        const sx = Math.trunc(f(tx * spmX)), sy = Math.trunc(f(ty * spmY));
        if (oob(sx, sy)) return fail(SCAN.OOB);
        px = sx; py = sy;
      } else if (L.startsWith("G28")) {
        if (oob(0, 0)) return fail(SCAN.OOB);
        px = 0; py = 0;
      } else if (L.startsWith("G92")) {
        if (!Number.isNaN(fx)) { const nx = Math.trunc(f(f(fx * uf) * spmX)); ox += px - nx; px = nx; }
        if (!Number.isNaN(fy)) { const ny = Math.trunc(f(f(fy * uf) * spmY)); oy += py - ny; py = ny; }
      }
    }
    return r;
  }

  function create(FW) {
    /** Thời gian 1 lần đổi trạng thái bút: (|DOWN−UP| − 1)·slew + settle. */
    const PEN_MOVE_MS = (Math.abs(FW.zAngleDown - FW.zAngleUp) - 1) * FW.zSlewMsPerDeg + FW.zSettleMs;

    /**
     * Thời gian (µs) của moveTo() cho N bước trục chính:
     *   dMin = 1e6/(v·maxSPMM), dMax = 4·dMin
     *   accelSteps = constrain(v²/(2a)·maxSPMM, 1, N/2)
     *   ratio tuyến tính theo số bước, kẹp ≥ 0.15; mỗi bước = STEP_PULSE_US + d
     */
    const rampCache = new Map();
    function fwMoveTimeUs(N, spdMmS) {
      if (N <= 0) return 0;
      const spd = arduinoConstrain(spdMmS, 1, FW.maxSpeedMmS);
      const spmm = Math.max(FW.stepsPerMmX, FW.stepsPerMmY);
      const dMin = 1e6 / (spd * spmm), dMax = dMin * 4;
      const A = arduinoConstrain(Math.trunc((spd * spd) / (2 * FW.accelMmS2) * spmm), 1, Math.trunc(N / 2));
      const key = spd + "|" + A;
      let ramp = rampCache.get(key);
      if (ramp === undefined) {
        ramp = 0;
        for (let k = 1; k <= A; k++) ramp += Math.trunc(dMax - (dMax - dMin) * Math.max(0.15, k / A));
        rampCache.set(key, ramp);
      }
      return FW.dirSetupUs + N * FW.stepPulseUs + 2 * ramp + (N - 2 * A) * Math.trunc(dMin);
    }

    /**
     * Chạy "khô" G-code như firmware.
     * opt.lineOverheadMs : trễ mỗi dòng (core 0 → core 1)
     * opt.penTimeMs      : thời gian 1 lần đổi trạng thái bút (mặc định PEN_MOVE_MS)
     * opt.jobMode        : "http" (mặc định) — esp32s3_plotter: hết file tự chạy FW.endOfJob (G28)
     *                      "mqtt" — esp32s3_mqtt: chuẩn hóa dòng (normalizeJobLine),
     *                      KHÔNG tự chạy G28, nhưng luôn nâng bút ở cuối job
     */
    function estimateJob(text, opt) {
      opt = opt || {};
      const mqtt = opt.jobMode === "mqtt";
      const penTimeMs = opt.penTimeMs ?? PEN_MOVE_MS;
      const lineOverheadMs = opt.lineOverheadMs ?? 0;
      const st = {
        linesSent: 0, moveUs: 0, penMs: 0, commMs: 0, penChanges: 0, penDowns: 0,
        drawLen: 0, travelLen: 0, homeReturnLen: 0, segments: 0, warnings: [],
      };
      let abs = true, mm = true;
      let feed = FW.defaultFeedMmS, rapid = FW.defaultRapidMmS;
      const jobState = newJobState();
      let sx = 0, sy = 0; // vị trí theo bước (firmware khởi động ở 0,0)
      let angle = FW.zAngleUp;
      // zServoMoveTo kẹp góc vào [Z_ANGLE_MIN..Z_ANGLE_MAX]; servoTask: bước đầu chạy ngay,
      // mỗi độ sau chờ slew, tới đích thì settle. opt.penTimeMs (nếu có) áp cho cú UP↔DOWN đủ.
      const fullSwing = Math.abs(FW.zAngleDown - FW.zAngleUp);
      const setAngle = (a) => {
        a = arduinoConstrain(a, FW.zAngleMin ?? -Infinity, FW.zAngleMax ?? Infinity);
        if (a === angle) return;
        const d = Math.abs(a - angle);
        st.penMs += d === fullSwing ? penTimeMs : (d - 1) * FW.zSlewMsPerDeg + FW.zSettleMs;
        st.penChanges++;
        if (a === FW.zAngleDown) st.penDowns++;
        angle = a;
      };
      const run = (raw, isHomeReturn) => {
        let line = raw.trim();
        const sc = line.indexOf(";");
        if (sc >= 0) line = line.substring(0, sc).trim();
        if (!line || line[0] === "(") return;
        if (mqtt) line = normalizeJobLine(line, FW, (w) => st.warnings.push(w), jobState);
        st.linesSent++;
        st.commMs += lineOverheadMs;
        line = line.toUpperCase();
        // executeLine: PENUP/PENDOWN chỉ đổi góc servo, không qua processGCode/moveTo
        if (line === "PENUP") { setAngle(FW.zAngleUp); return; }
        if (line === "PENDOWN") { setAngle(FW.zAngleDown); return; }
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
        if (!isNaN(pz)) setAngle(zValueToAngle(pz, FW));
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
        } else if (line.startsWith("M30") || line.startsWith("M2 ") || line === "M2") {
          setAngle(FW.zAngleUp);
        }
      };
      for (const raw of text.split("\n")) run(raw, false);
      if (mqtt) setAngle(FW.zAngleUp);         // lưới an toàn: luôn nâng bút khi hết job
      else if (FW.endOfJob) run(FW.endOfJob, true); // esp32s3_plotter tự gửi G28 khi hết file
      st.timeSec = st.moveUs / 1e6 + st.penMs / 1000 + st.commMs / 1000;
      return st;
    }

    return {
      FW, PEN_MOVE_MS, fwMoveTimeUs, estimateJob,
      normalizeJobLine: (line, onWarn, job) => normalizeJobLine(line, FW, onWarn, job),
      newJobState,
      zValueToAngle: (z) => zValueToAngle(z, FW),
    };
  }

  const FirmwareModel = { create, fwParm, fwHas, toFloatArduino, arduinoConstrain, normalizeJobLine, newJobState, zValueToAngle, scanJob, SCAN };
  if (typeof module !== "undefined" && module.exports) module.exports = FirmwareModel;
  else root.FirmwareModel = FirmwareModel;
})(typeof self !== "undefined" ? self : this);
