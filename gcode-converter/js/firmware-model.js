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

  /** Hai giá trị Z duy nhất được đổi thành lệnh bút (khớp profile.penLiftMax và dòng hạ bút Z0). */
  const PEN_UP_Z = 5, PEN_DOWN_Z = 0;

  /**
   * Chuẩn hóa một dòng job ở core 0 trước khi đưa sang core 1 — CHỈ dùng cho
   * job MQTT (firmware esp32s3_mqtt). Firmware C++ phải làm đúng như hàm này.
   *  1. Dòng chỉ gồm G0/G1 + Z (+ F), Z đúng bằng 5 → "PENUP", Z đúng bằng 0 → "PENDOWN".
   *     executeLine chạy PENUP/PENDOWN bằng đúng zServoMoveTo + zServoWaitDone như
   *     đường "G1 Z0" (Z_MAP_MODE 0) nên thời gian và zCurrentAngle không đổi, nhưng
   *     KHÔNG gọi moveTo(curX, curY): hết lệch 1 bước Y do posY/79·79 tính bằng float,
   *     và F trên dòng bút không còn ghi đè feedRate modal (G1 Z0 F300 → 5 mm/s).
   *  2. Dòng G0/G1 có Z nhưng không X, Y, I, J, mà không đổi được theo (1) (giá trị Z
   *     khác, hoặc có thêm từ khác như G90): KHÔNG đổi thành lệnh bút, chỉ bỏ từ F,
   *     và báo onWarn — đừng đổi mù, một giá trị Z trung gian sẽ bị làm sai âm thầm.
   *  3. Dòng G0 không có F: thêm F = rapid mặc định, để rapidRate luôn đúng
   *     dù trước đó có lệnh "G0 F…" nào (rapidRate là modal, giữ qua các job).
   *     Không dùng dòng "G0 F3000" đứng riêng để reset: processGCode vẫn gọi
   *     moveTo(curX, curY), và posY/79·79 tính bằng float có thể lệch 1 bước.
   * Dòng vào: đã trim và cắt comment như queueLine. Trả về dòng đã chuẩn hóa.
   * Tiến độ job vẫn tính theo byte của file GỐC, không theo dòng đã viết lại.
   */
  function normalizeJobLine(line, FW, onWarn) {
    const U = line.toUpperCase();
    const words = U.split(/[ \t]+/).filter(Boolean);
    const cmd = words.find((w) => !/^G(20|21|90|91|94)$/.test(w));
    if (!cmd) return line;
    const isG0 = cmd === "G0" || cmd === "G00";
    const isG1 = cmd === "G1" || cmd === "G01";
    if (!isG0 && !isG1) return line;
    const has = (k) => !isNaN(fwParm(U, k));
    let out = words;
    if (has("Z") && !has("X") && !has("Y") && !has("I") && !has("J")) {
      const z = fwParm(U, "Z");
      const onlyPen = words.every((w) => w === cmd || w[0] === "Z" || w[0] === "F");
      if (onlyPen && z === PEN_UP_Z) return "PENUP";
      if (onlyPen && z === PEN_DOWN_Z) return "PENDOWN";
      if (onWarn) onWarn(`dòng Z không đổi thành lệnh bút (chỉ nhận đúng "G0/G1 Z${PEN_UP_Z}" hoặc "Z${PEN_DOWN_Z}"): ${line}`);
      out = out.filter((w) => w[0] !== "F");
    }
    if (isG0 && !out.some((w) => w[0] === "F")) {
      const withF = out.concat("F" + Math.round(FW.defaultRapidMmS * 60));
      if (withF.join(" ").length <= FW.maxLineLen) out = withF;
    }
    return out === words ? line : out.join(" ");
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
      let sx = 0, sy = 0; // vị trí theo bước (firmware khởi động ở 0,0)
      let angle = FW.zAngleUp;
      const setAngle = (a) => {
        if (a === angle) return;
        st.penMs += penTimeMs; st.penChanges++;
        if (a === FW.zAngleDown) st.penDowns++;
        angle = a;
      };
      const run = (raw, isHomeReturn) => {
        let line = raw.trim();
        const sc = line.indexOf(";");
        if (sc >= 0) line = line.substring(0, sc).trim();
        if (!line || line[0] === "(") return;
        if (mqtt) line = normalizeJobLine(line, FW, (w) => st.warnings.push(w));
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

    return { FW, PEN_MOVE_MS, fwMoveTimeUs, estimateJob, normalizeJobLine: (line, onWarn) => normalizeJobLine(line, FW, onWarn) };
  }

  const FirmwareModel = { create, fwParm, toFloatArduino, arduinoConstrain, normalizeJobLine, PEN_UP_Z, PEN_DOWN_Z };
  if (typeof module !== "undefined" && module.exports) module.exports = FirmwareModel;
  else root.FirmwareModel = FirmwareModel;
})(typeof self !== "undefined" ? self : this);
