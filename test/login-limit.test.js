import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { LoginLimiter, MAX_LOGIN_BODY_BYTES, MAX_LOGIN_COUNTERS } from "../src/login-limit.js";
import { normalizeConfig } from "../src/config.js";
import { CRDTNode } from "../src/crdt.js";
import { startServer, shardMapFromHttp } from "../src/server.js";

const { hashPassword } = createRequire(import.meta.url)("../src/lib/crypto.cjs");
const password = "login-limit-test-password";
const storedPassword = await hashPassword(password);
const SECRET = "login-limit-cluster-test";
const request = (ip = "192.0.2.1", forwarded) => ({
  socket: { remoteAddress: ip }, headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
});

test("login limits default on, are configurable or disabled, and reject invalid configuration", () => {
  const config = normalizeConfig({}, null, {}, { requireNode: false });
  assert.deepEqual(config.auth.loginLimit, { windowMs: 60_000, perIp: 30, perAccount: 10 });
  assert.deepEqual(config.server.trustedProxies, []);
  const configured = normalizeConfig({ auth: { loginLimit: { windowMs: 2000, perIp: 5, perAccount: 3 } },
    server: { trustedProxies: ["127.0.0.1", "::1"] } }, null, {}, { requireNode: false });
  assert.deepEqual(configured.auth.loginLimit, { windowMs: 2000, perIp: 5, perAccount: 3 });
  assert.deepEqual(configured.server.trustedProxies, ["127.0.0.1", "::1"]);
  assert.equal(normalizeConfig({ auth: { loginLimit: false } }, null, {}, { requireNode: false }).auth.loginLimit, false);
  for (const loginLimit of [null, true, [], "off", { perIp: 0 }, { perAccount: -1 }, { windowMs: 0 }, { perIp: 1.5 }, { perIp: "10" }]) {
    assert.throws(() => normalizeConfig({ auth: { loginLimit } }, null, {}, { requireNode: false }), /auth.loginLimit/);
  }
  for (const trustedProxies of [null, "*", ["*"], ["localhost"], ["127.0.0.1/8"], [1]]) {
    assert.throws(() => normalizeConfig({ server: { trustedProxies } }, null, {}, { requireNode: false }), /server.trustedProxies/);
  }
});

test("IP counters share canonical addresses, ignore untrusted headers, and expire without extending blocks", () => {
  let now = 0;
  const limiter = new LoginLimiter({ perIp: 2 }, { now: () => now });
  limiter.ip(request("192.0.2.1", "198.51.100.1"));
  limiter.ip(request("::ffff:c000:201", "198.51.100.2"));
  assert.throws(() => limiter.ip(request("::ffff:192.0.2.1")), { status: 429, headers: { "retry-after": "60" } });
  assert.equal(limiter.entries.size, 1);
  now = 59_001;
  assert.throws(() => limiter.ip(request()), { status: 429, headers: { "retry-after": "1" } });
  now = 60_000;
  limiter.ip(request());
  assert.deepEqual([...limiter.entries.values()], [{ count: 1, expiresAt: 120_000 }]);
});

