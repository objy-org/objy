import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import * as http from "../src/http-router.js";
import { startRestoreStatusServer, startServer } from "../src/server.js";

async function isolatedServer(t, mode) {
  const code = `
    import { startRestoreStatusServer, startServer } from './src/server.js';
    import { json } from './src/http-router.js';
    const mode = process.argv[1];
    let snapshots = 0;
    const options = { port: { host: '127.0.0.1', port: 0 } };
    const state = mode.startsWith('restore')
      ? await startRestoreStatusServer({ ...options, restoreStatus: { snapshot() {
          if (mode === 'restore-error' && snapshots++ === 0) throw new Error('status failed');
          return { status: 'restoring' };
        } } })
      : await startServer({ ...options, auth: false, environment: {}, bootstrapLogger: null,
          cors: { origins: ['http://client.test'] }, interfaces: [(router) => {
            router.get('/echo/:id', (req, res) => json(res, 200, { id: req.params.id, q: req.query.get('q') }));
            router.get('/fail-sync', () => { throw new Error('sync failed'); });
            router.get('/fail-async', async () => { await Promise.resolve(); throw new Error('async failed'); });
            router.get('/fail-uri', () => { throw new URIError('handler failed'); });
            router.get('/fail-partial', async (_req, res) => {
              res.writeHead(200, { 'content-type': 'text/plain' });
              res.write('started');
              await new Promise((resolve) => setImmediate(resolve));
              throw new Error('stream failed');
            });
            router.get('/fail-ended', async (_req, res) => {
              res.end('finished');
              await Promise.resolve();
              throw new Error('late failure');
            });
            router.get('/fail-disconnected', async (_req, res) => {
              const closed = new Promise((resolve) => res.once('close', resolve));
              res.write('waiting');
              await closed;
              process.send({ disconnected: true });
              throw new Error('client disconnected');
            });
            router.get('/fail-response', () => {
              const body = {}; body.self = body;
              throw Object.assign(new Error('response failed'), { body });
            });
            router.get('/fail-status', () => { throw Object.assign(new Error('bad status'), { status: 1000 }); });
            router.get('/fail-http', (_req, res) => {
              res.operationStarted = true;
              throw Object.assign(new Error('conflict'), { status: 409,
                body: { error: 'conflict', operationStarted: false }, headers: { 'retry-after': '2' } });
            });
          }] });
    process.send({ port: state.port });
  `;
  const child = spawn(process.execPath, ["--unhandled-rejections=strict", "--input-type=module", "-e", code, mode], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const port = await Promise.race([
    new Promise((resolve, reject) => { child.once("message", (message) => resolve(message.port)); child.once("error", reject); }),
    exited.then(() => { throw new Error(`server exited before listening: ${stderr}`); }),
  ]);
  return {
    child,
    port,
    call: (path, headers = {}) => rawRequest(port, path, headers),
    async alive() {
      const response = await rawRequest(port, "/health");
      assert.equal(response.status, 200, stderr || JSON.stringify(response));
      assert.equal(child.exitCode, null, stderr);
    },
  };
}

function rawRequest(port, path, headers = {}) {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, headers, agent: false }, (res) => {
      let body = "";
      const done = (aborted = false) => resolve({ status: res.statusCode, headers: res.headers, body, aborted });
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => done());
      res.on("aborted", () => done(true));
      res.on("error", () => done(true));
    });
    req.setTimeout(3000, () => req.destroy(new Error("request timed out")));
    req.on("error", (err) => resolve({ error: err.code || err.message }));
    req.end();
  });
}

for (const mode of ["restore", "normal"]) {
  test(`malformed requests stay contained during ${mode}`, { timeout: 10000 }, async (t) => {
    const server = await isolatedServer(t, mode);
    for (const target of ["//[", "/api/app/docs/object/%", "/api/app/docs/object/%XY",
      "/api/%C0%AF/docs/object", "/api/app/docs/object/%ED%A0%80", "/unknown/%E0%A4%A"]) {
      const response = await server.call(target);
      assert.equal(response.status, 400, `${target}: ${JSON.stringify(response)}`);
      assert.deepEqual(JSON.parse(response.body), { operationStarted: false, error: "invalid request URL" });
      await server.alive();
    }
    const burst = await Promise.all(Array.from({ length: 32 }, (_, index) =>
      server.call(index % 2 ? "//[" : "/api/app/docs/object/%FF")));
    assert.ok(burst.every((response) => response.status === 400));
    await server.alive();
  });
}

test("request URL validation preserves encoding, query values and absolute-form targets", { timeout: 10000 }, async (t) => {
  const server = await isolatedServer(t, "normal");
  for (const [target, expected] of [
    ["/echo/hello%20world?q=a%2Bb", { id: "hello world", q: "a+b" }],
    ["/echo/%252F?q=%25", { id: "%2F", q: "%" }],
    ["/echo/%E2%82%AC?q=%E2%82%AC", { id: "\u20ac", q: "\u20ac" }],
    ["http://example.test/echo/a%2Fb?q=one", { id: "a/b", q: "one" }],
  ]) {
    const response = await server.call(target);
    assert.equal(response.status, 200, JSON.stringify(response));
    assert.deepEqual(JSON.parse(response.body), expected);
  }
  const req = { url: "/echo/%252F?q=one" };
  assert.strictEqual(http.requestUrl(req), http.requestUrl(req));
  assert.equal(http.requestUrl(req).pathname, "/echo/%252F");
  req.url = "/echo/rewritten?q=two";
  assert.equal(http.requestUrl(req).pathname, "/echo/rewritten");
  assert.equal(http.requestUrl(req).searchParams.get("q"), "two");
  req.url = "//[";
  assert.throws(() => http.requestUrl(req), (error) => error.status === 400);
});

