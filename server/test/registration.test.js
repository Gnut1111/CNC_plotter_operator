const assert = require("node:assert/strict");
const { once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const express = require("express");
const test = require("node:test");

test("registration creates a regular account and respects the one-session rule", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pixel2plot-registration-test-"));
  const app = express();
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  process.env.DATA_DIR = directory;
  process.env.DEMO_MODE = "true";
  app.use(express.json());
  app.use("/api/auth", require("../src/auth").router);
  const { db } = require("../src/db");
  t.after(() => db.close());
  // Xóa thư mục SAU khi đóng CSDL: Windows không cho xóa file SQLite đang mở (EBUSY).
  t.after(() => rm(directory, { recursive: true, force: true }));

  function request(path, { body, cookie, headers, method = body ? "POST" : "GET" } = {}) {
    return fetch(origin + "/api/auth" + path, {
      redirect: "manual", method,
      headers: { ...(cookie && { Cookie: cookie }), ...(body && { "Content-Type": "application/json" }), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  const cookie = (response, name) => response.headers.getSetCookie().find((value) => value.startsWith(name + "=")).split(";")[0];

  const password = "fixture-local-password";
  assert.equal((await request("/register", { body: { username: "person", password: "weak" } })).status, 400);
  const local = await request("/register", { body: { username: "person", password, role: "admin" } });
  assert.equal(local.status, 201);
  const { user: localUser } = await local.json();
  const localCookie = cookie(local, "pixel2plot_session");
  assert.equal(localUser.role, "user");
  assert.equal((await request("/register", { body: { username: "PERSON", password } })).status, 409);
  assert.equal((await request("/login", { body: { username: "person", password } })).status, 409);

  assert.equal((await request("/me", { cookie: localCookie })).status, 200);
});
