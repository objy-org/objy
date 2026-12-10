import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { normalizeConfig } from "../src/config.js";
import { CRDTNode } from "../src/crdt.js";
import { startServer, shardMapFromHttp, httpPeer } from "../src/server.js";
import { ShardRequestRouter } from "../src/shard-router.js";
import { ndjsonReadable } from "../src/ndjson.js";

const SECRET = "routing-failure-test";

test("direct routing and configuration share the 60-second default and preserve overrides", () => {
  const config = normalizeConfig({ node: { id: "defaults" } });
  assert.equal(config.cluster.forwardTimeoutMs, 60_000);
  assert.equal(new ShardRequestRouter({ node: {} }).forwardTimeoutMs, config.cluster.forwardTimeoutMs);
  for (const forwardTimeoutMs of [undefined, null, 0, -1, Infinity, "invalid"]) {
    assert.equal(new ShardRequestRouter({ node: {}, forwardTimeoutMs }).forwardTimeoutMs, 60_000);
  }
  const configured = normalizeConfig({ node: { id: "custom" }, cluster: { forwardTimeoutMs: 1250 } });
  assert.equal(new ShardRequestRouter({ node: {}, forwardTimeoutMs: configured.cluster.forwardTimeoutMs }).forwardTimeoutMs, 1250);
});

