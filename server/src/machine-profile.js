// Thông số máy: đọc từ machine-profile.json ở gốc repo — NGUỒN DUY NHẤT.
// Không ghi số máy cứng trong file này. Firmware và web tĩnh giữ bản sao hằng số,
// tools/check-firmware-profile.js kiểm các bản sao đó khớp với JSON.
const fs = require("fs");
const path = require("path");

const PROFILE_PATH = path.resolve(__dirname, "..", "..", "machine-profile.json");
const raw = JSON.parse(fs.readFileSync(PROFILE_PATH, "utf8"));

const servo = Object.freeze({ ...raw.servo });
const profile = Object.freeze({
  workArea: Object.freeze({ ...raw.workArea }),
  defaultDrawingMm: raw.defaultDrawingMm, // cạnh bản vẽ mặc định; vùng vẽ là giới hạn máy, không phải khổ giấy
  stepsPerMm: Object.freeze({ ...raw.stepsPerMm }),
  maxSpeedMmS: raw.maxSpeedMmS,
  accelMmS2: raw.accelMmS2,
  defaultFeedMmS: raw.defaultFeedMmS,
  defaultRapidMmS: raw.defaultRapidMmS,
  stepPulseUs: raw.stepPulseUs,
  dirSetupUs: raw.dirSetupUs,
  minFeed: raw.minFeed,
  rapidFeed: raw.rapidFeed, // mm/phút — G0 không có F chạy defaultRapidMmS của firmware
  controlledTravelMax: raw.controlledTravelMax,
  drawFeedMax: raw.drawFeedMax,
  drawFeedDefault: raw.drawFeedDefault,
  drawFeedVerifiedMax: raw.drawFeedVerifiedMax,
  servo,
  penLiftMax: raw.penLiftMax,
  penLowerFeedMax: raw.penLowerFeedMax,
  penUp: `G0 Z${raw.penLiftMax}`,
  penDown: `G1 Z0 F${raw.penLowerFeedMax}`,
  // servoTask: bước đầu chạy ngay, mỗi bước sau chờ slew, tới đích thì settle
  penTransitionSeconds: ((Math.abs(servo.angleDown - servo.angleUp) - 1) * servo.slewMsPerDeg + servo.settleMs) / 1000,
  maxLineBytes: raw.maxLineBytes,
  jobMaxBytes: raw.jobMaxBytes,
  lineOverheadMs: raw.lineOverheadMs,
});

function limitArea(area = profile.workArea) {
  return {
    width: Math.max(1, Math.min(profile.workArea.width, area.width)),
    height: Math.max(1, Math.min(profile.workArea.height, area.height)),
  };
}

function machineArea(machine) {
  return limitArea({ width: machine.work_width, height: machine.work_height });
}

function areaError(area = profile.workArea) {
  return `Vùng máy tối đa ${area.width} × ${area.height} mm, mỗi cạnh tối thiểu 1 mm.`;
}

function validateGcode(gcode, area) {
  const lines = gcode.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith(";"));
  const [units, mode, lift, ...body] = lines;
  const liftZ = /^G0 Z(\d+(?:\.\d)?)$/.exec(lift);
  const home = /^(?:G0 X0 Y0|G1 X0 Y0 F\d+)$/;
  if (units !== "G21" || mode !== "G90" || !liftZ || +liftZ[1] < 0.1 || +liftZ[1] > profile.penLiftMax
    || body.pop() !== "M2" || !home.test(body.at(-1))) {
    return "G-code chưa theo cấu hình máy. Tạo lại đường vẽ từ ảnh gốc.";
  }
  if (Buffer.byteLength(gcode) > profile.jobMaxBytes) {
    return `Tệp G-code vượt bộ nhớ job của máy (${Math.floor(profile.jobMaxBytes / 1024)} KB).`;
  }
  let down = false, drew = false, positioned = false;
  for (const line of body) {
    const lower = /^G1 Z0 F(\d+)$/.exec(line);
    if (lower && +lower[1] >= profile.minFeed && +lower[1] <= profile.penLowerFeedMax && !down && positioned) {
      down = true;
      continue;
    }
    if (line === lift && down) {
      down = false;
      positioned = false;
      continue;
    }
    const move = /^G([01]) X(\d+(?:\.\d{1,3})?) Y(\d+(?:\.\d{1,3})?)(?: F(\d+))?$/.exec(line);
    const feedValid = move?.[1] === "1"
      && +move[4] >= profile.minFeed && +move[4] <= (down ? profile.drawFeedMax : profile.controlledTravelMax);
    const rapidValid = !down && move?.[1] === "0" && move[4] === undefined;
    if (!move || line.length > profile.maxLineBytes || (!feedValid && !rapidValid)) {
      return "Lệnh chuyển động không phù hợp cấu hình máy. Tạo lại đường vẽ.";
    }
    if (Number(move[2]) > area.width || Number(move[3]) > area.height) {
      return `Bản vẽ vượt vùng máy ${area.width} × ${area.height} mm. Chọn lại máy và tạo lại đường vẽ.`;
    }
    if (down) drew = true;
    else positioned = true;
  }
  return !down && drew ? null : "G-code chưa kết thúc nét an toàn hoặc không có nét vẽ.";
}

module.exports = { profile, limitArea, machineArea, areaError, validateGcode, PROFILE_PATH, rawProfile: raw };
