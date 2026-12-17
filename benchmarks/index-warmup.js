import assert from "node:assert/strict";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).map((value) => value.replace(/^--/, "").split("=")));
const root = resolve(args.root || "."), objects = Number(args.objects || 100_000), collections = Number(args.collections || 4);
const load = (file) => import(pathToFileURL(resolve(root, file)));
const { CRDTNode } = await load("src/crdt.js");
const { startServer } = await load("src/server.js");
const { nodeCompression, readHeapUsageRatio } = await load("src/node-runtime.js");
const node = new CRDTNode({ id: "warmup-benchmark", storage: { compression: nodeCompression, readHeapUsageRatio } });
const state = await startServer({ node, auth: false, bootstrapLogger: null, port: { host: "127.0.0.1", port: 0 }, replicationHints: { enabled: false } });
const url = `http://127.0.0.1:${state.port}`;
const request = async (method, path, body, minimal = false) => {
  const response = await fetch(url + path, { method, signal: AbortSignal.timeout(30_000),
    headers: { "content-type": "application/json", ...(minimal ? { prefer: "return=minimal" } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.json();
  assert.ok(response.ok, JSON.stringify(result));
  return result;
};
const memory = () => {
  const { heapUsed, rss, arrayBuffers } = process.memoryUsage();
  return { heapMiB: heapUsed / 2 ** 20, rssMiB: rss / 2 ** 20, arrayBuffersMiB: arrayBuffers / 2 ** 20 };
};
const percentiles = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: sorted.length, ...Object.fromEntries([50, 95, 99].map((p) => [`p${p}Ms`, sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p / 100))] ?? null])) };
};
const names = Array.from({ length: collections }, (_, i) => `cold${i}`);
const counts = names.map((_, i) => Math.floor(objects / collections) + (i < objects % collections ? 1 : 0));
const payload = "large object payload ".repeat(32);
const row = (i) => ({ _id: String(i).padStart(9, "0"), kind: `g${i % 16}`, active: i % 2 === 0, score: i,
  owner: { department: `d${i % 100}` }, details: { description: `${i}-${payload}` } });
