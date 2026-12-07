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

async function freePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("PAUSE allowed while SENDING and READY, refused when QUEUED", { timeout: 20_000 }, async (t) => {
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
  async function jobStatus(session, id) {
    return (await (await api(`/jobs/${id}`, { session })).json()).job.status;
  }
  async function waitStatus(session, id, want) {
    for (let i = 0; i < 100; i++) {
      if (await jobStatus(session, id) === want) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`phiên ${id} không tới ${want} (đang ${await jobStatus(session, id)})`);
  }

  const user = await login("user", "user123");

  // Máy giả: chỉ ghi lệnh, không trả lời file → phiên đứng yên ở SENDING
  const machine = mqtt.connect(`mqtt://127.0.0.1:${mqttPort}`, {
    clientId: "cnc-01", username: "cnc-01", password: "cnc-01-token", reconnectPeriod: 0,
  });
  t.after(() => machine.end(true));
  await once(machine, "connect");
  const cmds = [];
  machine.on("message", (topic, buf) => { if (topic.endsWith("/cmd")) cmds.push(JSON.parse(buf)); });
  await machine.subscribeAsync(["cnc/cnc-01/cmd", "cnc/cnc-01/file"], { qos: 1 });
  const status = (msg) => machine.publishAsync("cnc/cnc-01/status", JSON.stringify(msg), { qos: 1 });
  async function waitCmd(pred, what) {
    for (let i = 0; i < 100; i++) {
      const c = cmds.find(pred);
      if (c) return c;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`không thấy lệnh ${what}; đã nhận ${JSON.stringify(cmds)}`);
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
  const enq = await api("/jobs", { session: user, body: { drawingId: drawing.id, machineId: "cnc-01" } });
  assert.equal(enq.status, 201);
  const { job } = await enq.json();
  assert.equal(job.status, "QUEUED");
  assert.equal((await api(`/jobs/${job.id}/pause`, { session: user, method: "POST" })).status, 409);

  await status({ state: "IDLE", jobId: null, event: "READY" });
  await waitStatus(user, job.id, "SENDING");
  await waitCmd((c) => c.cmd === "START_JOB" && c.jobId === job.id, "START_JOB");

  // SENDING: trước đây 409 "Chỉ tạm dừng được phiên đang vẽ"
  const p1 = await api(`/jobs/${job.id}/pause`, { session: user, method: "POST" });
  assert.equal(p1.status, 200, await p1.text());
  await waitCmd((c) => c.cmd === "PAUSE" && c.jobId === job.id, "PAUSE khi SENDING");

  // READY: firmware báo FILE_OK + JOB_READY rồi (do PAUSE) vào PAUSED
  cmds.length = 0;
  await status({ state: "RECEIVING", jobId: job.id, event: "FILE_OK" });
  await status({ state: "READY", jobId: job.id, event: "JOB_READY" });
  await waitStatus(user, job.id, "READY");
  const p2 = await api(`/jobs/${job.id}/pause`, { session: user, method: "POST" });
  assert.equal(p2.status, 200, await p2.text());
  await waitCmd((c) => c.cmd === "PAUSE" && c.jobId === job.id, "PAUSE khi READY");

  await status({ state: "PAUSED", jobId: job.id, progress: 0 });
  await waitStatus(user, job.id, "PAUSED");
  // Đang PAUSED thì PAUSE nữa là vô nghĩa → 409; RESUME được
  assert.equal((await api(`/jobs/${job.id}/pause`, { session: user, method: "POST" })).status, 409);
  assert.equal((await api(`/jobs/${job.id}/resume`, { session: user, method: "POST" })).status, 200);
  await waitCmd((c) => c.cmd === "RESUME" && c.jobId === job.id, "RESUME");
});
