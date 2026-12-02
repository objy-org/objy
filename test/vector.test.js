import { test } from "node:test";
import assert from "node:assert/strict";
import { CRDTNode, localPeer } from "../src/crdt.js";
import { MemoryObjectStorage } from "../src/object-storage.js";
import { PersistenceManager } from "../src/persistence.js";
import { HNSWIndex } from "../src/hnsw.js";
import { Store } from "../src/store.js";

for (const [name, vector, field] of [
  ["default", undefined, "_vec"], ["custom", { field: "embedding" }, "embedding"], ["disabled", false, null],
]) test(`write preparation is read-only and preserves ${name} vector behavior`, (t) => {
  const store = new Store({ vector });
  const node = new CRDTNode({ id: "prepare-vectors", writeMode: "primary", vector });
  t.after(() => { store.dispose(); node.db.dispose(); });
  const value = { title: "new", [field || "_vec"]: field ? [1, 0] : "ordinary value" };
  assert.equal(store.preserveVector("app", "docs", "doc", value), value);
  assert.equal(store.validateWriteValue("app", "docs", value), value);
  if (field) {
    for (const invalid of [[], [1, "invalid"], [Infinity]]) {
      assert.throws(() => store.validateWriteValue("app", "docs", { [field]: invalid }), /must be an array of finite numbers/);
    }
    assert.deepEqual(store.validateWriteValue("app", "docs", { [field]: null }), { [field]: null });
    assert.throws(() => node.replaceManyCount("invalid", "docs", [
      { _id: "valid", [field]: [1, 0] }, { _id: "invalid", [field]: [] },
    ]), /must be an array of finite numbers/);
    assert.equal(node.db.getCollection("invalid", "docs"), null);
    assert.deepEqual(node.listDatabases(), []);
    assert.equal(node.seq, 0);
  }
  assert.equal(store.dbs.size, 0);
  for (const [database, collection] of [["missing", "docs"], ["app", "missing"]]) {
    node.createCollection("app", "docs");
    const before = node.listDatabases();
    for (const write of [node.replaceManyCount.bind(node), node.updateMany.bind(node)]) {
      assert.throws(() => write(database, collection, [{ ...value, _id: "doc" }], [
        { database, collection, id: "doc", version: "a".repeat(43) },
      ]), { status: 412 });
      assert.deepEqual(node.listDatabases(), before);
      assert.deepEqual(node.listCollections("app"), ["docs"]);
      assert.equal(node.db.getCollection(database, collection), null);
      assert.equal(node.seq, 0);
    }
  }
  assert.equal(node.replaceManyCount("upsert", "docs", [{ ...value, _id: "doc" }]), 1);
  assert.deepEqual(node.get("upsert", "docs", "doc"), field ? { _id: "doc", title: "new" } : { _id: "doc", ...value });
  assert.deepEqual(node.getVector("upsert", "docs", "doc"), field ? [1, 0] : null);
  node.updateMany("upsert", "docs", [{ _id: "doc", title: "changed" }]);
  assert.deepEqual(node.getVector("upsert", "docs", "doc"), field ? [1, 0] : null);
  if (field) {
    const seq = node.seq;
    assert.throws(() => node.replace("upsert", "docs", "doc", { [field]: [] }), /must be an array of finite numbers/);
    assert.equal(node.seq, seq);
    assert.deepEqual(node.getVector("upsert", "docs", "doc"), [1, 0]);
    node.replace("upsert", "docs", "doc", { [field]: null });
    assert.equal(node.getVector("upsert", "docs", "doc"), null);
  }
});

test("vectors are stored outside returned objects and searched through warmed HNSW", async () => {
  const node = new CRDTNode({ id: "vector-node" });

  node.insertMany("app", "docs", [
    { _id: "a", title: "alpha", status: "active", _vec: [1, 0, 0] },
    { _id: "b", title: "beta", status: "active", _vec: [0.9, 0.1, 0] },
    { _id: "c", title: "gamma", status: "archived", _vec: [0, 1, 0] },
  ]);

  assert.deepEqual(node.get("app", "docs", "a"), {
    _id: "a",
    title: "alpha",
    status: "active",
  });
  assert.deepEqual(node.getVector("app", "docs", "a"), [1, 0, 0]);
  assert.throws(
    () => node.vectorSearch("app", "docs", [1, 0, 0], 2),
    (err) => err.status === 503 && /vector index warming/.test(err.message),
  );
  await node.awaitVectorIndexes();

  const hits = node.vectorSearch("app", "docs", [1, 0, 0], 2);
  assert.deepEqual(hits.map((hit) => hit._id), ["a", "b"]);
  assert.ok(hits[0]._score > hits[1]._score);

  const filtered = node.rankVectorRows(
    "app",
    "docs",
    node.find("app", "docs", { status: "active" }),
    [0, 1, 0],
    2,
  );
  assert.deepEqual(filtered.map((row) => row._id), ["b", "a"]);
  assert.equal(filtered[0]._score > filtered[1]._score, true);
});