const expected = new Map(), mutationPromises = [], mutations = new Set(), starts = [], finishes = [];
const scheduler = node.db.derivedStateScheduler, schedule = scheduler.schedule.bind(scheduler);
const latencies = { all: [], active: [], idle: [], point: [], list: [], aggregate: [], patch: [] };
let start = 0, done = false, workloadError = null;
try {
  state.replication.enabled = false;
  node.createCollection("bench", "interactive", { indexes: ["status"], columns: ["value"] });
  node.insertManyCount("bench", "interactive", Array.from({ length: 1000 }, (_, i) => ({ _id: String(i), status: "active", value: i })));
  await node.awaitIndexes("bench", "interactive");
  node.find("bench", "interactive", {}, { sortBy: "_id", limit: 1 });
  await node.db.getCollection("bench", "interactive").idOrder.ready();
  const prepare = performance.now();
  node.db.beginBulkLoad();
  for (const [index, name] of names.entries()) {
    node.createCollection("bench", name, { indexes: ["kind", "active", "owner.department"], columns: ["score"],
      ...(args.compressed === "true" ? { tiering: { mode: "compressedMemory", offload: ["details"], minBytes: 1 } } : {}) });
    const groups = new Map(); expected.set(name, groups);
    for (let offset = 0; offset < counts[index]; offset += 5000) {
      const batch = Array.from({ length: Math.min(5000, counts[index] - offset) }, (_, n) => row(offset + n));
      node.insertManyCount("bench", name, batch);
      for (const object of batch) {
        const group = groups.get(object.kind) || { sum: 0, count: 0 };
        group.sum += object.score; group.count++; groups.set(object.kind, group);
      }
    }
  }
  node.db.endBulkLoad();
  const preparationMs = performance.now() - prepare;
  console.error(`Prepared ${objects} objects across ${collections} collections in ${preparationMs.toFixed(0)}ms`);
  scheduler.schedule = (name, run, options) => schedule(name, async (job) => {
    const collection = names.find((candidate) => name.startsWith(`field-index:${candidate}:`));
    const began = performance.now();
    if (collection) {
      starts.push({ collection, ms: began - start });
      console.error(`${collection} starts at ${(began - start).toFixed(0)}ms`);
      if (!mutations.has(collection)) {
        mutations.add(collection);
        mutationPromises.push((async () => {
          const replacement = [{ ...row(0), kind: "changed", score: -1 }, { ...row(1), kind: "changed", score: 999 }];
          await request("PUT", `/api/bench/${collection}/object`, replacement, true);
          await request("DELETE", `/api/bench/${collection}/object`, [row(2)._id], true);
          await request("POST", `/api/bench/${collection}/object`, [{ ...row(7), _id: "new", kind: "changed", score: 7 }], true);
          const groups = expected.get(collection);
          for (let i = 0; i < 3; i++) { const group = groups.get(row(i).kind); group.sum -= i; group.count--; }
          groups.set("changed", { sum: 1005, count: 3 });
        })().catch((error) => { workloadError = error; }));
      }
    }
    try { return await run(job); }
    finally { finishes.push({ name, startMs: began - start, endMs: performance.now() - start }); }
  }, options);
  global.gc?.();
  const before = memory(), peak = { ...before }, delay = monitorEventLoopDelay({ resolution: 10 });
  const timer = setInterval(() => { const m = memory(); for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], m[key]); }, 100);
  delay.enable();
  const cpu = process.cpuUsage(); start = performance.now();
  node.startIndexWarmup();
  const hotValues = Array.from({ length: 1000 }, (_, i) => i);
  let hotSum = 499500, requests = 0;
  const loadRequests = (async () => {
    while (!done) {
      const type = ["point", "list", "aggregate", "patch"][requests % 4];
      const active = scheduler.active.size > 0, began = performance.now();
      if (type === "point") {
        const id = requests % 1000;
        const result = await request("GET", `/api/bench/interactive/object/${id}?$refDepth=0`);
        assert.equal(result.value, hotValues[id]);
      } else if (type === "list") {
        const result = await request("POST", "/api/bench/interactive/search", { status: "active", $pageSize: 50, $refDepth: 0 });
        assert.equal(result.length, 50);
      } else if (type === "aggregate") {
        assert.deepEqual(await request("POST", "/api/bench/interactive/search", { $aggregate: { fields: { sum: { $sum: "value" }, count: { $count: true } } } }), [{ sum: hotSum, count: 1000 }]);
      } else {
        const id = requests % 1000, value = requests;
        const result = await request("PATCH", "/api/bench/interactive/object", [{ _id: String(id), $set: { value } }], true);
        assert.equal(result.updated, 1);
        hotSum += value - hotValues[id]; hotValues[id] = value;
      }
      const elapsed = performance.now() - began;
      latencies.all.push(elapsed); latencies[active ? "active" : "idle"].push(elapsed); latencies[type].push(elapsed);
      requests++;
      await sleep(Number(args.interval || 5));
    }
  })().catch((error) => { workloadError = error; });
  let warmupMs;
  try {
    const deadline = start + Number(args.timeout || 600_000);
    for (;;) {
      if (workloadError) throw workloadError;
      if (performance.now() > deadline) throw new Error("automatic warmup did not finish");
      const busy = names.some((name) => { const c = node.db.getCollection("bench", name); return c.indexBuildPending || c.fieldBuilds.size || c.columnBuilds.size; });
      if (!busy && !node.db.indexWarmupPending.size) break;
      await sleep(20);
    }
    warmupMs = performance.now() - start;
    await Promise.all(mutationPromises);
    if (workloadError) throw workloadError;
  } finally {
    done = true; await loadRequests; clearInterval(timer); delay.disable();
  }
  if (workloadError) throw workloadError;
  const usage = process.cpuUsage(cpu);
  global.gc?.(); const after = memory();
  for (const [index, name] of names.entries()) {
    assert.equal(node.count("bench", name), counts[index]);
    assert.equal(node.count("bench", name, { kind: "changed" }), 3);
    assert.equal(node.get("bench", name, row(2)._id), undefined);
    assert.equal(node.get("bench", name, row(0)._id).score, -1);
    const groups = node.aggregate("bench", name, {}, { groupBy: "kind", fields: { sum: { $sum: "score" }, count: { $count: true } } });
    for (const group of groups) assert.deepEqual({ sum: group.sum, count: group.count }, expected.get(name).get(group.kind));
    assert.equal(groups.length, expected.get(name).size);
    assert.deepEqual(node.aggregate("bench", name, {}, { fields: { sum: { $sum: "score" }, count: { $count: true } } }), [{ sum: counts[index] * (counts[index] - 1) / 2 + 1002, count: counts[index] }]);
  }
  console.log(JSON.stringify({ root, objects, collections, preparationMs, warmupMs, before, peak, after,
    processPeakRssMiB: process.resourceUsage().maxRSS / 1024,
    cpuMs: (usage.user + usage.system) / 1000, cpuPercent: (usage.user + usage.system) / 1000 / warmupMs * 100,
    eventLoop: { p99Ms: delay.percentile(99) / 1e6, maxMs: delay.max / 1e6 },
    api: Object.fromEntries(Object.entries(latencies).map(([key, values]) => [key, percentiles(values)])),
    starts, finishes, scheduler: scheduler.stats(), correctness: "passed" }, null, 2));
} finally {
  await state.migration.stop(); await state.replication.stop();
  state.server.closeAllConnections(); await new Promise((resolve) => state.server.close(resolve));
  node.db.dispose();
}
