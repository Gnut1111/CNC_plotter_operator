// Job Dispatcher + Job Control
// - Hàng đợi FIFO cho từng máy (bảng jobs, status = QUEUED, sắp theo id)
// - Truyền file G-code qua MQTT theo gói có CRC32
// - Xử lý pause / resume / cancel theo trạng thái hiện tại của phiên
const fs = require("fs");
const zlib = require("zlib");
const config = require("./config");
const { db } = require("./db");
const { client, topics } = require("./mqttClient");
const realtime = require("./realtime");
const { machineArea, validateGcode } = require("./machine-profile");

const ACTIVE = ["SENDING", "READY", "DRAWING", "PAUSED"];
const FINAL = ["COMPLETED", "CANCELLED", "FAILED"];
const { withEta } = require("./eta");
const PAUSABLE = ["SENDING", "READY", "DRAWING"];
const CONTROL_TARGET = { PAUSE: "PAUSED", RESUME: "DRAWING" };
const cancelAttempts = new Map();
const transferStarted = new Map();

function getJob(id) {
  return withEta(db.prepare(`
    SELECT j.*, d.name AS drawing_name, u.username, m.name AS machine_name,
      m.online AS machine_online, m.state AS machine_state, m.needs_inspection,
      d.gcode_path AS _gcode_path,
      CASE WHEN json_valid(d.stats) THEN json_extract(d.stats, '$.seconds') END AS total_seconds,
      (SELECT COUNT(*) FROM jobs q WHERE q.machine_id = j.machine_id AND q.id < j.id
        AND q.status IN ('QUEUED','SENDING','READY','DRAWING','PAUSED')) AS ahead
    FROM jobs j JOIN drawings d ON d.id = j.drawing_id
    JOIN users u ON u.id = j.user_id JOIN machines m ON m.id = j.machine_id
    WHERE j.id = ?`).get(id));
}

function logEvent(jobId, event, detail = null) {
  db.prepare("INSERT INTO job_events (job_id, event, detail) VALUES (?, ?, ?)").run(jobId, event, detail);
}

function emitQueueChanged(machineId) {
  const { queued } = db.prepare("SELECT COUNT(*) AS queued FROM jobs WHERE machine_id = ? AND status = 'QUEUED'").get(machineId);
  realtime.emit("queue.changed", { machineId, queued });
}

