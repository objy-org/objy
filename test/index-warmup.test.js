import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { CRDTNode } from "../src/crdt.js";
import { PersistenceManager } from "../src/persistence.js";
import { MemoryObjectStorage } from "../src/object-storage.js";
import { startTestServers, closeTestServers } from "./helpers/servers.js";

const meta = { indexes: ["kind"], columns: ["score"] };
const rows = (n = 33) => Array.from({ length: n }, (_, i) => ({ _id: String(i), kind: i % 3, score: i, tag: i % 2 }));

function fixture(t, { count = 4, metadata = () => meta, objects = () => rows(), heap = () => 0 } = {}) {
  const node = new CRDTNode({ id: "warmup", storage: { readHeapUsageRatio: heap, derivedState: { batchSize: 16 } } });
  t.after(() => node.db.dispose());
  node.db.beginBulkLoad();
  for (let i = 0; i < count; i++) {
    node.createCollection("test", `c${i}`, metadata(i));
    node.insertManyCount("test", `c${i}`, objects(i));
  }
  node.db.endBulkLoad();
  return node;
}

async function settled(node) {
  while (node.db.indexWarmupBuild) await node.db.indexWarmupBuild;
  await turn();
}

function holdFirst(t, node) {
  let release, started;
  const gate = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { started = resolve; });
  const scheduler = node.db.derivedStateScheduler, schedule = scheduler.schedule.bind(scheduler);
  const scheduled = [];
  t.mock.method(scheduler, "schedule", (name, run, options) => {
    scheduled.push(name);
    return schedule(name, async (job) => {
      if (name === "field-index:c0:kind") { started(); await gate; }
      return run(job);
    }, options);
  });
  t.after(release);
  return { entered, release, scheduled };
}

test("automatic warmup drains many collections without clock advancement or idle timers", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const node = fixture(t, { count: 40 });
  assert.equal(node.startIndexWarmup(), 1);
  await settled(node);
  assert.equal(node.db.indexWarmupPending.size, 0);
  assert.equal(node.db.indexWarmupRetryTimer, null);
  assert.equal(node.db.derivedStateScheduler.stats().completed, 80);
  for (let i = 0; i < 40; i++) {
    const c = node.db.getCollection("test", `c${i}`);
    assert.equal(c.indexBuildPending, false);
    assert.equal(c.fieldBuilds.size, 0);
    assert.equal(c.columns.get("score").ready, true);
    assert.equal(node.count("test", `c${i}`, { kind: 1 }), 11);
    assert.deepEqual(node.aggregate("test", `c${i}`, {}, { fields: { sum: { $sum: "score" } } }), [{ sum: 528 }]);
  }
});

test("only one collection is admitted until both field and column jobs finish", { timeout: 5000 }, async (t) => {
  const node = fixture(t), gate = holdFirst(t, node);
  node.startIndexWarmup();
  await gate.entered;
  for (let i = 0; i < 5; i++) assert.equal(node.startIndexWarmup(), 0);
  assert.equal(node.db.indexWarmupPending.size, 3);
  assert.equal(node.db.derivedStateScheduler.stats().active, 1);
  assert.equal(node.db.derivedStateScheduler.stats().queued, 1);
  assert.equal(node.db.getCollection("test", "c1").fieldBuilds.size, 0);
  assert.equal(node.db.getCollection("test", "c1").columns.size, 0);
  gate.release();
  await settled(node);
  assert.equal(node.db.indexWarmupPending.size, 0);
  assert.equal(gate.scheduled.length, 8);
});

test("collections without work consume no admission slot, including under heap pressure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const node = fixture(t, { count: 3, metadata: (i) => i === 0 ? {} : meta, objects: (i) => i === 1 ? [] : rows(), heap: () => 0.95 });
  assert.equal(node.startIndexWarmup(), 0);
  assert.equal(node.db.getCollection("test", "c0").indexBuildPending, false);
  assert.equal(node.db.getCollection("test", "c1").indexBuildPending, false);
  assert.equal(node.db.getCollection("test", "c1").indexes.size, 1);
  assert.deepEqual([...node.db.indexWarmupPending].map((c) => c.name), ["c2"]);
  assert.ok(node.db.indexWarmupRetryTimer);
  assert.equal(node.db.derivedStateScheduler.stats().active, 0);
});

