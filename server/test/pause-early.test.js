// C3 (docs/mqtt-protocol.md §3): PAUSE được gửi khi phiên đang SENDING hoặc READY, không chỉ DRAWING.
// Firmware nhận PAUSE lúc đang nhận file thì nhận nốt, FILE_OK, rồi vào PAUSED; server phải cho gửi.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const net = require("node:net");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const mqtt = require("mqtt");
const WebSocket = require("ws");

async function freePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("Command confirmation, lost connection and inspection cover a job end to end", { timeout: 35_000 }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "pixel2plot-pause-test-"));
  const httpPort = await freePort();
  let mqttPort = await freePort();
  while (mqttPort === httpPort) mqttPort = await freePort();
  const proc = spawn(process.execPath, [join(__dirname, "../src/index.js")], {
    env: { ...process.env, DEMO_MODE: "true", DATA_DIR: dataDir, HTTP_PORT: httpPort, MQTT_PORT: mqttPort, HTTP_HOST: "127.0.0.1",
      MQTT_HOST: "127.0.0.1", MQTT_URL: `mqtt://127.0.0.1:${mqttPort}`, EMBEDDED_BROKER: "true" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      const exit = once(proc, "exit");
      proc.kill();
      await exit;
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    let output = "";
    proc.stdout.on("data", (buf) => {
      output += buf;
      if (output.includes("[http] ") && output.includes("server client connected")) resolve();
    });
    proc.stderr.on("data", (buf) => { output += buf; });
    proc.once("exit", (code) => reject(new Error(`Test server exited (${code}): ${output}`)));
  });

  const base = `http://127.0.0.1:${httpPort}`;
  function api(path, { session, body, method = body === undefined ? "GET" : "POST" } = {}) {
    const multipart = body instanceof FormData;
    return fetch(base + "/api" + path, {
      method, headers: {
        ...(session && { Cookie: session.cookie, "X-Session-Context": session.context }),
        ...(body !== undefined && !multipart && { "Content-Type": "application/json" }),
      }, body: multipart ? body : JSON.stringify(body),
    });
  }
  async function login(username, password) {
    const res = await api("/auth/login", { body: { username, password } });
    assert.equal(res.status, 200);
    return { ...(await res.json()), cookie: res.headers.get("set-cookie").split(";")[0] };
  }
  async function details(session, id) {
    return (await api(`/jobs/${id}`, { session })).json();
  }
  async function waitFor(check, what, timeout = 5000) {
    const until = Date.now() + timeout;
    do {
      const result = await check();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < until);
    assert.fail(`không thấy ${what}`);
  }
  async function waitStatus(session, id, want) {
    return waitFor(async () => {
      const { job } = await details(session, id);
      return job.status === want && job;
    }, `phiên ${id} ở trạng thái ${want}`);
  }
  const user = await login("user", "user123");
  const admin = await login("admin", "admin123");
  const ws = new WebSocket(`ws://127.0.0.1:${httpPort}/ws?context=${encodeURIComponent(user.context)}`, {
    headers: { Cookie: user.cookie, Origin: base },
  });
  t.after(() => ws.terminate());
  const pushed = [];
  ws.on("message", (data) => pushed.push(JSON.parse(data)));
  await waitFor(() => pushed.some((message) => message.type === "hello"), "kết nối WebSocket của người dùng");

  const cmds = [];
  let machine;
  async function connectMachine() {
    const next = mqtt.connect(`mqtt://127.0.0.1:${mqttPort}`, {
      clientId: "cnc-01", username: "cnc-01", password: "cnc-01-token", reconnectPeriod: 0,
    });
    t.after(() => next.end(true));
    await once(next, "connect");
    next.on("message", (topic, buf) => { if (topic.endsWith("/cmd")) cmds.push(JSON.parse(buf)); });
    await next.subscribeAsync(["cnc/cnc-01/cmd", "cnc/cnc-01/file"], { qos: 1 });
    machine = next;
  }
  await connectMachine();
  const status = (msg) => machine.publishAsync("cnc/cnc-01/status", JSON.stringify(msg), { qos: 1 });
  const waitCmd = (pred, what) => waitFor(() => cmds.find(pred), `lệnh ${what}`);
  function waitJobPush(id, pred, what, timeout) {
    return waitFor(() => pushed.some(({ type, data }) => type === "job.status" && data.id === id && pred(data)), what, timeout);
  }

  const image = await readFile(join(__dirname, "../../docs/samples/lineart.png"));
  const upload = new FormData();
  upload.append("image", new Blob([image], { type: "image/png" }), "sample.png");
  const preview = await api("/drawings/preview", { session: user, body: upload });
  assert.equal(preview.status, 200);
  upload.append("previewHash", (await preview.json()).previewHash);
  const saved = await api("/drawings", { session: user, body: upload });
  assert.equal(saved.status, 201);
  const { drawing } = await saved.json();

  // Máy chưa báo trạng thái → server coi là offline/chưa IDLE → phiên nằm QUEUED
  async function enqueue() {
    const res = await api("/jobs", { session: user, body: { drawingId: drawing.id, machineId: "cnc-01" } });
    assert.equal(res.status, 201);
    return (await res.json()).job;
  }
  const job = await enqueue();
  const action = (cmd, id = job.id) => api(`/jobs/${id}/${cmd}`, { session: user, method: "POST" });
  const inspect = () => api("/admin/machines/cnc-01/inspection", { session: admin, method: "POST" });
  assert.equal(job.status, "QUEUED");
  assert.equal((await action("pause")).status, 409);

  await status({ state: "IDLE", jobId: null, event: "READY" });
  await waitStatus(user, job.id, "SENDING");
  await waitCmd((c) => c.cmd === "START_JOB" && c.jobId === job.id, "START_JOB");

  // SENDING: trước đây 409 "Chỉ tạm dừng được phiên đang vẽ"
  const p1 = await action("pause");
  assert.equal(p1.status, 200);
  const pending = (await p1.json()).job;
  assert.equal(pending.status, "SENDING");
  assert.equal(pending.control_action, "PAUSE");
  assert.ok(pending.control_deadline);
  await waitCmd((c) => c.cmd === "PAUSE" && c.jobId === job.id, "PAUSE khi SENDING");
  await waitJobPush(job.id, (j) => j.status === "SENDING" && j.control_action === "PAUSE", "PAUSE đang chờ trên WebSocket");

  // READY: bấm lại khi lệnh đầu còn chờ không gửi thêm lệnh.
  await status({ state: "RECEIVING", jobId: job.id, event: "FILE_OK" });
  await status({ state: "READY", jobId: job.id, event: "JOB_READY" });
  await waitStatus(user, job.id, "READY");
  const p2 = await action("pause");
  assert.equal(p2.status, 200);
  assert.equal((await p2.json()).job.control_deadline, pending.control_deadline);
  await status({ state: "PAUSED", jobId: job.id + 999, progress: 0 });
  const wrongAck = await details(user, job.id);
  assert.equal(wrongAck.job.status, "READY");
  assert.ok(wrongAck.job.control_deadline);

  await status({ state: "PAUSED", jobId: job.id, progress: 0 });
  assert.equal((await waitStatus(user, job.id, "PAUSED")).control_deadline, null);
  assert.equal(cmds.filter((c) => c.cmd === "PAUSE").length, 1);
  assert.equal((await action("pause")).status, 409);
  assert.equal((await action("resume")).status, 200);
  await waitCmd((c) => c.cmd === "RESUME" && c.jobId === job.id, "RESUME");
  await status({ state: "PAUSED", jobId: job.id, event: "CMD_REJECTED", error: `RESUME jobId=${job.id}: NOT_PAUSED` });
  await waitJobPush(job.id, (j) => j.status === "PAUSED" && j.control_issue === "REJECTED", "RESUME bị từ chối");
  assert.equal((await action("resume")).status, 200);
  await status({ state: "DRAWING", jobId: job.id, progress: 25 });
  assert.equal((await waitStatus(user, job.id, "DRAWING")).control_action, null);

  // MQTT của máy rớt trước khi server nhận heartbeat timeout.
  await machine.endAsync();
  cmds.length = 0;
  const lost = await action("pause");
  assert.equal(lost.status, 200);
  assert.equal((await lost.json()).job.status, "DRAWING");
  await waitJobPush(job.id, (j) => j.status === "DRAWING" && j.control_issue === "TIMEOUT",
    "PAUSE hết thời gian xác nhận qua WebSocket", 15000);
  assert.equal((await details(user, job.id)).job.control_deadline, null);
  await connectMachine();
  await status({ state: "DRAWING", jobId: job.id, progress: 40, event: "RECONNECTED" });
  await waitJobPush(job.id, (j) => j.progress === 40 && j.control_issue === "TIMEOUT",
    "đồng bộ sau mất mạng vẫn giữ lệnh đã hết hạn");
  assert.equal(cmds.filter((c) => c.cmd === "PAUSE").length, 0);

  // Bản tin kết thúc đến sau khi máy offline vẫn đóng đúng phiên.
  await status({ state: "OFFLINE", event: "LWT" });
  await waitFor(async () => !(await details(user, job.id)).job.machine_online, "máy offline");
  await status({ state: "DRAWING", event: "JOB_DONE", jobId: job.id, progress: 100 });
  await status({ state: "IDLE", event: "RECONNECTED", jobId: null });
  const completed = await waitStatus(user, job.id, "COMPLETED");
  assert.equal(completed.control_issue, null);
  assert.equal(completed.needs_inspection, 0);
  assert.ok((await details(user, job.id)).events.some((e) => e.event === "CONTROL_TIMEOUT"));

  const incomplete = await enqueue();
  await waitStatus(user, incomplete.id, "SENDING");
  await status({ state: "IDLE", jobId: incomplete.id, event: "FILE_ERROR", error: "TIMEOUT" });
  const sendFailed = await waitStatus(user, incomplete.id, "FAILED");
  assert.equal(sendFailed.error, "Máy chưa nhận đủ bản vẽ. Hãy gửi lại khi máy sẵn sàng.");
  assert.ok((await details(user, incomplete.id)).events.some((e) => e.event === "FILE_ERROR" && e.detail === "TIMEOUT"));

  // Reset giữa phiên: phiên dở về hàng đợi (đứng trước phiên sau), chờ quản trị viên xác nhận rồi vẽ lại từ đầu.
  const interrupted = await enqueue();
  await waitStatus(user, interrupted.id, "SENDING");
  await status({ state: "DRAWING", jobId: interrupted.id, progress: 20 });
  await waitStatus(user, interrupted.id, "DRAWING");
  assert.equal((await inspect()).status, 409);
  const queued = await enqueue();
  await status({ state: "IDLE", jobId: null, event: "READY" });
  const requeued = await waitStatus(user, interrupted.id, "QUEUED");
  assert.equal(requeued.needs_inspection, 1);
  assert.equal(requeued.progress, 0);
  assert.ok((await details(user, interrupted.id)).events.some((e) => e.event === "JOB_REQUEUED"));
  assert.equal((await details(user, queued.id)).job.status, "QUEUED");
  assert.equal((await inspect()).status, 200);
  await waitStatus(user, interrupted.id, "SENDING");
  assert.equal((await details(user, queued.id)).job.status, "QUEUED");
  await waitFor(() => pushed.some(({ type, data }) => type === "job.restarted" && data.id === interrupted.id), "popup đã vẽ lại (job.restarted)");
  assert.ok(!pushed.some(({ type, data }) => type === "job.restarted" && data.id === queued.id));

  // Quản trị viên tắt máy giữa lúc vẽ: máy phải dừng ngay, phiên về hàng đợi, không bị coi là đã hủy.
  await status({ state: "DRAWING", jobId: interrupted.id, progress: 40 });
  await waitStatus(user, interrupted.id, "DRAWING");
  const cancelsBefore = cmds.filter((c) => c.cmd === "CANCEL" && c.jobId === interrupted.id).length;
  const stopOnCancel = (topic, buf) => {
    const c = topic.endsWith("/cmd") && JSON.parse(buf);
    if (c?.cmd !== "CANCEL" || c.jobId !== interrupted.id) return;
    status({ state: "IDLE", jobId: interrupted.id, progress: 40, event: "CANCELLED" })
      .then(() => status({ state: "IDLE", jobId: null })).catch(() => {});
  };
  machine.on("message", stopOnCancel);
  const disable = (enabled) => api("/admin/machines/cnc-01", { session: admin, method: "PATCH", body: { enabled } });
  assert.equal((await disable(false)).status, 200);
  machine.off("message", stopOnCancel);
  assert.ok(cmds.filter((c) => c.cmd === "CANCEL" && c.jobId === interrupted.id).length > cancelsBefore, "máy phải nhận CANCEL trước khi bị ngắt");
  let stopped = await waitStatus(user, interrupted.id, "QUEUED");
  assert.equal(stopped.progress, 0);
  assert.equal(stopped.needs_inspection, 1);
  await waitFor(() => pushed.some(({ type, data }) => type === "job.requeued" && data.id === interrupted.id), "popup vẽ lại (job.requeued)");
  assert.ok((await details(user, interrupted.id)).events.some((e) => e.event === "MACHINE_STOPPED"));

  // Lệnh hủy không tới máy (máy vẫn vẽ file cũ khi bật lại): server không nhận tiến độ, gửi CANCEL lại.
  assert.equal((await disable(true)).status, 200);
  await connectMachine();
  const cancelsAfter = cmds.filter((c) => c.cmd === "CANCEL" && c.jobId === interrupted.id).length;
  await status({ state: "DRAWING", jobId: interrupted.id, progress: 90 });
  await waitCmd((c) => c.cmd === "CANCEL" && c.jobId === interrupted.id
    && cmds.filter((x) => x.cmd === "CANCEL" && x.jobId === interrupted.id).length > cancelsAfter, "CANCEL khi máy vẽ tiếp phiên cũ");
  stopped = (await details(user, interrupted.id)).job;
  assert.equal(stopped.status, "QUEUED");
  assert.equal(stopped.progress, 0);
  assert.equal(stopped.needs_inspection, 1);
});