/** Cập nhật trạng thái phiên + ghi lịch sử + đẩy sự kiện realtime */
function setJob(jobId, fields, event, detail = fields.error || null) {
  if (FINAL.includes(fields.status)) {
    Object.assign(fields, clearedControl(), { finished_at: new Date().toISOString(), cancel_requested: 0 });
    transferStarted.delete(jobId);
    cancelAttempts.delete(jobId);
  }
  if (fields.status === "DRAWING") {
    const j = db.prepare("SELECT started_at FROM jobs WHERE id = ?").get(jobId);
    if (!j.started_at) fields.started_at = new Date().toISOString();
  }
  const updateKeys = Object.keys(fields);
  db.prepare(`UPDATE jobs SET ${updateKeys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
    .run(...updateKeys.map((k) => fields[k]), jobId);
  if (event) logEvent(jobId, event, detail);
  const job = getJob(jobId);
  realtime.emit("job.status", job, job.user_id);
  if (job.status === "COMPLETED") realtime.emit("job.completed", job, job.user_id);
  if (job.status === "FAILED") realtime.emit("job.failed", job, job.user_id);
  if (job.status === "SENDING" || FINAL.includes(job.status)) emitQueueChanged(job.machine_id);
  return job;
}

function clearedControl() {
  return { control_action: null, control_deadline: null, control_issue: null };
}

function markControlIssue(job, issue, detail = null) {
  return setJob(job.id, { control_deadline: null, control_issue: issue }, `CONTROL_${issue}`, detail ?? job.control_action);
}

function expireControls(now = Date.now()) {
  const expired = db.prepare("SELECT id, control_action FROM jobs WHERE control_deadline <= ?").all(now);
  for (const job of expired) markControlIssue(job, "TIMEOUT");
}

function activeJob(machineId) {
  return db.prepare(`SELECT * FROM jobs WHERE machine_id = ? AND status IN (${ACTIVE.map(() => "?").join(",")})
    ORDER BY id LIMIT 1`).get(machineId, ...ACTIVE);
}

function publish(topic, payload) {
  return client.publishAsync(topic, JSON.stringify(payload), { qos: 1 });
}

/** Tạo phiên mới và đưa vào hàng đợi của máy */
function enqueue({ drawingId, machineId, userId, requestKey }) {
  const r = db.prepare("INSERT INTO jobs (drawing_id, machine_id, user_id, request_key) VALUES (?, ?, ?, ?)")
    .run(drawingId, machineId, userId, requestKey);
  const jobId = Number(r.lastInsertRowid);
  logEvent(jobId, "QUEUED");
  const job = getJob(jobId);
  realtime.emit("job.status", job, userId);
  emitQueueChanged(machineId);
  tryDispatch(machineId);
  return getJob(jobId);
}

/** Nếu máy rảnh và trực tuyến → lấy phiên QUEUED cũ nhất và gửi xuống */
async function tryDispatch(machineId) {
  const m = db.prepare("SELECT * FROM machines WHERE id = ?").get(machineId);
  if (!client.connected || !m || !m.online || !m.enabled || m.needs_inspection || m.state !== "IDLE") return;
  if (activeJob(machineId)) return;
  const oldest = db.prepare(`SELECT j.id, d.gcode_path FROM jobs j JOIN drawings d ON d.id = j.drawing_id
    WHERE j.machine_id = ? AND j.status = 'QUEUED' ORDER BY j.id LIMIT 1`);
  const area = machineArea(m);
  let next, data;
  while ((next = oldest.get(machineId))) {
    try {
      data = fs.readFileSync(next.gcode_path);
      const error = validateGcode(data.toString("utf8"), area);
      if (!error) break;
      setJob(next.id, { status: "FAILED", error }, "MACHINE_PROFILE_MISMATCH");
    } catch (error) {
      setJob(next.id, { status: "FAILED", error: "Không đọc được tệp G-code của phiên." }, "FILE_READ_ERROR");
    }
  }
  if (!next) return;
  const size = config.transfer.chunkSize;
  const total = Math.ceil(data.length / size);
  transferStarted.set(next.id, Date.now());
  const sent = setJob(next.id, { status: "SENDING", progress: 0 }, "SENDING");
  if (db.prepare("SELECT 1 FROM job_events WHERE job_id = ? AND event = 'JOB_REQUEUED' LIMIT 1").get(next.id)) {
    realtime.emit("job.restarted", sent, sent.user_id);
  }

  try {
    await publish(topics.cmd(machineId), {
      cmd: "START_JOB", jobId: next.id, size: data.length, chunks: total, crc32: zlib.crc32(data),
    });
    for (let seq = 0; seq < total; seq++) {
      if (!transferStarted.has(next.id)) return;
      const chunk = data.subarray(seq * size, (seq + 1) * size);
      await publish(topics.file(machineId), {
        jobId: next.id, seq, total, crc32: zlib.crc32(chunk), data: chunk.toString("base64"),
      });
    }
    logEvent(next.id, "FILE_SENT", `${total} chunks, ${data.length} bytes`);
  } catch (e) {
    // A broker error does not prove that the ESP discarded the file.
    logEvent(next.id, "SEND_ERROR", e.message);
  }
}

function requestMachineCancel(job) {
  const last = cancelAttempts.get(job.id);
  if (last !== undefined && Date.now() - last < config.heartbeat.intervalMs) return;
  cancelAttempts.set(job.id, Date.now());
  publish(topics.cmd(job.machine_id), { cmd: "CANCEL", jobId: job.id })
    .catch((error) => logEvent(job.id, "CANCEL_SEND_ERROR", error.message));
}

/** Gọi từ Status Service khi nhận bản tin trạng thái có gắn jobId/event */
function onMachineEvent(machineId, msg) {
  const jobId = Number(msg.jobId);
  const job = jobId ? db.prepare("SELECT * FROM jobs WHERE id = ? AND machine_id = ?").get(jobId, machineId) : null;

  if (job?.status === "QUEUED") {
    // Phiên đã bị đưa về hàng đợi (máy bị tắt/gián đoạn) nhưng máy vẫn đang chạy file cũ:
    // bỏ qua tiến độ, bắt máy dừng. Phiên sẽ vẽ lại từ đầu sau khi xác nhận kiểm tra máy.
    if (msg.event === "CANCELLED") logEvent(jobId, "MACHINE_STOPPED");
    else if (["RECEIVING", "READY", "DRAWING", "PAUSED"].includes(msg.state)) requestMachineCancel(job);
  } else if (job && !FINAL.includes(job.status)) {
    switch (msg.event) {
      case "FILE_OK": logEvent(jobId, "FILE_OK"); break;
      case "FILE_ERROR": {
        const code = msg.error || "CRC";
        const incomplete = code === "TIMEOUT" || code.startsWith("MISSING_CHUNK ");
        const error = incomplete
          ? "Máy chưa nhận đủ bản vẽ. Hãy gửi lại khi máy sẵn sàng."
          : `Máy báo lỗi file: ${code}`;
        setJob(jobId, { status: "FAILED", error }, "FILE_ERROR", incomplete ? code : error);
        break;
      }
      case "JOB_READY": setJob(jobId, { status: "READY" }, "JOB_READY"); break;
      case "JOB_DONE": setJob(jobId, { status: "COMPLETED", progress: 100 }, "JOB_DONE"); break;
      case "CANCELLED": setJob(jobId, { status: "CANCELLED" }, "CANCELLED"); break;
      case "ERROR": setJob(jobId, { status: "FAILED", error: msg.error || "Lỗi máy" }, "ERROR"); break;
      default:
        if (msg.event === "CMD_REJECTED" && job.control_deadline !== null
            && msg.error?.startsWith(`${job.control_action} jobId=${jobId}: `)) {
          markControlIssue(job, "REJECTED", msg.error);
        } else if (job.control_action && msg.state === CONTROL_TARGET[job.control_action]) {
          setJob(jobId, {
            ...clearedControl(), status: msg.state, progress: msg.progress ?? job.progress,
          }, `${job.control_action}_CONFIRMED`);
        } else if (msg.state === "DRAWING" && (job.status !== "DRAWING" || msg.progress !== job.progress)) {
          setJob(jobId, { status: "DRAWING", progress: Number(msg.progress) || 0 }, job.status !== "DRAWING" ? "DRAWING" : null);
        } else if (msg.state === "PAUSED" && job.status !== "PAUSED") {
          setJob(jobId, { status: "PAUSED", progress: Number(msg.progress) || job.progress }, "PAUSED");
        }
    }
  }
  const active = activeJob(machineId);
  if (active && jobId === active.id && active.cancel_requested) requestMachineCancel(active);
  if (msg.state !== "IDLE") return;
  if (active) {
    if (msg.jobId !== null) return;
    const sending = active.status === "SENDING";
    const started = transferStarted.get(active.id) ?? Date.parse(active.created_at + "Z");
    if (sending && msg.event !== "READY" && msg.event !== "RECONNECTED"
        && Date.now() - started < config.transfer.fileAckTimeoutMs) return;
    // Explicit empty device state after the previous job was active.
    interruptActive(machineId);
    return;
  }
  tryDispatch(machineId);
}

/** Phiên bị gián đoạn giữa chừng (mất điện, tắt máy): đưa về hàng đợi để vẽ lại từ đầu sau khi người tại máy kiểm tra giấy. */
function interruptActive(machineId) {
  const job = activeJob(machineId);
  if (!job) return;
  db.prepare("UPDATE machines SET needs_inspection = 1 WHERE id = ?").run(machineId);
  transferStarted.delete(job.id);
  cancelAttempts.delete(job.id);
  if (job.cancel_requested) return setJob(job.id, { status: "CANCELLED" }, "CANCELLED");
  setJob(job.id, {
    status: "QUEUED", progress: 0, started_at: null, error: null, ...clearedControl(),
  }, "JOB_REQUEUED", "Bị gián đoạn giữa phiên, sẽ vẽ lại từ đầu sau khi kiểm tra giấy");
  emitQueueChanged(machineId);
  realtime.emit("job.requeued", getJob(job.id), job.user_id);
}

/** Tắt máy giữa phiên: gửi CANCEL, đợi máy dừng (tối đa waitMs), rồi đưa phiên về hàng đợi. */
async function stopAndRequeue(machineId, waitMs = 2000) {
  const job = activeJob(machineId);
  if (!job) return;
  const m = db.prepare("SELECT online FROM machines WHERE id = ?").get(machineId);
  interruptActive(machineId);
  if (!m?.online || !client.connected) return;
  const requeued = db.prepare("SELECT * FROM jobs WHERE id = ?").get(job.id);
  if (requeued.status !== "QUEUED") return;
  requestMachineCancel(requeued);
  const busy = db.prepare("SELECT state FROM machines WHERE id = ?");
  const until = Date.now() + waitMs;
  while (Date.now() < until && !["IDLE", "OFFLINE", "ERROR"].includes(busy.get(machineId)?.state)) {
    await new Promise((r) => setTimeout(r, 100));
  }
}

function onMachineOffline(machineId) {
  // Kết nối mới thì gửi lại CANCEL ngay được (cả phiên đang chạy lẫn phiên đã về hàng đợi).
  for (const { id } of db.prepare(`SELECT id FROM jobs WHERE machine_id = ? AND status IN ('QUEUED', ${ACTIVE.map(() => "?").join(",")})`).all(machineId, ...ACTIVE)) {
    cancelAttempts.delete(id);
  }
}

// ---------------- Job Control ----------------
async function control(jobId, action) {
  const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId);
  if (!job) throw httpError(404, "Không tìm thấy phiên");
  const m = db.prepare("SELECT * FROM machines WHERE id = ?").get(job.machine_id);

  if (action === "cancel") {
    if (FINAL.includes(job.status)) throw httpError(409, `Phiên đã ${job.status}`);
    if (job.status === "QUEUED") return setJob(jobId, { status: "CANCELLED" }, "CANCELLED_IN_QUEUE");
    if (!job.cancel_requested) setJob(jobId, { ...clearedControl(), cancel_requested: 1 }, "CANCEL_REQUESTED");
    if (m.online) requestMachineCancel(job);
    return getJob(jobId);
  }
  if (job.cancel_requested) throw httpError(409, "Đang chờ máy xác nhận dừng");
  if (!m.online || !client.connected) throw httpError(409, "Máy đang mất kết nối");
  if (action !== "pause" && action !== "resume") throw httpError(400, "Hành động không hợp lệ");
  const cmd = action.toUpperCase();
  if (job.control_deadline > Date.now()) {
    if (job.control_action === cmd) return getJob(jobId);
    throw httpError(409, "Đang chờ máy xác nhận lệnh trước");
  }
  // C3: PAUSE trong lúc nhận tệp được áp dụng sau khi ESP32 kiểm tra xong tệp.
  if (action === "pause" && !PAUSABLE.includes(job.status)) {
    throw httpError(409, "Chỉ tạm dừng được phiên đang gửi, sẵn sàng hoặc đang vẽ");
  }
  if (action === "resume" && job.status !== "PAUSED") throw httpError(409, "Chỉ tiếp tục được phiên đang tạm dừng");
  const deadline = Date.now() + config.controlAckTimeoutMs;
  const pending = setJob(jobId, {
    control_action: cmd, control_deadline: deadline, control_issue: null,
  }, `CMD_${cmd}`);
  // QoS 0 with offline queueing disabled. A stale RESUME must not be replayed by MQTT.
  client.publishAsync(topics.cmd(job.machine_id), JSON.stringify({ cmd, jobId }), { qos: 0 }).catch((error) => {
    const current = getJob(jobId);
    if (current?.control_deadline === deadline && current.control_action === cmd) {
      markControlIssue(current, "SEND_ERROR", error.message);
    }
  });
  return pending;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

module.exports = { enqueue, tryDispatch, onMachineEvent, onMachineOffline, interruptActive, stopAndRequeue, control, getJob, publish, expireControls };
