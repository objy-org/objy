import assert from "node:assert/strict";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=")));
const root = resolve(args.root || "."), objects = Number(args.objects || 100_000), nodeCount = Number(args.nodes || 1);
const load = (file) => import(pathToFileURL(resolve(root, file)));
const { CRDTNode } = await load("src/crdt.js");
const { shardMapFromHttp } = await load("src/server.js");
const { startTestServers, closeTestServers } = await load("test/helpers/servers.js");
const states = await startTestServers(Array.from({ length: nodeCount }, (_, index) => ({
  node: new CRDTNode({ id: `template-bench-${index}`, writeMode: "primary", retainOps: 256 }),
  auth: false, clusterSecret: "template-bench", bootstrapLogger: null, replicationHints: { enabled: false },
})));
const request = async (method, path, body, headers = {}) => {
  const response = await fetch(states[0].url + path, { method, signal: AbortSignal.timeout(60_000),
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const result = await response.json();
  assert.ok(response.ok, JSON.stringify(result));
  return result;
};
const memory = () => {
  global.gc?.();
  const { heapUsed, rss, arrayBuffers } = process.memoryUsage();
  return { heapMiB: heapUsed / 2 ** 20, rssMiB: rss / 2 ** 20, arrayBuffersMiB: arrayBuffers / 2 ** 20 };
};
const binding = [{ merge: { collection: "templates", query: { kind: "asset", $sort: { rank: "asc" } } } }];
const meta = { indexes: ["kind"], columns: ["score"] };
const defaults = { currency: "EUR", settings: { managed: true }, tags: ["inventory", "sample"] };
const timings = (samples) => {
  samples.sort((a, b) => a - b);
  return Object.fromEntries([50, 95, 99].map((p) => [`p${p}Ms`, samples[Math.min(samples.length - 1, Math.floor(samples.length * p / 100))]]));
};
try {
  if (nodeCount > 1) {
    const map = { shards: Object.fromEntries(states.map((state, index) => [`s${index}`, { peers: [{ nodeId: state.node.id, url: state.url }] }])) };
    for (const state of states) state.node.replaceShardMap(shardMapFromHttp(map, state.node.id, { secret: "template-bench" }));
  }
  for (const { node, replication } of states) {
    replication.enabled = false;
    node.vectorWarmupEnabled = false;
    node.createCollection("bench", "templates", { indexes: ["kind"] });
    node.createCollection("bench", "items", { ...meta, templates: binding });
    node.createCollection("noise", "unrelated");
    for (let i = 0; i < Number(args.collections || 0); i++) node.createCollection("noise", `collection-${i}`);
  }
  const source = Array.from({ length: 10 }, (_, rank) => ({ _id: `t-${rank}`, kind: "asset", rank, ...defaults }));
  await request("POST", "/api/bench/templates/object", source, { prefer: "return=minimal" });
  let queries = 0, targetQueries = 0;
  for (const { node } of states) {
    const find = node.find.bind(node);
    node.find = (...values) => {
      if (values[1] === "templates") queries++;
      if (values[1] === "items") targetQueries++;
      return find(...values);
    };
  }
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const report = { root, objects, nodeCount, paging: args.paging || "deep", extraCollections: Number(args.collections || 0), historyEntries: Number(args.history || 0), before: memory() };
  const start = performance.now(), cpuStart = process.cpuUsage();
  const payload = "payload-".repeat(96);
  const history = Array.from({ length: Number(args.history || 0) }, (_, i) => ({ value: i, text: "historical value" }));
  for (let offset = 0; offset < objects; offset += 5000) {
    const lines = Array.from({ length: Math.min(5000, objects - offset) }, (_, index) => {
      const i = offset + index;
      return JSON.stringify({ _id: `i-${String(i).padStart(9, "0")}`, kind: `k-${i % 10}`, score: i, payload: `${i}-${payload}`,
        ...(history.length ? { history } : {}) });
    }).join("\n") + "\n";
    const result = await request("POST", "/api/bench/items/object", lines, { "content-type": "application/x-ndjson", prefer: "return=minimal" });
    assert.equal(result.inserted, Math.min(5000, objects - offset));
  }
  report.import = { ms: performance.now() - start, cpu: process.cpuUsage(cpuStart), sourceQueries: queries };
  console.error(`Imported ${objects} objects in ${report.import.ms.toFixed(0)}ms`);
  assert.equal(queries, 0, "minimal imports must not resolve templates");
  const warmup = performance.now();
  for (const { node } of states) {
    await node.awaitIndexes("bench", "items");
    node.find("bench", "items", {}, { sortBy: "_id", limit: 1 });
    await node.db.getCollection("bench", "items").idOrder?.ready();
  }
  report.warmupMs = performance.now() - warmup;
  report.stored = memory();
  const templatesSupported = states[0].node.db.getCollection("bench", "items").templateRules !== undefined;
  report.reads = {};
  for (const mode of ["none", "inline", ...(templatesSupported ? ["unrelated", "templates"] : [])]) {
    for (const { node } of states) {
      node.setCollectionMeta("noise", "unrelated", mode === "unrelated" ? { templates: binding } : {});
      node.setCollectionMeta("bench", "items", { ...meta,
        ...(mode === "inline" ? { structure: [{ apply: defaults }] } : mode === "templates" ? { templates: binding } : {}) });
    }
    const hasDefaults = mode === "inline" || mode === "templates";
    for (const { node } of states) await node.awaitIndexes("bench", "items");
    const samples = [];
    queries = 0;
    for (let i = 0; i < 220; i++) {
      const offset = (i * 7919) % Math.max(1, args.paging === "front" ? Math.min(1000, objects - 50) : objects - 50);
      const before = performance.now();
      const rows = await request("GET", `/api/bench/items/object?limit=50&offset=${offset}&$refDepth=0`);
      if (i >= 20) samples.push(performance.now() - before);
      assert.equal(rows.length, 50);
      assert.equal(rows[0]._id, `i-${String(offset).padStart(9, "0")}`);
      assert.equal(rows[0].score, offset);
      assert.equal(rows[0].currency, hasDefaults ? "EUR" : undefined);
    }
    const aggregate = await request("POST", "/api/bench/items/search", { $aggregate: { fields: { sum: { $sum: "score" }, count: { $count: true } } } });
    assert.deepEqual(aggregate, [{ sum: objects * (objects - 1) / 2, count: objects }]);
    report.reads[mode] = { ...timings(samples), sourceQueries: queries, memory: memory() };
    console.error(`${mode}: p50=${report.reads[mode].p50Ms.toFixed(2)}ms, heap=${report.reads[mode].memory.heapMiB.toFixed(1)}MiB`);
    const batch = Array.from({ length: 100 }, (_, i) => ({ _id: `response-${mode}-${i}`, kind: "k-0", score: i }));
    const before = performance.now();
    const write = await request("POST", "/api/bench/items/object?$refDepth=0", batch);
    assert.equal(write.items.length, 100);
    report.reads[mode].fullWrite100Ms = performance.now() - before;
    await request("DELETE", "/api/bench/items/object", batch.map((row) => row._id), { prefer: "return=minimal" });
    const patchSamples = [];
    queries = targetQueries = 0;
    for (let i = 0; i < 120; i++) {
      const before = performance.now();
      const result = await request("PATCH", "/api/bench/items/object/i-000000000", { $set: { touched: i } });
      if (i >= 20) patchSamples.push(performance.now() - before);
      assert.equal(result.touched, i);
      assert.equal(result.score, 0);
      assert.equal(result.currency, hasDefaults ? "EUR" : undefined);
    }
    report.reads[mode].singlePatch = { ...timings(patchSamples), sourceQueries: queries, targetQueries };
    const bulkSamples = [];
    queries = targetQueries = 0;
    for (let i = 0; i < 35; i++) {
      const patch = Array.from({ length: 50 }, (_, index) => ({ _id: `i-${String(index).padStart(9, "0")}`, $set: { touched: i } }));
      const before = performance.now();
      const result = await request("PATCH", "/api/bench/items/object", patch);
      if (i >= 5) bulkSamples.push(performance.now() - before);
      assert.equal(result.updated, 50);
      assert.ok(result.items.every((row) => row.touched === i && row.currency === (hasDefaults ? "EUR" : undefined)));
    }
    report.reads[mode].bulkPatch50 = { ...timings(bulkSamples), sourceQueries: queries, targetQueries, memory: memory() };
  }
  delay.disable();
  report.eventLoop = { p99Ms: delay.percentile(99) / 1e6, maxMs: delay.max / 1e6 };
  report.peakRssMiB = process.resourceUsage().maxRSS / 1024;
  console.log(JSON.stringify(report, null, 2));
} finally {
  await closeTestServers(states);
}