test("real heap pressure retains one 30-second retry and resumes the remaining chain", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let ratio = 0;
  const node = fixture(t, { heap: () => ratio }), gate = holdFirst(t, node);
  node.startIndexWarmup(); await gate.entered;
  ratio = 0.95; gate.release(); await settled(node);
  assert.equal(node.db.indexWarmupPending.size, 3);
  const timer = node.db.indexWarmupRetryTimer;
  assert.ok(timer);
  node.startIndexWarmup();
  assert.equal(node.db.indexWarmupRetryTimer, timer);
  t.mock.timers.tick(29_999);
  assert.equal(node.db.indexWarmupBuild, null);
  ratio = 0.1;
  t.mock.timers.tick(1);
  await settled(node);
  assert.equal(node.db.indexWarmupPending.size, 0);
  assert.equal(node.db.indexWarmupRetryTimer, null);
});

test("explicit recovery cancels a stale memory retry and disposal prevents restarting", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let ratio = 0.99;
  const node = fixture(t, { heap: () => ratio });
  node.startIndexWarmup();
  assert.ok(node.db.indexWarmupRetryTimer);
  ratio = 0;
  node.startIndexWarmup(); await settled(node);
  assert.equal(node.db.indexWarmupRetryTimer, null);
  node.db.dispose(); t.mock.timers.tick(60_000);
  assert.equal(node.startIndexWarmup(), 0);
  assert.equal(node.db.dbs.size, 0);
});

test("explicit awaitIndexes does not cause a second automatic rebuild", { timeout: 5000 }, async (t) => {
  const node = fixture(t), gate = holdFirst(t, node);
  node.startIndexWarmup(); await gate.entered;
  const awaited = node.awaitIndexes("test", "c1");
  gate.release(); await awaited; await settled(node);
  assert.equal(gate.scheduled.filter((name) => name === "field-index:c1:kind").length, 1);
  assert.equal(gate.scheduled.filter((name) => name === "column:c1:score").length, 1);
  assert.equal(node.db.indexWarmupPending.size, 0);
});

test("failed indexes stay failed but do not prevent other collections from warming", { timeout: 5000 }, async (t) => {
  const node = fixture(t, { count: 2 });
  const collection = node.db.getCollection("test", "c0"), read = collection.store.readForQuery.bind(collection.store);
  let fail = true;
  t.mock.method(collection.store, "readForQuery", (...args) => {
    if (fail) { fail = false; throw new Error("injected field reader failure"); }
    return read(...args);
  });
  node.startIndexWarmup(); await settled(node);
  assert.equal(collection.fieldBuilds.get("kind").status, "error");
  assert.equal(node.db.getCollection("test", "c1").indexes.size, 1);
  assert.equal(node.count("test", "c0", { kind: 1 }), 11);
  assert.equal(node.db.indexWarmupPending.size, 0);
  collection.scheduleIndexBuildsFromMeta(); await node.awaitIndexes("test", "c0");
  assert.equal(collection.fieldBuilds.size, 0);
  assert.equal(collection.indexes.size, 1);
});

test("deleting active and pending collections never revives or stalls the remaining queue", { timeout: 5000 }, async (t) => {
  const node = fixture(t), gate = holdFirst(t, node);
  node.startIndexWarmup(); await gate.entered;
  node.removeCollection("test", "c0"); node.removeCollection("test", "c1");
  gate.release(); await settled(node);
  assert.equal(node.db.getCollection("test", "c0"), null);
  assert.equal(node.db.getCollection("test", "c1"), null);
  assert.equal(node.db.getCollection("test", "c3").indexes.size, 1);
  assert.equal(node.db.indexWarmupPending.size, 0);
});