test("vector writes validate, preserve on ordinary replace, and remove explicitly", () => {
  const node = new CRDTNode({ id: "vector-node" });

  assert.throws(
    () => node.insert("app", "docs", { _id: "bad", _vec: [1, "not-a-number"] }),
    /_vec must be an array of finite numbers/,
  );
  assert.equal(node.get("app", "docs", "bad"), undefined);

  node.insert("app", "docs", { _id: "doc", title: "first", _vec: [1, 0] });
  node.replace("app", "docs", "doc", { title: "second" });
  assert.deepEqual(node.get("app", "docs", "doc"), { _id: "doc", title: "second" });
  assert.deepEqual(node.getVector("app", "docs", "doc"), [1, 0]);

  node.update("app", "docs", "doc", { _vec: [0, 1] });
  assert.deepEqual(node.getVector("app", "docs", "doc"), [0, 1]);

  node.update("app", "docs", "doc", { _vec: null });
  assert.equal(node.getVector("app", "docs", "doc"), null);
  assert.deepEqual(node.vectorSearch("app", "docs", [0, 1], 1), []);
});

test("HNSW removal physically releases graph nodes", () => {
  const vectors = new Map([
    ["a", [1, 0]],
    ["b", [0, 1]],
  ]);
  const index = new HNSWIndex({ getVec: (id) => vectors.get(id) });
  index.insert("a", vectors.get("a"));
  index.insert("b", vectors.get("b"));
  assert.equal(index.nodes.size, 2);

  vectors.delete("a");
  index.remove("a");
  assert.equal(index.nodes.size, 1);
  for (const node of index.nodes.values()) {
    assert.equal(node.neighbors.every((neighbors) => !neighbors.includes("a")), true);
  }
});

test("HNSW can reach an isolated nearest vector with a full search budget across deterministic builds", () => {
  const random = Math.random;
  try {
    for (let seed = 1; seed <= 12; seed++) {
      let state = seed;
      Math.random = () => ((state = Math.imul(state, 1664525) + 1013904223 >>> 0) + 1) / 4294967297;
      const vectors = new Map();
      const index = new HNSWIndex({ getVec: (id) => vectors.get(id) });
      for (let i = 0; i < 1000; i++) {
        const value = i === 0 ? [1, 0, 0, 0] : [0, 1, i / 1000, 0];
        vectors.set(String(i), value);
        index.insert(String(i), value);
      }
      const result = index.search([1, 0, 0, 0], 5, 1000);
      assert.equal(result[0].id, "0", `isolated nearest vector, seed ${seed}`);
      assert.equal(result[0].dist, 0);
      assert.equal(new Set(result.map((row) => row.id)).size, 5);
    }
  } finally { Math.random = random; }
});

test("replication carries vectors in object ops and rebuilds local vector indexes", async () => {
  const source = new CRDTNode({ id: "source" });
  const replica = new CRDTNode({ id: "replica" });
  replica.addPeer(localPeer(source));

  source.insert("app", "docs", { _id: "doc", title: "replicated", _vec: [0, 1, 0] });
  await replica.syncAll();

  assert.deepEqual(replica.get("app", "docs", "doc"), { _id: "doc", title: "replicated" });
  assert.deepEqual(replica.getVector("app", "docs", "doc"), [0, 1, 0]);
  await replica.awaitVectorIndexes();
  assert.deepEqual(replica.vectorSearch("app", "docs", [0, 1, 0], 1).map((hit) => hit._id), ["doc"]);
});

test("snapshots persist vectors but not vector indexes", async () => {
  const storage = new MemoryObjectStorage();
  const node = new CRDTNode({ id: "snapshot-writer" });
  const persistence = new PersistenceManager({ node, storage, segmentBytes: 1024 });

  node.insertMany("app", "docs", [
    { _id: "near", title: "near", _vec: [1, 0] },
    { _id: "far", title: "far", _vec: [0, 1] },
  ]);
  const snapshotRows = [...node.db.collection("app", "docs").snapshotObjects()];
  const nearSnapshot = snapshotRows.find((row) => row.id === "near");
  nearSnapshot.value.title = "changed";
  nearSnapshot.value._vec[0] = 99;
  assert.deepEqual(node.get("app", "docs", "near"), { _id: "near", title: "near" });
  assert.deepEqual(node.getVector("app", "docs", "near"), [1, 0]);

  await node.awaitVectorIndexes();
  node.vectorSearch("app", "docs", [1, 0], 1);
  await persistence.checkpoint();

  const keys = await storage.list("objydb/");
  assert.equal(keys.some((key) => /hnsw|vector-index/i.test(key)), false);

  const segmentKey = keys.find((key) => key.includes("/snapshots/") && key.endsWith(".jsonl") && key.includes("segment-"));
  assert.ok(segmentKey);
  const rows = (await storage.get(segmentKey)).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(rows.find((row) => row.id === "near").value._vec, [1, 0]);

  const fresh = new CRDTNode({ id: "fresh" });
  const restored = await new PersistenceManager({ node: fresh, storage }).restore();
  assert.equal(restored.snapshotObjects, 2);
  assert.deepEqual(fresh.get("app", "docs", "near"), { _id: "near", title: "near" });
  assert.throws(
    () => fresh.vectorSearch("app", "docs", [1, 0], 1),
    (err) => err.status === 503 && /vector index warming/.test(err.message),
  );
  await fresh.awaitVectorIndexes();
  assert.deepEqual(fresh.vectorSearch("app", "docs", [1, 0], 1).map((hit) => hit._id), ["near"]);
});