test("account counters are context-scoped, bounded keys with no passwords or usernames retained", () => {
  const limiter = new LoginLimiter({ perAccount: 1 });
  const username = "long-account-name".repeat(500);
  limiter.account("db", "users", username);
  assert.throws(() => limiter.account("db", "users", username), { status: 429 });
  limiter.account("db", "other", username);
  limiter.account("other", "users", username);
  limiter.account("db", "users", "other");
  assert.equal(limiter.entries.size, 4);
  for (const [key, entry] of limiter.entries) {
    assert.match(key, /^account:[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(Object.keys(entry).sort(), ["count", "expiresAt"]);
  }
});

test("a full shared table rejects new identities without evicting active counters and cleans in bounded steps", () => {
  let now = 0;
  const limiter = new LoginLimiter({ perAccount: 2 }, { now: () => now });
  limiter.ip(request());
  for (let i = 1; i < MAX_LOGIN_COUNTERS; i++) limiter.account("db", "users", String(i));
  assert.equal(limiter.entries.size, MAX_LOGIN_COUNTERS);
  assert.throws(() => limiter.account("db", "users", "new"), { status: 429 });
  assert.equal(limiter.entries.size, MAX_LOGIN_COUNTERS);
  limiter.account("db", "users", "1");
  assert.throws(() => limiter.account("db", "users", "1"), { status: 429 });
  now = 60_000;
  let checked = 0;
  const sweep = limiter.sweep;
  limiter.sweep = { next: () => { checked++; return sweep.next(); } };
  limiter.account("db", "users", "new");
  assert.ok(checked <= 8);
  assert.ok(limiter.entries.size >= MAX_LOGIN_COUNTERS - 8);
  for (let i = 0; i < MAX_LOGIN_COUNTERS / 2; i++) limiter.account("new", "users", String(i));
  assert.ok([...limiter.entries.values()].every((entry) => entry.expiresAt > now));
  assert.ok(limiter.entries.size < MAX_LOGIN_COUNTERS);
});

test("trusted proxy resolution walks right-to-left and stops at the first untrusted hop", () => {
  const limiter = new LoginLimiter({ perIp: 1 }, { trustedProxies: ["127.0.0.1", "10.0.0.2"] });
  limiter.ip(request("::ffff:127.0.0.1", "203.0.113.1, 192.0.2.1, 10.0.0.2"));
  assert.throws(() => limiter.ip(request("127.0.0.1", "203.0.113.2, 192.0.2.1, 10.0.0.2")), { status: 429 });
  limiter.ip(request("127.0.0.1", "192.0.2.2, 10.0.0.2"));
  limiter.ip(request("127.0.0.1", "2001:DB8:0:0:0:0:0:1"));
  assert.throws(() => limiter.ip(request("127.0.0.1", "2001:db8::1")), { status: 429 });
  assert.throws(() => limiter.ip(request("127.0.0.1", "not-an-ip")), { status: 400 });
  assert.throws(() => limiter.ip(request("127.0.0.1", ["192.0.2.3"])), { status: 400 });
});

test("disabled limits allocate no counters, and a fresh limiter starts with no persisted state", () => {
  const disabled = new LoginLimiter(false);
  for (let i = 0; i < 100; i++) { disabled.ip(request()); disabled.account("db", "users", "user"); }
  assert.equal(disabled.entries.size, 0);
  const previous = new LoginLimiter({ perAccount: 1 });
  previous.account("db", "users", "user");
  assert.throws(() => previous.account("db", "users", "user"), { status: 429 });
  new LoginLimiter({ perAccount: 1 }).account("db", "users", "user");
});

async function fixture(t, { count = 1, loginLimit = { perIp: 30, perAccount: 2 }, ...options } = {}) {
  const states = [];
  t.after(async () => {
    for (const state of states) {
      await state.migration.stop();
      await state.replication.stop();
      state.server.closeAllConnections();
      await new Promise((resolve) => state.server.close(resolve));
      state.node.db.dispose();
    }
  });
  for (let i = 0; i < count; i++) {
    const node = new CRDTNode({ id: `login-${i}`, writeMode: "primary" });
    node.insert("_global", "users", { _id: "admin", username: "admin", password: storedPassword, admin: true });
    const state = await startServer({ node, auth: { jwtSecret: SECRET, loginLimit }, clusterSecret: SECRET,
      bootstrapLogger: null, port: { host: "127.0.0.1", port: 0 }, ...options });
    state.url = node.url = `http://127.0.0.1:${state.port}`;
    state.replication.enabled = false;
    states.push(state);
  }
  return { ...states[0], states };
}

async function login(state, { database = "_global", collection = "users", username = "admin", suppliedPassword = password, headers = {}, body } = {}) {
  const response = await fetch(`${state.url}/api/${database}/${collection}/auth`, { method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body ?? JSON.stringify({ username, password: suppliedPassword }), signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

test("real successful logins keep their response, consume the budget, and do not revoke issued tokens", async (t) => {
  const state = await fixture(t);
  const first = await login(state);
  assert.equal(first.status, 200);
  assert.equal(first.body.user.username, "admin");
  assert.equal(first.body.user.password, undefined);
  assert.equal(typeof first.body.accessToken, "string");
  assert.equal((await login(state)).status, 200);
  const seq = state.node.seq;
  const blocked = await login(state);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.equal(blocked.body.error, "too many login attempts; retry later");
  assert.equal(state.node.seq, seq);
  const headers = { authorization: `Bearer ${first.body.accessToken}` };
  assert.equal((await fetch(state.url + "/api/databases", { headers })).status, 200);
  const renewed = await fetch(state.url + "/api/_global/users/renew", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: first.body.refreshToken }) });
  assert.equal(renewed.status, 200);
  await renewed.arrayBuffer();
});

test("IP throttling precedes body parsing and cannot be bypassed with forwarded headers", async (t) => {
  const state = await fixture(t, { loginLimit: { perIp: 1, perAccount: 10 } });
  let checks = 0;
  state.auth.loginFromUsers = async () => { checks++; return null; };
  assert.equal((await login(state, { username: "missing" })).status, 401);
  for (const headers of [{ "x-forwarded-for": "192.0.2.1" },
    { "x-objydb-forwarded": "1", "x-objydb-cluster-secret": "forged" }]) {
    assert.equal((await login(state, { headers, body: "invalid JSON" })).status, 429);
  }
  assert.equal(checks, 1);
});

test("account throttling spans IPs but keeps database and collection contexts independent", async (t) => {
  const state = await fixture(t, { trustedProxies: ["127.0.0.1"], loginLimit: { perIp: 5, perAccount: 1 } });
  let checks = 0;
  state.auth.loginFromUsers = async () => { checks++; return null; };
  assert.equal((await login(state, { headers: { "x-forwarded-for": "192.0.2.1" } })).status, 401);
  assert.equal((await login(state, { headers: { "x-forwarded-for": "192.0.2.2" } })).status, 429);
  assert.equal((await login(state, { database: "other", headers: { "x-forwarded-for": "192.0.2.2" } })).status, 401);
  assert.equal((await login(state, { collection: "other", headers: { "x-forwarded-for": "192.0.2.2" } })).status, 401);
  assert.equal(checks, 3);
});

test("parallel attempts reserve the account budget before asynchronous password verification", async (t) => {
  const state = await fixture(t, { loginLimit: { perIp: 100, perAccount: 1 } });
  let entered, release, checks = 0;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  state.auth.loginFromUsers = async () => { checks++; entered(); await gate; return null; };
  const pending = login(state);
  await started;
  const blocked = await Promise.all(Array.from({ length: 20 }, () => login(state)));
  assert.ok(blocked.every((result) => result.status === 429));
  assert.equal(checks, 1);
  const token = state.auth.issueTokenPair("_global", "users", state.node.get("_global", "users", "admin")).accessToken;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const created = await fetch(state.url + "/api/app/docs/object", { method: "POST", headers, body: JSON.stringify({ _id: "doc", value: 1 }) });
  assert.equal(created.status, 201);
  await created.arrayBuffer();
  const read = await fetch(state.url + "/api/app/docs/object/doc", { headers });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { _id: "doc", value: 1 });
  release();
  assert.equal((await pending).status, 401);
});

test("rejected requests close an unfinished body rather than leaving it waiting on the connection", async (t) => {
  const state = await fixture(t, { loginLimit: { perIp: 1 } });
  state.auth.loginFromUsers = async () => null;
  assert.equal((await login(state)).status, 401);
  const socket = connect(state.port, "127.0.0.1");
  t.after(() => socket.destroy());
  const response = await new Promise((resolve, reject) => {
    let text = "";
    socket.setTimeout(3000, () => reject(new Error("rate-limited connection stayed open")));
    socket.on("error", reject);
    socket.on("data", (chunk) => { text += chunk; });
    socket.on("end", () => resolve(text));
    socket.on("connect", () => socket.write("POST /api/_global/users/auth HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n"));
  });
  assert.match(response, /^HTTP\/1\.1 429 /);
  assert.match(response, /connection: close/i);
});

test("login bodies use the existing bounded reader, including UTF-8 bytes and stricter server limits", async (t) => {
  for (const maxJsonBytes of [undefined, 128]) {
    const state = await fixture(t, { maxJsonBytes });
    let checks = 0;
    state.auth.loginFromUsers = async () => { checks++; return null; };
    const body = JSON.stringify({ username: "é".repeat(MAX_LOGIN_BODY_BYTES / 2), password });
    const result = await login(state, { body });
    assert.equal(result.status, 413);
    assert.equal(result.body.maxBodyBytes, maxJsonBytes ?? MAX_LOGIN_BODY_BYTES);
    assert.equal(checks, 0);
  }
});

test("authenticated cluster forwarding consumes only the ingress budget in a sharded primary-mode cluster", async (t) => {
  const { states } = await fixture(t, { count: 3, loginLimit: { perIp: 1, perAccount: 1 } });
  const peers = states.map(({ node, url }) => ({ nodeId: node.id, url }));
  const map = { shards: { a: { peers: peers.slice(0, 2) }, b: { peers: peers.slice(2) } } };
  for (const { node } of states) node.replaceShardMap(shardMapFromHttp(map, node.id, { secret: SECRET }));
  const id = Array.from({ length: 100 }, (_, i) => `user-${i}`).find((id) => states[2].node.shardForObject("app", "users", id) === "b");
  assert.ok(id);
  states[2].node.insert("app", "users", { _id: id, username: "routed", password: storedPassword });
  for (const state of states) {
    assert.equal((await login(state, { database: "app", username: "routed" })).status, 200);
    assert.equal((await login(state, { database: "app", username: "routed" })).status, 429);
  }
});

test("explicitly disabled throttling and disabled authentication preserve existing login behavior", async (t) => {
  const state = await fixture(t, { loginLimit: false });
  state.auth.loginFromUsers = async () => null;
  for (let i = 0; i < 35; i++) assert.equal((await login(state)).status, 401);
  const disabled = await fixture(t, { auth: false });
  assert.notEqual((await login(disabled)).status, 429);
});