async function pair(t) {
  const states = [];
  t.after(async () => {
    for (const state of states) {
      await state.replication.stop();
      state.server.closeAllConnections();
      await new Promise((resolve) => state.server.close(resolve));
      state.node.db.dispose();
    }
  });
  for (const id of ["a", "b", "entry"]) {
    states.push(await startServer({ node: new CRDTNode({ id, retainOps: 10000 }), port: 0,
      auth: false, clusterSecret: SECRET, bootstrapLogger: null }));
  }
  const urls = states.map((state) => `http://127.0.0.1:${state.port}`);
  const map = { shards: { s0: { peers: urls.slice(0, 2).map((url) => ({ url })) } } };
  for (const [i, state] of states.entries()) {
    state.node.url = urls[i];
    state.node.replaceShardMap(shardMapFromHttp(map, state.node.id, { secret: SECRET }));
    state.replication.enabled = false;
  }
  const request = async (i, method, body, streaming = false) => {
    const response = await fetch(`${urls[i]}/api/test/items/object`, { method,
      headers: { "content-type": streaming ? "application/x-ndjson" : "application/json", prefer: "return=minimal" },
      body: streaming ? ndjsonReadable(body) : JSON.stringify(body), ...(streaming ? { duplex: "half" } : {}),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  return { states, request, urls };
}

for (const streaming of [false, true]) {
  test(`writes on a stale replica do not trigger synchronous catch-up (${streaming ? "NDJSON" : "JSON"})`, async (t) => {
    const { states: [a, b], request } = await pair(t);
    const created = await request(0, "POST", [{ _id: "not-replicated", value: 1 }], streaming);
    assert.equal(created.status, 201);
    assert.equal(created.headers.has("x-objydb-write-context"), false);
    let pulls = 0;
    b.node.peersForShard("s0")[0].pull = async () => { pulls++; throw new Error("partition"); };
    const patched = await request(1, "PATCH", [{ _id: "not-replicated", $set: { value: 2 } }], streaming);
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.updated, 0);
    assert.equal(patched.body.skipped, 1);
    assert.equal(patched.headers.has("x-objydb-write-context"), false);
    assert.equal((await request(1, "POST", [{ _id: "survivor", value: 3 }], streaming)).status, 201);
    assert.equal(pulls, 0);
    assert.equal(a.node.get("test", "items", "not-replicated").value, 1);
    assert.equal(b.node.get("test", "items", "not-replicated"), undefined);
    assert.equal(b.node.get("test", "items", "survivor").value, 3);
  });
}

test("an applied write with a failed acknowledgement is not re-originated on a fallback", async (t) => {
  const { states: [a, b], request } = await pair(t);
  a.auth.durability.afterWrite = async () => { throw Object.assign(new Error("acknowledgement failed after mutation"), { status: 503 }); };
  const response = await request(2, "POST", [{ _id: "uncertain", value: 1 }], true);
  assert.equal(response.status, 503);
  assert.equal(a.node.get("test", "items", "uncertain").value, 1);
  assert.equal(b.node.get("test", "items", "uncertain"), undefined);
  assert.equal(b.node.seq, 0);
});

test("surviving replicas remain writable without electing a write owner", async (t) => {
  const { states: [a, b], request } = await pair(t);
  b.node.peersForShard("s0")[0].pull = async () => { throw new Error("primary down"); };
  assert.equal((await request(1, "POST", [{ _id: "survivor", value: 1 }])).status, 201);
  assert.equal((await request(1, "PATCH", [{ _id: "survivor", $set: { value: 2 } }])).body.updated, 1);
  assert.equal(b.node.get("test", "items", "survivor").value, 2);
  assert.equal(a.node.get("test", "items", "survivor"), undefined);
});

test("forwarded handover errors are reframed after the handling flag changes", async (t) => {
  const { states: [a, b], urls } = await pair(t);
  a.migration.sealed = b.migration.sealed = true;
  const response = await fetch(`${urls[2]}/api/test/items/object/unavailable`, { signal: AbortSignal.timeout(1000) });
  assert.equal(response.status, 503);
  const body = await response.text();
  assert.equal(Number(response.headers.get("content-length")), Buffer.byteLength(body));
  assert.equal(JSON.parse(body).operationStarted, true);
});

test("replication timeouts and cancellation cover a body stalled after headers", { timeout: 5000 }, async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/x-ndjson", "x-objydb-node": "source", "x-objydb-last-seq": "1" });
    res.flushHeaders();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const response = await httpPeer(url, "test", { timeoutMs: 25 }).pull(0, 10);
  await assert.rejects(async () => { for await (const _batch of response.opBatches) assert.fail("unexpected row"); });
  const controller = new AbortController();
  const cancelled = await httpPeer(url, "test", { timeoutMs: 60_000 }).pull(0, 10, undefined, { signal: controller.signal });
  controller.abort();
  await assert.rejects(async () => { for await (const _batch of cancelled.opBatches) assert.fail("unexpected row"); });
});

for (const mode of ["forwardJson", "forwardNdjson", "forwardRaw"]) {
  test(`${mode} preserves request data, context headers and response status`, async (t) => {
    const rows = [{ _id: "one", nested: { value: "line\n\u00e4" } }, { _id: "two", value: false }];
    const bytes = Buffer.from([0, 1, 127, 128, 255]);
    const raw = mode === "forwardRaw";
    const node = {
      lifecycle: { requestHeader: () => ({ "x-objydb-context": "context-id" }) },
      migration: { headers: () => ({ "x-objydb-topology": "topology-id" }) },
    };
    const router = new ShardRequestRouter({ node, clusterSecret: SECRET });
    const controller = new AbortController();
    const req = { headers: { authorization: "Bearer token", prefer: "handling=strict" }, operationSignal: controller.signal };
    t.mock.method(globalThis, "fetch", async (url, init) => {
      assert.equal(url, "http://peer/objects?q=value");
      assert.equal(init.method, "PUT");
      assert.equal(init.headers.authorization, "Bearer token");
      assert.equal(init.headers["x-objydb-cluster-secret"], SECRET);
      assert.equal(init.headers["x-objydb-forwarded"], "1");
      assert.equal(init.headers["x-objydb-target-shard"], "s");
      assert.equal(init.headers["x-objydb-context"], "context-id");
      assert.equal(init.headers["x-objydb-topology"], "topology-id");
      if (mode === "forwardNdjson") {
        assert.equal(init.headers["content-type"], "application/x-ndjson");
        assert.match(init.headers.prefer, /return=minimal/);
        assert.equal(init.duplex, "half");
        assert.equal(typeof init.body[Symbol.asyncIterator], "function");
        let body = "";
        for await (const chunk of init.body) body += chunk;
        assert.deepEqual(body.trim().split("\n").map(line => JSON.parse(line)), rows);
      } else {
        assert.equal(init.headers.prefer, "handling=strict");
        assert.equal(init.headers["content-type"], raw ? "application/octet-stream" : "application/json");
        assert.deepEqual(raw ? init.body : JSON.parse(init.body), raw ? bytes : rows);
      }
      return new Response(raw ? bytes : JSON.stringify(rows), {
        status: 207, headers: { "content-type": raw ? "application/octet-stream" : "application/json", "x-response": "kept" },
      });
    });
    const result = await router[mode](req, { url: "http://peer" }, "s", "/objects", {
      method: "PUT", body: raw ? bytes : rows, items: rows, contentType: "application/octet-stream", query: "q=value",
    });
    assert.equal(result.status, 207);
    assert.equal(result.headers["x-response"], "kept");
    assert.deepEqual(result.body, raw ? bytes : rows);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  test(`${mode} clears timers and request listeners on success and failures`, async (t) => {
    const router = new ShardRequestRouter({ node: {}, forwardTimeoutMs: 20 });
    const signals = [];
    const failure = new TypeError("network failure");
    let scenario;
    t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
      signals.push(signal);
      if (scenario === "network") throw failure;
      return scenario === "empty" ? new Response(null, { status: 204 })
        : new Response("invalid-json", { headers: { "content-type": "application/json" } });
    });
    for (scenario of ["empty", "invalid", "network"]) {
      const controller = new AbortController();
      const pending = router[mode]({ headers: {}, operationSignal: controller.signal }, { url: "http://peer" }, "s", "/objects");
      if (scenario === "empty") {
        const result = await pending;
        assert.equal(result.status, 204);
        assert.deepEqual(result.body, mode === "forwardRaw" ? Buffer.alloc(0) : null);
      } else await assert.rejects(pending, error => scenario === "network" ? error === failure : error instanceof SyntaxError);
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    }
    await sleep(50);
    assert.ok(signals.every(signal => !signal.aborted));
  });

  test(`${mode} applies per-call timeouts through a stalled response body`, { timeout: 5000 }, async (t) => {
    const router = new ShardRequestRouter({ node: {}, forwardTimeoutMs: 60_000 });
    const controller = new AbortController();
    let reading = false;
    t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
      const read = () => {
        reading = true;
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      };
      return { status: 200, headers: new Headers(), text: read, arrayBuffer: read };
    });
    const keepAlive = sleep(50);
    await assert.rejects(router[mode]({ headers: {}, operationSignal: controller.signal }, { url: "http://peer" }, "s", "/objects", { timeoutMs: 25 }), {
      status: 504, message: "forward timeout after 25ms",
    });
    assert.equal(reading, true);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    await keepAlive;
  });

  test(`${mode} preserves client cancellation during body reads and before forwarding`, async (t) => {
    const router = new ShardRequestRouter({ node: {} });
    const controller = new AbortController();
    const reason = new Error("client disconnected");
    let started;
    const reading = new Promise(resolve => { started = resolve; });
    t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
      signal.throwIfAborted();
      const read = () => {
        started();
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      };
      return { status: 200, headers: new Headers(), text: read, arrayBuffer: read };
    });
    const pending = router[mode]({ headers: {}, operationSignal: controller.signal }, { url: "http://peer" }, "s", "/objects");
    const rejected = assert.rejects(pending, error => error === reason);
    await reading;
    controller.abort(reason);
    await rejected;
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    await assert.rejects(router[mode]({ headers: {}, operationSignal: controller.signal }, { url: "http://peer" }, "s", "/objects"), error => error === reason);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  test(`${mode} never retries an ambiguous mutation on a different replica`, async () => {
    const node = new CRDTNode({ id: "entry", url: "http://entry", shardMap: { shards: { s: { peers: [{ url: "http://first" }, { url: "http://second" }] } } } });
    const router = new ShardRequestRouter({ node });
    const attempts = [];
    router[mode] = async (_req, peer) => { attempts.push(peer.url); throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }); };
    const method = mode === "forwardNdjson" ? "forwardToShardNdjson" : mode === "forwardRaw" ? "forwardToShardRaw" : "forwardToShard";
    const response = await router[method]({ headers: {} }, "s", "/object", { method: "PATCH", items: [], body: [] });
    assert.equal(response.status, 503);
    assert.deepEqual(attempts, ["http://first"]);
    attempts.length = 0;
    router[mode] = async (_req, peer) => {
      attempts.push(peer.url);
      if (peer.url === "http://first") throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      return { status: 200, body: { updated: 1 } };
    };
    assert.equal((await router[method]({ headers: {} }, "s", "/object", { method: "PATCH", items: [], body: [] })).status, 200);
    assert.deepEqual(attempts, ["http://first", "http://second"]);
    attempts.length = 0;
    router[mode] = async (_req, peer) => {
      attempts.push(peer.url);
      return peer.url === "http://first" ? { status: 503, body: { operationStarted: false } } : { status: 200, body: { updated: 1 } };
    };
    assert.equal((await router[method]({ headers: {} }, "s", "/object", { method: "PATCH", items: [], body: [] })).status, 200);
    assert.deepEqual(attempts, ["http://first", "http://second"]);
    attempts.length = 0;
    router[mode] = async (_req, peer) => { attempts.push(peer.url); return { status: 503, body: { operationStarted: true } }; };
    assert.equal((await router[method]({ headers: {} }, "s", "/object", { method: "PATCH", items: [], body: [] })).status, 503);
    assert.deepEqual(attempts, ["http://first"]);
    node.db.dispose();
  });
}
