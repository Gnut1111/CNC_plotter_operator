// machine-profile.json là nguồn duy nhất: kiểm bản sao trong firmware/web, ràng buộc giữa các trường,
// và mô hình thời gian dùng chung đọc F thật trong G-code.
const assert = require("node:assert/strict");
const test = require("node:test");
const { profile, rawProfile, validateGcode } = require("../src/machine-profile");
const { estimateGcode, FW, model } = require("../src/firmware-model");
const { check, parseDefines } = require("../../tools/check-firmware-profile");

test("mọi bản sao hằng số (firmware .ino, core.js) khớp machine-profile.json", () => {
  const { problems, checked } = check();
  assert.ok(checked.length >= 1, "không kiểm được file nào");
  assert.deepEqual(problems, []);
});

test("bộ kiểm phát hiện #define lệch", () => {
  const defs = parseDefines("#define MAX_SPEED_MM_S     81.0f   // sửa nhầm\n#define STEPS_PER_MM_Y 79.0f\n");
  assert.equal(defs.MAX_SPEED_MM_S, 81);
  assert.notEqual(defs.MAX_SPEED_MM_S, rawProfile.maxSpeedMmS);
  assert.equal(defs.STEPS_PER_MM_Y, rawProfile.stepsPerMm.y);
});

test("feed trong JSON vượt trần firmware kẹp (MAX_SPEED_MM_S × 60) bị báo lỗi", () => {
  for (const key of ["drawFeedMax", "rapidFeed"]) {
    const { problems } = check({ ...rawProfile, [key]: rawProfile.maxSpeedMmS * 60 + 1 });
    assert.ok(problems.some((p) => p.includes(key) && p.includes("vượt trần")), `${key}: ${problems.join("; ")}`);
  }
});

test("ràng buộc giữa các trường thông số", () => {
  assert.equal(profile.rapidFeed, profile.defaultRapidMmS * 60, "rapidFeed phải đúng bằng G0 mặc định của firmware");
  assert.ok(profile.drawFeedDefault <= profile.drawFeedMax);
  assert.ok(profile.defaultDrawingMm >= 1 && profile.defaultDrawingMm <= Math.min(profile.workArea.width, profile.workArea.height),
    "kích thước bản vẽ mặc định phải nằm trong vùng máy");
  const { DEFAULTS } = require("../src/converter");
  assert.equal(DEFAULTS.widthMm, profile.defaultDrawingMm, "mặc định không còn bằng cả vùng máy");
  assert.equal(DEFAULTS.heightMm, profile.defaultDrawingMm);
  assert.ok(profile.drawFeedMax <= profile.maxSpeedMmS * 60, "trần feed vẽ vượt tốc độ firmware cho phép");
  assert.ok(profile.controlledTravelMax <= profile.maxSpeedMmS * 60);
  const v = profile.drawFeedVerifiedMax;
  assert.ok(v === null || (v >= profile.minFeed && v <= profile.drawFeedMax), "drawFeedVerifiedMax ngoài dải");
  assert.equal(Math.round(profile.penTransitionSeconds * 1000), model.PEN_MOVE_MS, "thời gian bút: profile và mô hình lệch");
  assert.equal(FW.maxSpeedMmS, profile.maxSpeedMmS);
});

const job = (feed, lower = "G1 Z0 F300") => [
  "G21", "G90", "G0 Z5", "G0 X10 Y10", lower,
  ...Array.from({ length: 40 }, (_, i) => `G1 X${10 + (i + 1) * 5} Y${10 + (i % 2) * 5} F${feed}`),
  "G0 Z5", "G0 X0 Y0", "M2", "",
].join("\n");

test("ước lượng đọc F thật trong file, không dùng hằng số", () => {
  const slow = estimateGcode(job(600)), fast = estimateGcode(job(profile.drawFeedMax));
  // Đoạn ~5 mm: F cao không kịp đạt tốc độ (cần v²/2a mm để tăng tốc), nên chênh lệch nhỏ hơn tỉ lệ F.
  assert.ok(slow.moveSeconds > fast.moveSeconds * 1.5, `F600 ${slow.moveSeconds}s, F${profile.drawFeedMax} ${fast.moveSeconds}s`);
  assert.equal(validateGcode(job(600), profile.workArea), null);
});

test("F trên dòng hạ bút không ảnh hưởng thời gian (firmware MQTT bỏ F ở dòng chỉ có Z)", () => {
  assert.equal(estimateGcode(job(1800, "G1 Z0 F60")).seconds, estimateGcode(job(1800, "G1 Z0 F300")).seconds);
});

test("job MQTT không tự về gốc và tính đúng 2 lần đổi trạng thái bút cho 1 nét", () => {
  const st = model.estimateJob(job(1800), { jobMode: "mqtt" });
  assert.equal(st.penChanges, 2);
  assert.equal(st.homeReturnLen, 0);
  assert.equal(st.penDowns, 1);
});

test("migration: máy còn vùng mặc định cũ 120 × 80 được nâng lên vùng đo thật, chỉ một lần", async () => {
  const { spawnSync } = require("node:child_process");
  const { mkdtemp, rm } = require("node:fs/promises");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const dir = await mkdtemp(join(tmpdir(), "pixel2plot-migration-test-"));
  const run = (code) => {
    const r = spawnSync(process.execPath, ["-e", code], {
      cwd: join(__dirname, ".."), env: { ...process.env, DATA_DIR: dir, DEMO_MODE: "true" }, encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  try {
    // CSDL "cũ": hai máy, một máy giữ 120×80 mặc định, một máy quản trị viên đặt 100×60; chưa chạy migration.
    run(`const { db } = require("./src/db");
      db.prepare("UPDATE machines SET work_width = 120, work_height = 80 WHERE id = 'cnc-01'").run();
      db.prepare("UPDATE machines SET work_width = 100, work_height = 60 WHERE id = 'sim-01'").run();
      db.exec("PRAGMA user_version = 0"); db.close();`);
    const after = JSON.parse(run(`const { db } = require("./src/db");
      console.log(JSON.stringify(db.prepare("SELECT id, work_width w, work_height h FROM machines ORDER BY id").all())); db.close();`));
    assert.deepEqual(after, [
      { id: "cnc-01", w: profile.workArea.width, h: profile.workArea.height },
      { id: "sim-01", w: 100, h: 60 },
    ]);
    // Sau migration, quản trị viên chủ động đặt lại 120×80 thì được giữ.
    run(`const { db } = require("./src/db");
      db.prepare("UPDATE machines SET work_width = 120, work_height = 80 WHERE id = 'cnc-01'").run(); db.close();`);
    const kept = run(`const { db } = require("./src/db");
      const m = db.prepare("SELECT work_width w, work_height h FROM machines WHERE id = 'cnc-01'").get();
      console.log(m.w + "x" + m.h); db.close();`);
    assert.equal(kept, "120x80");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