test("disposing an active warmup cancels the queue without admitting another collection", { timeout: 5000 }, async (t) => {
  const node = fixture(t), gate = holdFirst(t, node);
  node.startIndexWarmup(); await gate.entered;
  node.db.dispose(); gate.release(); await settled(node);
  assert.equal(node.db.derivedStateScheduler.closed, true);
  assert.equal(node.db.derivedStateScheduler.stats().active, 0);
  assert.equal(node.db.derivedStateScheduler.stats().queued, 0);
  assert.equal(gate.scheduled.length, 2);
  assert.equal(node.startIndexWarmup(), 0);
});

test("warmup pauses during a new bulk load and resumes after its explicit start", { timeout: 5000 }, async (t) => {
  const node = fixture(t, { count: 2 }), gate = holdFirst(t, node);
  node.startIndexWarmup(); await gate.entered;
  node.db.beginBulkLoad();
  node.createCollection("test", "later", meta); node.insertManyCount("test", "later", rows());
  gate.release(); await settled(node);
  assert.equal(node.db.getCollection("test", "c1").indexBuildPending, true);
  assert.equal(node.startIndexWarmup(), 0);
  node.db.endBulkLoad(); node.startIndexWarmup(); await settled(node);
  assert.equal(node.db.indexWarmupPending.size, 0);
  assert.equal(node.db.getCollection("test", "later").indexes.size, 1);
});

test("metadata changes, deletes, writes and replicated deltas stay correct across collection handovers", { timeout: 5000 }, async (t) => {
  const node = fixture(t, { count: 3 }), gate = holdFirst(t, node);
  node.startIndexWarmup(); await gate.entered;
  node.replaceManyCount("test", "c0", [{ _id: "0", kind: 9, score: 100 }]);
  node.removeMany("test", "c0", ["1"]);
  node.setCollectionMeta("test", "c1", { indexes: ["tag"], columns: ["score"] });
  node.applyRemote("other", [{ kind: "putObj", db: "test", coll: "c2", id: "remote", value: { kind: 9, score: 77 },
    from: "other", seq: 1, ts: { c: 1000, n: "other" }, shard: "default" }]);
  gate.release(); await settled(node);
  assert.equal(node.count("test", "c0", { kind: 9 }), 1);
  assert.deepEqual(node.aggregate("test", "c0", {}, { fields: { sum: { $sum: "score" } } }), [{ sum: 627 }]);
  assert.deepEqual([...node.db.getCollection("test", "c1").indexes.keys()], ["tag"]);
  assert.equal(node.count("test", "c1", { tag: 1 }), 16);
  assert.equal(node.count("test", "c2", { kind: 9 }), 1);
  assert.deepEqual(node.aggregate("test", "c2", {}, { fields: { sum: { $sum: "score" } } }), [{ sum: 605 }]);
});

test("server startup warms all restored collections without an explicit per-collection await", { timeout: 5000 }, async (t) => {
  const source = fixture(t), storage = new MemoryObjectStorage();
  await new PersistenceManager({ node: source, storage, flushMs: 0, snapshotMs: 0 }).checkpoint();
  const node = new CRDTNode({ id: "restored" });
  const persistence = new PersistenceManager({ node, storage, flushMs: 0, snapshotMs: 0 });
  await persistence.restore();
  const states = await startTestServers([{ node, persistence, auth: false, bootstrapLogger: null }]);
  t.after(() => closeTestServers(states));
  await settled(node);
  assert.equal(node.db.indexWarmupPending.size, 0);
  assert.equal(node.db.indexWarmupRetryTimer, null);
  for (let i = 0; i < 4; i++) {
    assert.equal(node.db.getCollection("test", `c${i}`).indexes.size, 1);
    assert.equal(node.db.getCollection("test", `c${i}`).columns.get("score").ready, true);
    const response = await fetch(`${states[0].url}/api/test/c${i}/search`, { method: "POST",
      headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(1000),
      body: JSON.stringify({ $aggregate: { fields: { sum: { $sum: "score" }, count: { $count: true } } } }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [{ sum: 528, count: 33 }]);
  }
});
