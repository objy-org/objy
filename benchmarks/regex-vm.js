import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cpus } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";

const exec = promisify(execFile);
const file = fileURLToPath(import.meta.url);
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = Object.fromEntries(process.argv.slice(2).map(arg => arg.replace(/^--/, "").split("=")));
const objects = Number(args.objects || 100_000);
const samples = Number(args.samples || 30);
const budget = Number(args.budget || 15000);

if (args.child) {
  const source = resolve(args.source);
  const { CRDTNode } = await import(pathToFileURL(resolve(source, "src/crdt.js")));
  const { startServer } = await import(pathToFileURL(resolve(source, "src/server.js")));
  const node = new CRDTNode({ id: "regex-bench", operationLog: false });
  const memory = () => {
    const m = process.memoryUsage();
    return { rss: m.rss, heapUsed: m.heapUsed, external: m.external, arrayBuffers: m.arrayBuffers };
  };
  const steady = () => { global.gc(); return memory(); };
  let server;
  const withBudget = existsSync(resolve(source, "src/regex-budget.js"))
    ? (await import(pathToFileURL(resolve(source, "src/regex-budget.js")))).withRegexBudget
    : (_timeout, run) => run();
  await withBudget(budget, async () => {
    try {
      if (args.attack) {
        node.insert("bench", "items", { _id: "bad", name: "a".repeat(30) + "!" });
        server = await startServer({ port: { port: 0, host: "127.0.0.1" }, node, auth: false, regexTimeoutMs: 50 });
        const base = `http://127.0.0.1:${server.port}`;
        const started = performance.now();
        const response = await fetch(base + "/api/bench/items/search", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: { $regex: "^(a+)+$" } }),
        });
        const body = await response.json();
        const elapsedMs = performance.now() - started;
        const health = await fetch(base + "/health");
        console.log(JSON.stringify({ status: response.status, body, elapsedMs, health: health.status, memory: steady() }));
      } else {
        const empty = steady();
        let expectedCount = 0, expectedSum = 0;
        const seedStarted = performance.now();
        for (let offset = 0; offset < objects; offset += 5000) {
          const batch = [];
          for (let i = offset; i < Math.min(objects, offset + 5000); i++) {
            batch.push({ _id: `item-${String(i).padStart(8, "0")}`, name: `Asset ${i % 100}`,
              category: `group-${i % 20}`, score: i % 1000, tags: ["inventory", `zone-${i % 10}`] });
            if (i % 100 >= 10 && i % 100 < 20) { expectedCount++; expectedSum += i % 1000; }
          }
          node.insertMany("bench", "items", batch);
        }
        const insertMs = performance.now() - seedStarted;
        const data = steady();
        const regex = { name: { $regex: "^Asset 1[0-9]$" } };
        const aggregate = { fields: { total: { $sum: "score" }, count: { $count: true } } };
        const cases = {};
        const signature = {};
        const measure = async (name, run, check, count = samples) => {
          for (let warm = 0; warm < 3; warm++) check(await run());
          const times = [];
          let peakRss = 0, peakHeap = 0;
          const cpu = process.cpuUsage();
          for (let i = 0; i < count; i++) {
            const started = performance.now();
            let result = run();
            if (result && typeof result.then === "function") result = await result;
            times.push(performance.now() - started);
            check(result);
            const m = memory();
            peakRss = Math.max(peakRss, m.rss); peakHeap = Math.max(peakHeap, m.heapUsed);
            if (i === 0) signature[name] = result;
          }
          const usedCpu = process.cpuUsage(cpu);
          times.sort((a, b) => a - b);
          const sum = times.reduce((a, b) => a + b, 0);
          cases[name] = { samples: count, p50Ms: times[Math.floor(count * .5)], p95Ms: times[Math.min(count - 1, Math.floor(count * .95))],
            p99Ms: times[Math.min(count - 1, Math.floor(count * .99))], meanMs: sum / count,
            opsPerSecond: count * 1000 / sum, cpuMs: (usedCpu.user + usedCpu.system) / 1000, peakRss, peakHeap };
          await new Promise(resolve => setImmediate(resolve));
        };
        const total = value => assert.equal(value, objects);
        const filtered = value => assert.equal(value, expectedCount);
        const summed = rows => assert.deepEqual(rows, [{ total: expectedSum, count: expectedCount }]);
        await measure("pointRead", () => node.get("bench", "items", "item-00000001"), value => assert.equal(value.score, 1), 1000);
        await measure("plainPage", () => node.find("bench", "items", {}, { limit: 50 }).map(row => row._id), rows => assert.equal(rows.length, 50), 300);
        await measure("plainCount", () => node.count("bench", "items"), total, 1000);
        const beforeRegex = steady();
        assert.equal(node.find("bench", "items", regex, { limit: 50 }).length, 50);
        const afterFirstRegex = steady();
        await measure("scanRegexPage", () => node.find("bench", "items", regex, { limit: 50 }).map(row => row._id), rows => assert.equal(rows.length, 50), 100);
        await measure("scanRegexCount", () => node.count("bench", "items", regex), filtered);
        await measure("scanRegexAggregate", () => node.aggregate("bench", "items", regex, aggregate), summed);
        const indexStarted = performance.now();
        node.setCollectionMeta("bench", "items", { indexes: ["name", "category"], columns: ["score"] });
        await node.db.awaitIndexes("bench", "items");
        const indexBuildMs = performance.now() - indexStarted;
        const indexed = steady();
        await measure("indexedEquality", () => node.count("bench", "items", { category: "group-1" }), value => assert.equal(value, objects / 20), 300);
        await measure("indexedRegexPage", () => node.find("bench", "items", regex, { limit: 50 }).map(row => row._id), rows => assert.equal(rows.length, 50), 300);
        await measure("indexedRegexCount", () => node.count("bench", "items", regex), filtered, objects >= 1_000_000 ? samples : 100);
        await measure("indexedRegexAggregate", () => node.aggregate("bench", "items", regex, aggregate), summed);
        await measure("mixedRegexCount", () => node.count("bench", "items", { category: "group-1", tags: { $regex: "^zone-1$" } }), value => assert.equal(value, objects / 20));
        const loop = monitorEventLoopDelay({ resolution: 5 });
        server = await startServer({ port: { port: 0, host: "127.0.0.1" }, node, auth: false, regexTimeoutMs: budget });
        const base = `http://127.0.0.1:${server.port}`;
        const httpQuery = async query => {
          const response = await fetch(base + "/api/bench/items/search", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(query),
          });
          assert.equal(response.status, 200, await response.clone().text());
          return response.json();
        };
        loop.enable();
        await measure("httpPlainPage", () => httpQuery({ category: "group-1", $pageSize: 50, $refDepth: 0 }), rows => assert.equal(rows.length, 50), 100);
        await measure("httpRegexPage", () => httpQuery({ ...regex, $pageSize: 50, $refDepth: 0 }), rows => assert.equal(rows.length, 50), objects >= 1_000_000 ? samples : 100);
        await measure("httpRegexAggregate", () => httpQuery({ ...regex, $aggregate: aggregate }), summed);
        loop.disable();
        const beforeFlood = steady();
        for (let i = 0; i < 5000; i++) assert.equal(node.count("bench", "items", {
          _id: "item-00000001", name: { $regex: "^Asset 1$" },
        }), 1);
        const afterFlood = steady();
        console.log(JSON.stringify({ objects, nodeVersion: process.version, empty, data, indexed, insertMs, indexBuildMs,
          beforeRegex, afterFirstRegex, beforeFlood, afterFlood, final: steady(),
          maxRssBytes: process.resourceUsage().maxRSS * 1024,
          eventLoop: { p95Ms: loop.percentile(95) / 1e6, maxMs: loop.max / 1e6 }, cases, signature }));
      }
    } finally {
      if (server) { await server.replication.stop(); server.server.closeAllConnections(); await new Promise(resolve => server.server.close(resolve)); }
      node.db.dispose();
    }
  });
} else {
  assert.ok(args.baseline, "pass --baseline=/absolute/path/to/unchanged/source");
  assert.ok(Number.isInteger(objects) && objects >= 100 && objects % 100 === 0);
  const repeats = Number(args.repeats || 3);
  const results = [];
  const attacks = [];
  const report = { timestamp: new Date().toISOString(), baseline: resolve(args.baseline), candidate: root,
    hardware: cpus()[0]?.model, objects, samples, budgetMs: budget, repeats, results, attacks };
  const directory = resolve(root, ".performance-results");
  await mkdir(directory, { recursive: true });
  const path = resolve(directory, `regex-vm-${objects}.json`);
  const save = () => writeFile(path, JSON.stringify(report, null, 2));
  const run = async (variant, round, attack = false) => {
    const source = variant === "baseline" ? resolve(args.baseline) : root;
    const started = performance.now();
    try {
      const { stdout } = await exec(process.execPath, ["--expose-gc", "--max-old-space-size=1536", file,
        "--child=1", `--source=${source}`, `--objects=${objects}`, `--samples=${samples}`, `--budget=${budget}`, ...(attack ? ["--attack=1"] : [])],
      { timeout: attack ? 4000 : 240_000, maxBuffer: 8 * 1024 * 1024 });
      const report = JSON.parse(stdout.trim().split("\n").at(-1));
      console.log(`${variant} round ${round}${attack ? " attack" : ""}: ${Math.round(performance.now() - started)}ms`);
      return { variant, round, ...report };
    } catch (error) {
      if (!attack || !error.killed) throw error;
      return { variant, round, killedAfterMs: performance.now() - started };
    }
  };
  for (let round = 0; round < repeats; round++) {
    for (const variant of round % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
      results.push(await run(variant, round));
      await save();
    }
  }
  for (const result of results) assert.deepEqual(result.signature, results[0].signature);
  for (const variant of ["baseline", "candidate"]) {
    attacks.push(await run(variant, 0, true));
    await save();
  }
  console.log(`Identical correctness signatures; report: ${path}`);
}