test("guarded handlers contain synchronous and asynchronous failures without misclassifying internal URI errors", { timeout: 10000 }, async (t) => {
  const server = await isolatedServer(t, "normal");
  for (const [path, message] of [["/fail-sync", "sync failed"], ["/fail-async", "async failed"], ["/fail-uri", "handler failed"]]) {
    const response = await server.call(path);
    assert.equal(response.status, 500);
    assert.equal(JSON.parse(response.body).error, message);
    await server.alive();
  }
});

test("restore status failures use the same request boundary and leave the server running", { timeout: 10000 }, async (t) => {
  const server = await isolatedServer(t, "restore-error");
  const response = await server.call("/health");
  assert.equal(response.status, 500);
  assert.equal(JSON.parse(response.body).error, "status failed");
  await server.alive();
});

test("failed partial responses close without appending an error response or crashing the server", { timeout: 10000 }, async (t) => {
  const server = await isolatedServer(t, "normal");
  const response = await server.call("/fail-partial");
  assert.equal(response.status, 200);
  assert.equal(response.body, "started");
  assert.equal(response.aborted, true);
  await server.alive();
  assert.equal((await server.call("/fail-ended")).body, "finished");
  await server.alive();
});

test("errors while producing an error response cannot escape the shared boundary", { timeout: 10000 }, async (t) => {
  const server = await isolatedServer(t, "normal");
  for (const target of ["/fail-response", "/fail-status"]) {
    const response = await server.call(target);
    assert.ok(response.error, JSON.stringify(response));
    await server.alive();
  }
});

test("handler rejection after client disconnection stays inside the request boundary", { timeout: 10000 }, async (t) => {
  const server = await isolatedServer(t, "normal");
  const disconnected = new Promise((resolve) => server.child.once("message", resolve));
  await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: server.port, path: "/fail-disconnected", agent: false }, (res) => {
      res.on("error", () => {});
      res.once("data", () => { req.destroy(); resolve(); });
    });
    t.after(() => req.destroy());
    req.on("error", reject);
    req.end();
  });
  assert.deepEqual(await disconnected, { disconnected: true });
  await server.alive();
});

test("shared error handling preserves CORS, explicit statuses, headers and operation-started state", { timeout: 10000 }, async (t) => {
  const server = await isolatedServer(t, "normal");
  const headers = { origin: "http://client.test" };
  const malformed = await server.call("//[", headers);
  assert.equal(malformed.status, 400);
  assert.equal(malformed.headers["access-control-allow-origin"], headers.origin);
  const conflict = await server.call("/fail-http", headers);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.headers["retry-after"], "2");
  assert.equal(conflict.headers["access-control-allow-origin"], headers.origin);
  assert.deepEqual(JSON.parse(conflict.body), { error: "conflict", operationStarted: true });
  await server.alive();
});

test("only unexpected startup request failures are logged, without request contents", { timeout: 10000 }, async (t) => {
  const logs = t.mock.method(console, "error", () => {});
  const fail = () => { throw new Error("diagnostic failed"); };
  const startup = await startRestoreStatusServer({ port: 0, restoreStatus: { snapshot: fail } });
  t.after(() => startup.close());
  const normal = await startServer({ port: { host: "127.0.0.1", port: 0 }, auth: false,
    environment: {}, bootstrapLogger: null, interfaces: [(router) => router.get("/test-failure", fail)] });
  t.after(async () => {
    await normal.migration.stop();
    await normal.replication.stop();
    normal.server.closeAllConnections();
    await new Promise((resolve) => normal.server.close(resolve));
    normal.node.db.dispose();
  });
  const headers = { authorization: "Bearer private-token" };
  const startupError = await rawRequest(startup.port, "/health?secret=private-query", headers);
  assert.equal(startupError.status, 500);
  assert.equal(logs.mock.callCount(), 1);
  const log = logs.mock.calls[0].arguments.join(" ");
  assert.match(log, /startup request failed: Error: diagnostic failed/);
  assert.match(log, /\n\s+at /);
  assert.doesNotMatch(log, /private-token|private-query/);
  assert.equal((await rawRequest(startup.port, "//[")).status, 400);
  assert.equal(logs.mock.callCount(), 1);
  assert.equal((await rawRequest(normal.port, "/test-failure")).status, 500);
  assert.equal(logs.mock.callCount(), 1);
});

test("error reporting handles late failures and cannot break the request boundary", async () => {
  const error = new Error("request failed");
  for (const flags of [{}, { headersSent: true }, { writableEnded: true }, { destroyed: true }]) {
    let reported = 0, status, body, closed = false;
    const res = { ...flags,
      writeHead(value) { status = value; },
      end(value) { body = JSON.parse(value); },
      destroy() { closed = true; },
    };
    await http.guardRequest(() => { throw error; }, (value) => {
      assert.strictEqual(value, error);
      reported++;
      throw new Error("logger failed");
    })({}, res);
    assert.equal(reported, 1);
    if (!Object.keys(flags).length) {
      assert.equal(status, 500);
      assert.equal(body.error, error.message);
    } else assert.equal(status, undefined);
    assert.equal(closed, flags.headersSent === true);
  }
});
