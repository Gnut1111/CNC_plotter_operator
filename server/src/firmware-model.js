// Ước lượng thời gian vẽ TỪ G-CODE bằng chính mô hình firmware của web tĩnh
// (gcode-converter/js/firmware-model.js) — một mô hình duy nhất cho cả hai nơi.
// Hằng số máy lấy từ machine-profile.json, không lấy từ core.js.
const fs = require("fs");
const path = require("path");
const { profile } = require("./machine-profile");

// Module nằm ở <repo>/gcode-converter/js (nhập bằng git subtree).
const CANDIDATES = [
  process.env.FIRMWARE_MODEL_PATH,
  path.resolve(__dirname, "..", "..", "gcode-converter", "js", "firmware-model.js"),
].filter(Boolean);
const MODEL_PATH = CANDIDATES.find((p) => fs.existsSync(p));
if (!MODEL_PATH) throw new Error(`Không tìm thấy firmware-model.js. Đã thử: ${CANDIDATES.join(", ")}`);
const FirmwareModel = require(MODEL_PATH);

/** FW theo đúng tên trường mà firmware-model.js dùng, dựng từ machine-profile.json */
const FW = Object.freeze({
  stepsPerMmX: profile.stepsPerMm.x,
  stepsPerMmY: profile.stepsPerMm.y,
  maxSpeedMmS: profile.maxSpeedMmS,
  accelMmS2: profile.accelMmS2,
  stepPulseUs: profile.stepPulseUs,
  dirSetupUs: profile.dirSetupUs,
  defaultFeedMmS: profile.defaultFeedMmS,
  defaultRapidMmS: profile.defaultRapidMmS,
  zAngleUp: profile.servo.angleUp,
  zAngleDown: profile.servo.angleDown,
  zSlewMsPerDeg: profile.servo.slewMsPerDeg,
  zSettleMs: profile.servo.settleMs,
  zAngleMin: profile.servo.angleMin,
  zAngleMax: profile.servo.angleMax,
  zMapMode: profile.servo.zMapMode,
  zLinearMin: profile.servo.zLinearMin,
  zLinearMax: profile.servo.zLinearMax,
  maxLineLen: profile.maxLineBytes,
  endOfJob: null, // firmware MQTT không tự chạy G28
});

const model = FirmwareModel.create(FW);

/**
 * Thời gian chạy file G-code trên firmware MQTT (giây và thành phần).
 * Đọc F thật trong file; không dùng hằng số feed.
 */
function estimateGcode(gcode) {
  const st = model.estimateJob(gcode, { jobMode: "mqtt", lineOverheadMs: profile.lineOverheadMs });
  return {
    seconds: Math.round(st.timeSec),
    minutes: Math.round(st.timeSec / 6) / 10,
    moveSeconds: Math.round(st.moveUs / 1e5) / 10,
    penSeconds: Math.round(st.penMs / 100) / 10,
    drawLengthMm: Math.round(st.drawLen),
    travelMm: Math.round(st.travelLen),
    penDowns: st.penDowns,
  };
}

module.exports = { FW, model, estimateGcode, MODEL_PATH, FirmwareModel };
