import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = new Map(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=")));
const root = resolve(args.get("root") || fileURLToPath(new URL("..", import.meta.url)));
const objects = Number(args.get("objects") || 100_000);
const payloadBytes = Number(args.get("payload") || 256);
const conditional = args.get("cas") === "true";
const compressed = args.get("compressed") === "true";
const load = (path) => import(pathToFileURL(resolve(root, path)));
const { CRDTNode } = await load("src/crdt.js");
const { startServer } = await load("src/server.js");
const { nodeCompression } = await load("src/node-runtime.js");
const { ndjsonReadable } = await load("src/ndjson.js");
// Isolate CPU/storage overhead; WAL and external S3 are covered by integration tests.
const node = new CRDTNode({ id: "cas-benchmark", writeMode: "primary", operationLog: false,
  storage: { compression: nodeCompression } });
const state = await startServer({ node, auth: false, bootstrapLogger: null,
  port: { host: "127.0.0.1", port: 0 }, clusterSecret: "cas-benchmark-cluster" });
node.url = `http://127.0.0.1:${state.port}`;
state.replication.enabled = false;
const path = "/api/bench/items/object";
const delay = monitorEventLoopDelay({ resolution: 10 });
const report = { root, objects, payloadBytes, conditional, compressed, memory: {}, phases: {} };
delay.enable();

try {
  node.setCollectionMeta("bench", "items", { indexes: ["kind", "active"], columns: ["score"],
    ...(compressed ? { tiering: { mode: "compressedMemory", offload: ["payload"], minBytes: 1 } } : {}) });
  const payload = "benchmark-payload-".repeat(Math.ceil(payloadBytes / 18)).slice(0, payloadBytes);
  const row = (index) => ({ _id: `bench-${index}`, kind: `g${index % 8}`, active: index % 2 === 0, score: index, payload });
  memory("empty");
  await timed("insert", () => bulk("POST", 0, objects, row));
  await timed("warmup", () => node.awaitIndexes("bench", "items"));
  memory("loaded");
  const patchCount = Math.floor(objects / 10);
  await timed("bulkPatch", () => bulk("PATCH", 0, patchCount, (index) => ({ _id: `bench-${index}`, $set: { score: index + 3 } })));
  await node.awaitIndexes("bench", "items");
  const readMs = [], writeMs = [];
  await timed("interactive", async () => {
    for (let start = 0; start < 1024; start += 32) await Promise.all(Array.from({ length: 32 }, async (_, offset) => {
      const index = start + offset;
      const target = `${path}/bench-${index % objects}`;
      let began = performance.now();
      const current = await call("GET", target, undefined, conditional ? { "x-objydb-cas": "1" } : {});
      readMs.push(performance.now() - began);
      const version = current.headers.get("x-objydb-version");
      if (conditional) assert.match(version, /^[A-Za-z0-9_-]{43}$/);
      began = performance.now();
      const updated = await call("PATCH", target, { $set: { note: index } }, conditional ? { "x-objydb-if-version": version } : {});
      writeMs.push(performance.now() - began);
      assert.equal(updated.body.note, index);
    }));
  });
  report.pointRead = latencies(readMs);
  report.pointWrite = latencies(writeMs);
  await verify(objects, objects * (objects - 1) / 2 + patchCount * 3);
  const deleteStart = objects - Math.floor(objects / 10);
  await timed("bulkDelete", () => bulk("DELETE", deleteStart, objects, (index) => ({ _id: `bench-${index}` })));
  await node.awaitIndexes("bench", "items");
  await verify(deleteStart, deleteStart * (deleteStart - 1) / 2 + patchCount * 3);
  memory("afterDelete");
  report.eventLoop = { p95Ms: delay.percentile(95) / 1e6, p99Ms: delay.percentile(99) / 1e6, maxMs: delay.max / 1e6 };
  report.correct = true;
  console.log(JSON.stringify(report));
} finally {
  delay.disable();
  await state.migration.stop();
  await state.replication.stop();
  state.server.closeAllConnections();
  await new Promise((resolvePromise) => state.server.close(resolvePromise));
  node.db.dispose();
}

async function call(method, target, body, headers = {}) {
  const response = await fetch(node.url + target, { method, signal: AbortSignal.timeout(60_000),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  assert.ok(response.ok, `${response.status}: ${JSON.stringify(result)}`);
  return { headers: response.headers, body: result };
}

async function bulk(method, start, end, makeRow) {
  for (let index = start; index < end; index += 5000) {
    const rows = Array.from({ length: Math.min(5000, end - index) }, (_, offset) => makeRow(index + offset));
    const response = await fetch(node.url + path, { method, signal: AbortSignal.timeout(60_000),
      headers: { "content-type": "application/x-ndjson", prefer: "return=minimal" },
      body: ndjsonReadable(rows), duplex: "half",
    });
    const result = await response.json();
    assert.ok(response.ok, `${response.status}: ${JSON.stringify(result)}`);
    assert.equal(result[{ POST: "inserted", PATCH: "updated", DELETE: "deleted" }[method]], rows.length);
  }
}

async function verify(count, total) {
  const query = await call("POST", "/api/bench/items/search", {
    $aggregate: { fields: { count: { $count: true }, total: { $sum: "score" } } }, $refDepth: 0,
  });
  assert.deepEqual(query.body, [{ count, total }]);
  report.queryPath = query.headers.get("x-objydb-query-path");
  assert.equal(node.count("bench", "items", { active: true }), Math.ceil(count / 2));
}

async function timed(name, work) {
  const start = performance.now();
  await work();
  report.phases[name] = performance.now() - start;
}

function memory(name) {
  global.gc?.();
  const { rss, heapUsed, arrayBuffers } = process.memoryUsage();
  report.memory[name] = { rss, heapUsed, arrayBuffers };
}

function latencies(values) {
  values.sort((a, b) => a - b);
  return { p50: values[Math.floor(values.length * 0.5)], p95: values[Math.floor(values.length * 0.95)],
    p99: values[Math.floor(values.length * 0.99)] };
}
