import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CRDTNode } from "../src/crdt.js";
import { createAuthService } from "../src/auth.js";
import { normalizeConfig } from "../src/config.js";
import { startServer, shardMapFromHttp, createObjectHookRegistry } from "../src/server.js";
import { ShardRequestRouter } from "../src/shard-router.js";
import { MemoryObjectStorage } from "../src/object-storage.js";
import { FileService } from "../src/files.js";
import { ndjsonReadable } from "../src/ndjson.js";
import { PersistenceManager } from "../src/persistence.js";

const SECRET = "primary-writer-test";
const DATABASE = "test";
const COLLECTION = "items";
const BASE = `/api/${DATABASE}/${COLLECTION}/object`;
const SHARDS = ["s0", "s1"];
const NODE_IDS = ["primary-0", "replica-0", "primary-1", "replica-1"];

function mapFor(peers = NODE_IDS.map((nodeId) => ({ nodeId }))) {
  return { shards: { s0: { peers: peers.slice(0, 2) }, s1: { peers: peers.slice(2, 4) } } };
}

function unitNode(t, options = {}) {
  const node = new CRDTNode({ id: NODE_IDS[0], shardMap: mapFor(), writeMode: "primary", ...options });
  t.after(() => node.db.dispose());
  return node;
}

function idForShard(node, shard, prefix, database = DATABASE, collection = COLLECTION) {
  for (let i = 0; i < 10_000; i++) {
    const id = `${prefix}-${i}`;
    if (node.shardForObject(database, collection, id) === shard) return id;
  }
  assert.fail(`no id found for ${shard}`);
}

async function closeState(state) {
  await state.migration.stop();
  await state.replication.stop();
  state.server.closeAllConnections();
  if (state.server.listening) await new Promise((resolve) => state.server.close(resolve));
}

async function clusterFixture(t, { hooks, auth = false } = {}) {
  const states = [];
  const storage = new MemoryObjectStorage();
  t.after(async () => {
    for (const state of states) {
      await closeState(state);
      state.node.db.dispose();
    }
  });
  for (const [index, id] of NODE_IDS.entries()) {
    const node = new CRDTNode({ id, shardMap: mapFor(), retainOps: 10_000,
      ...(index % 2 === 0 ? { writeMode: "primary" } : {}) });
    const state = await startServer({ node, port: 0, auth, clusterSecret: SECRET,
      ...(index % 2 ? { writeMode: "primary" } : {}),
      files: new FileService({ storage, prefix: "files", storageName: "memory" }),
      objectHooks: hooks?.(index), forwardTimeoutMs: 500, bootstrapLogger: null,
      environment: { OBJYDB_ADMIN_PASSWORD: "primary-test-password" },
    });
    state.url = node.url = `http://127.0.0.1:${state.port}`;
    state.replication.enabled = false;
    states.push(state);
  }
  const map = mapFor(states.map(({ node, url }) => ({ nodeId: node.id, url })));
  for (const state of states) state.node.replaceShardMap(shardMapFromHttp(map, state.node.id, { secret: SECRET }));
  const sync = async () => {
    for (const state of states) {
      await state.node.syncAll();
      assert.deepEqual(state.node.lastSyncFailures, []);
    }
  };
  return { states, storage, sync };
}

async function request(state, method, path = BASE, body, { streaming = false, headers = {} } = {}) {
  const response = await fetch(`${state.url}${path}`, {
    method, signal: AbortSignal.timeout(5000),
    headers: { ...(body === undefined ? {} : { "content-type": streaming ? "application/x-ndjson" : "application/json" }),
      ...(streaming ? { prefer: "return=minimal" } : {}), ...headers },
    ...(body === undefined ? {} : { body: streaming ? ndjsonReadable(body) : JSON.stringify(body) }),
    ...(streaming ? { duplex: "half" } : {}),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

function expectStatus(result, status) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result.body;
}

function assertOrigins(states) {
  for (const [index, { node }] of states.entries()) {
    if (index % 2) assert.equal(node.seq, 0, `${node.id} must not originate writes`);
    assert.equal(node.log.length, node.seq);
    for (const op of node.log) {
      assert.equal(op.from, node.id);
      assert.equal(op.shard, SHARDS[Math.floor(index / 2)]);
      assert.equal(node.canWriteShard(op.shard), true);
    }
  }
}

function assertPrimaryOnly(states, objects) {
  for (const object of objects) {
    const shard = states[0].node.shardForObject(DATABASE, COLLECTION, object._id);
    const primary = SHARDS.indexOf(shard) * 2;
    for (const [index, { node }] of states.entries()) {
      assert.deepEqual(node.get(DATABASE, COLLECTION, object._id), index === primary ? object : undefined,
        `${node.id}/${object._id}`);
    }
  }
  assertOrigins(states);
}

test("write mode defaults to multiwriter and rejects unsupported values", async (t) => {
  assert.equal(normalizeConfig({}, null, {}, { requireNode: false }).cluster.writeMode, "multiwriter");
  for (const writeMode of ["primary", "multiwriter"]) {
    assert.equal(normalizeConfig({ cluster: { writeMode } }, null, {}, { requireNode: false }).cluster.writeMode, writeMode);
  }
  for (const writeMode of [null, "invalid", "PRIMARY"]) {
    assert.throws(() => new CRDTNode({ writeMode }), /cluster.writeMode/);
    assert.throws(() => normalizeConfig({ cluster: { writeMode } }, null, {}, { requireNode: false }), /cluster.writeMode/);
    await assert.rejects(startServer({ writeMode, auth: false, bootstrapLogger: null }), /cluster.writeMode/);
  }
  const node = unitNode(t, { id: NODE_IDS[1], writeMode: undefined });
  assert.equal(node.writeMode, "multiwriter");
  assert.equal(node.canWriteShard("s0"), true);
  node.insert(DATABASE, COLLECTION, { _id: idForShard(node, "s0", "multiwriter") });
});

test("primary selection uses literal shard peers, node identities and explicit empty maps", (t) => {
  for (const withUrls of [false, true]) {
    const peers = NODE_IDS.map((nodeId, index) => ({ nodeId, ...(withUrls ? { url: `http://node-${index}.invalid` } : {}) }));
    for (const [index, id] of NODE_IDS.entries()) {
      const node = unitNode(t, { id, url: peers[index].url, shardMap: mapFor(peers) });
      for (const [shardIndex, shard] of SHARDS.entries()) {
        assert.equal(node.canWriteShard(shard), index === shardIndex * 2);
        if (index !== shardIndex * 2) assert.throws(() => node.assertCanWriteShard(shard), { status: 503, code: "WRITE_PRIMARY_REQUIRED" });
      }
    }
  }
  const mixed = { shards: { default: { peers: [{ nodeId: "default", url: "http://default.invalid" }] },
    named: { peers: [{ nodeId: "named", url: "http://named.invalid" }] } } };
  const named = unitNode(t, { id: "named", url: "http://named.invalid", shardMap: mixed });
  const fallback = unitNode(t, { id: "default", url: "http://default.invalid", shardMap: mixed });
  assert.equal(named.canWriteShard("named"), true);
  assert.equal(named.isPrimaryForShard("named"), true);
  assert.equal(fallback.canWriteShard("named"), false);
  assert.equal(fallback.isPrimaryForShard("named"), false);
  assert.deepEqual(fallback.routingPeersForShard("named", { write: true }).map((peer) => peer.nodeId), ["named"]);
  for (const shardMap of [{ shards: {} }, { shards: { empty: { peers: [] } } }]) {
    const node = unitNode(t, { shardMap });
    const standalone = Object.keys(shardMap.shards).length === 0;
    assert.equal(node.canWriteShard(standalone ? "default" : "empty"), standalone);
    const write = () => node.insert(DATABASE, COLLECTION, { _id: "empty-map" });
    if (standalone) assert.doesNotThrow(write);
    else assert.throws(write, { status: 503, code: "WRITE_PRIMARY_REQUIRED" });
  }
});

test("the central guard rejects mixed-shard bulks before any data, log or notification is applied", (t) => {
  const node = unitNode(t);
  const local = idForShard(node, "s0", "local");
  const remote = idForShard(node, "s1", "remote");
  const initial = [local, remote].map((_id) => ({ _id, value: "before" }));
  node.applyRemote("seed", initial.map(({ _id, ...value }, index) => ({ kind: "putObj", db: DATABASE, coll: COLLECTION,
    id: _id, value, ts: { c: index + 1, n: "seed" }, from: "seed", seq: index + 1 })));
  let notifications = 0;
  node.onChange(() => notifications++);
  for (const ids of [[local, remote], [remote, local]]) {
    const objects = ids.map((_id) => ({ _id, value: "after" }));
    const inserts = ids.map((id) => ({ _id: idForShard(node, node.shardForObject(DATABASE, COLLECTION, id), `new-${id}`) }));
    const attempts = [
      () => node.insertMany(DATABASE, COLLECTION, inserts),
      () => node.insertManyCount(DATABASE, COLLECTION, inserts),
      () => node.replaceMany(DATABASE, COLLECTION, objects),
      () => node.replaceManyCount(DATABASE, COLLECTION, objects),
      () => node.updateMany(DATABASE, COLLECTION, objects),
      () => node.removeMany(DATABASE, COLLECTION, ids),
      () => node._commitLocalOps(ids.map((id) => ({ kind: "putObj", db: DATABASE, coll: COLLECTION, id,
        shard: "s0", value: { forged: true }, ts: node.nextTs() }))),
    ];
    for (const attempt of attempts) {
      assert.throws(attempt, { status: 503, code: "WRITE_PRIMARY_REQUIRED" });
      assert.deepEqual(node.getMany(DATABASE, COLLECTION, [local, remote]), initial);
      assert.equal(node.count(DATABASE, COLLECTION), 2);
      assert.equal(node.seq, 0);
      assert.deepEqual(node.log, []);
      assert.equal(notifications, 0);
    }
  }
});

for (const writeMode of ["multiwriter", "primary"]) {
  test(`default and named shards keep independent reads, writes and replication (${writeMode})`, async (t) => {
    const { states, sync } = await clusterFixture(t);
    const map = { shards: {
      default: { peers: states.slice(0, 2).map(({ url }) => ({ url })) },
      named: { peers: states.slice(2).map(({ url }) => ({ url })) },
    } };
    for (const { node } of states) {
      node.writeMode = writeMode;
      node.replaceShardMap(shardMapFromHttp(map, node.id, { secret: SECRET }));
    }
    assert.equal(states[0].node.ownsShard("named"), false);
    assert.deepEqual(states[0].node.peersForShard("named").map(({ url }) => url), states.slice(2).map(({ url }) => url));
    const object = { _id: idForShard(states[0].node, "named", "independent"), value: 42 };
    expectStatus(await request(states[0], "POST", BASE, object), 201);
    await sync();
    for (const [index, state] of states.entries()) {
      assert.deepEqual(state.node.get(DATABASE, COLLECTION, object._id), index >= 2 ? object : undefined);
      assert.deepEqual(expectStatus(await request(state, "GET", `${BASE}/${object._id}`), 200), object);
      assert.deepEqual(expectStatus(await request(state, "GET"), 200), [object]);
    }
    assert.equal(states[0].node.seq, 0);
    assert.equal(states[1].node.seq, 0);
  });
}

test("routing distinguishes replica reads from primary writes and groups by write authority", async (t) => {
  const { states } = await clusterFixture(t);
  const objects = SHARDS.map((shard) => ({ _id: idForShard(states[0].node, shard, "routing") }));
  for (const [index, { node }] of states.entries()) {
    assert.equal(node.writeMode, "primary");
    const router = new ShardRequestRouter({ node, clusterSecret: SECRET });
    for (const [shardIndex, shard] of SHARDS.entries()) {
      for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
        assert.equal(router.shouldHandleObjectLocally({ method, headers: {} }, DATABASE, COLLECTION, objects[shardIndex]._id),
          method === "GET" || method === "HEAD" ? Math.floor(index / 2) === shardIndex : index === shardIndex * 2);
      }
      const expected = index === shardIndex * 2 ? [] : [states[shardIndex * 2].url];
      assert.deepEqual(node.routingPeersForShard(shard, { write: true }).map((peer) => peer.url), expected);
      assert.deepEqual(node.routingPeersForShard(shard).map((peer) => peer.url),
        states.slice(shardIndex * 2, shardIndex * 2 + 2).filter((state) => state.node !== node).map((state) => state.url));
    }
    assert.deepEqual(router.groupByShard({ headers: {} }, DATABASE, COLLECTION, objects, (item) => item._id)
      .map(({ shard, local }) => ({ shard, local })), SHARDS.map((shard, shardIndex) => ({ shard, local: index === shardIndex * 2 })));
  }
});

test("single CRUD through every API uses the primary even on its stale owning replica", async (t) => {
  const { states, sync } = await clusterFixture(t);
  for (const [ingress, state] of states.entries()) for (const shard of SHARDS) {
    const id = idForShard(state.node, shard, `single-${ingress}`);
    let expected = { _id: id, value: "created", keep: true };
    assert.deepEqual(expectStatus(await request(state, "POST", BASE, expected), 201), expected);
    assertPrimaryOnly(states, [expected]);
    expected = { ...expected, value: "patched", extra: true };
    assert.deepEqual(expectStatus(await request(state, "PATCH", `${BASE}/${id}`, { $set: { value: "patched", extra: true } }), 200), expected);
    assertPrimaryOnly(states, [expected]);
    expected = { _id: id, replaced: true };
    assert.deepEqual(expectStatus(await request(state, "PUT", `${BASE}/${id}`, expected), 200), expected);
    assertPrimaryOnly(states, [expected]);
    await sync();
    for (const reader of states) assert.deepEqual(expectStatus(await request(reader, "GET", `${BASE}/${id}`), 200), expected);
    expectStatus(await request(state, "DELETE", `${BASE}/${id}`), 204);
    await sync();
    for (const reader of states) expectStatus(await request(reader, "GET", `${BASE}/${id}`), 404);
    assertOrigins(states);
  }
});

for (const streaming of [false, true]) {
  test(`${streaming ? "NDJSON minimal" : "JSON"} bulk CRUD through every API writes only shard primaries`, async (t) => {
    const { states, sync } = await clusterFixture(t);
    for (const [ingress, state] of states.entries()) {
      let objects = ["s0", "s1", "s0", "s1"].map((shard, index) => ({
        _id: idForShard(state.node, shard, `bulk-${ingress}-${index}`), value: index, keep: true,
      }));
      const options = { streaming };
      const created = expectStatus(await request(state, "POST", BASE, objects, options), 201);
      assert.equal(created.inserted, objects.length);
      if (streaming) assert.deepEqual(created, { inserted: objects.length });
      else assert.deepEqual(created.items, objects);
      assertPrimaryOnly(states, objects);
      const patches = objects.map(({ _id }) => ({ _id, $set: { patched: true }, $unset: ["value"] }));
      const patched = expectStatus(await request(state, "PATCH", BASE, patches, options), 200);
      assert.equal(patched.updated, objects.length);
      assert.deepEqual(patched.skipped, streaming ? 0 : []);
      objects = objects.map(({ _id, keep }) => ({ _id, keep, patched: true }));
      assertPrimaryOnly(states, objects);
      objects = objects.map(({ _id }) => ({ _id, replaced: true }));
      const replaced = expectStatus(await request(state, "PUT", BASE, objects, options), 200);
      assert.equal(replaced.replaced, objects.length);
      assertPrimaryOnly(states, objects);
      await sync();
      for (const reader of states) {
        const query = encodeURIComponent(JSON.stringify({ _id: { $in: objects.map((object) => object._id) } }));
        const found = expectStatus(await request(reader, "GET", `${BASE}?q=${query}`), 200);
        assert.deepEqual(found.sort((a, b) => a._id.localeCompare(b._id)), [...objects].sort((a, b) => a._id.localeCompare(b._id)));
      }
      const ids = objects.map((object) => object._id);
      const deleted = expectStatus(await request(state, "DELETE", BASE, streaming ? ids.map((_id) => ({ _id })) : { ids }, options), 200);
      assert.equal(deleted.deleted, objects.length);
      assert.deepEqual(deleted.skipped, streaming ? 0 : []);
      await sync();
      for (const { node } of states) for (const id of ids) assert.equal(node.get(DATABASE, COLLECTION, id), undefined);
      assertOrigins(states);
    }
  });
}

test("concurrent disjoint PATCHes through all APIs preserve every field", async (t) => {
  const { states, sync } = await clusterFixture(t);
  const objects = SHARDS.map((shard) => ({ _id: idForShard(states[0].node, shard, "concurrent"), initial: true }));
  expectStatus(await request(states[1], "POST", BASE, objects), 201);
  const expected = objects.map((object) => ({ ...object }));
  const pending = [];
  for (let i = 0; i < 24; i++) for (const [index, object] of objects.entries()) {
    const field = `field${i}`;
    expected[index][field] = i;
    const patch = { _id: object._id, $set: { [field]: i } };
    const mode = i % 3;
    pending.push(request(states[i % states.length], "PATCH", mode === 0 ? `${BASE}/${object._id}` : BASE,
      mode === 0 ? { $set: patch.$set } : [patch], { streaming: mode === 2 }));
  }
  for (const response of await Promise.all(pending)) expectStatus(response, 200);
  assertPrimaryOnly(states, expected);
  await sync();
  for (const state of states) for (const object of expected) {
    assert.deepEqual(expectStatus(await request(state, "GET", `${BASE}/${object._id}`), 200), object);
  }
});

test("write eligibility is checked again after waiting for persistence capacity", async (t) => {
  const { states } = await clusterFixture(t);
  const { node, auth } = states[0];
  let release, entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const capacity = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  auth.durability.withCapacity = async (apply) => {
    entered();
    await capacity;
    return apply(true);
  };
  const id = idForShard(node, "s0", "waiting");
  const pending = request(states[0], "POST", BASE, { _id: id, value: 1 });
  await waiting;
  node.removePeerFromShard({ shard: "s0", peer: { url: node.url } });
  release();
  expectStatus(await pending, 503);
  assert.equal(node.seq, 0);
  assert.equal(node.get(DATABASE, COLLECTION, id), undefined);
});

test("primary loss rejects writes without replica fallback while reads remain available", async (t) => {
  const { states, sync } = await clusterFixture(t);
  const id = idForShard(states[0].node, "s0", "outage");
  const object = { _id: id, value: "before" };
  expectStatus(await request(states[1], "POST", BASE, object), 201);
  await sync();
  await closeState(states[0]);
  const before = states.map(({ node }) => node.seq);
  for (const state of states.slice(1)) {
    for (const [method, path, body, streaming] of [
      ["POST", BASE, { _id: idForShard(state.node, "s0", `blocked-${state.node.id}`) }, false],
      ["PUT", `${BASE}/${id}`, { value: "bad" }, false],
      ["PATCH", `${BASE}/${id}`, { $set: { value: "bad" } }, false],
      ["DELETE", `${BASE}/${id}`, undefined, false],
      ...[false, true].flatMap((stream) => [
        ["POST", BASE, [{ _id: idForShard(state.node, "s0", `bulk-blocked-${stream}`) }], stream],
        ["PUT", BASE, [{ _id: id, value: "bad" }], stream],
        ["PATCH", BASE, [{ _id: id, $set: { value: "bad" } }], stream],
        ["DELETE", BASE, stream ? [{ _id: id }] : { ids: [id] }, stream],
      ]),
    ]) expectStatus(await request(state, method, path, body, { streaming }), 503);
    assert.deepEqual(expectStatus(await request(state, "GET", `${BASE}/${id}`), 200), object);
    const query = encodeURIComponent(JSON.stringify({ _id: id }));
    assert.deepEqual(expectStatus(await request(state, "GET", `${BASE}?q=${query}`), 200), [object]);
  }
  assert.deepEqual(states.map(({ node }) => node.seq), before);
  assert.deepEqual(states[1].node.get(DATABASE, COLLECTION, id), object);
  const healthy = { _id: idForShard(states[2].node, "s1", "healthy"), value: 1 };
  expectStatus(await request(states[1], "POST", BASE, healthy), 201);
  assert.deepEqual(states[2].node.get(DATABASE, COLLECTION, healthy._id), healthy);
  assertOrigins(states);
});

test("applyRemote is allowed on an owning nonprimary without originating local operations", async (t) => {
  const { states } = await clusterFixture(t);
  const [primary, replica] = states;
  const id = idForShard(primary.node, "s0", "remote-apply");
  primary.node.insert(DATABASE, COLLECTION, { _id: id, value: 1 });
  assert.equal(replica.node.ownsShard("s0"), true);
  assert.equal(replica.node.canWriteShard("s0"), false);
  assert.equal(replica.node.applyRemote(primary.node.id, structuredClone(primary.node.log)), 1);
  assert.deepEqual(replica.node.get(DATABASE, COLLECTION, id), { _id: id, value: 1 });
  for (const apply of [
    () => replica.node.insert(DATABASE, COLLECTION, { _id: idForShard(replica.node, "s0", "forbidden-insert") }),
    () => replica.node.update(DATABASE, COLLECTION, id, { value: 2 }),
    () => replica.node.replace(DATABASE, COLLECTION, id, { value: 2 }),
    () => replica.node.remove(DATABASE, COLLECTION, id),
  ]) {
    assert.throws(apply, { status: 503, code: "WRITE_PRIMARY_REQUIRED" });
    assert.deepEqual(replica.node.get(DATABASE, COLLECTION, id), { _id: id, value: 1 });
    assert.equal(replica.node.count(DATABASE, COLLECTION), 1);
  }
  primary.node.update(DATABASE, COLLECTION, id, { value: 3 });
  assert.equal(replica.node.applyRemote(primary.node.id, structuredClone(primary.node.log.slice(1))), 1);
  assert.equal(replica.node.get(DATABASE, COLLECTION, id).value, 3);
  primary.node.remove(DATABASE, COLLECTION, id);
  assert.equal(replica.node.applyRemote(primary.node.id, structuredClone(primary.node.log.slice(2))), 1);
  assert.equal(replica.node.get(DATABASE, COLLECTION, id), undefined);
  assert.equal(replica.node.seq, 0);
  assert.deepEqual(replica.node.log, []);
});

async function multipartRequest(state, method, path, object, content) {
  const form = new FormData();
  form.set("object", new Blob([JSON.stringify(object)], { type: "application/json" }));
  form.set("file", new Blob([content], { type: "text/plain" }), "note.txt");
  const response = await fetch(`${state.url}${path}`, { method, body: form, signal: AbortSignal.timeout(5000) });
  return { status: response.status, body: await response.json() };
}

test("file CRUD through nonprimaries uses shared memory blobs and only primary object origins", async (t) => {
  const { states, storage, sync } = await clusterFixture(t);
  for (const [ingress, state] of states.entries()) for (const [shardIndex, shard] of SHARDS.entries()) {
    if (ingress === shardIndex * 2) continue;
    const id = idForShard(state.node, shard, `file-${ingress}`);
    const path = `${BASE}/${id}`;
    const created = expectStatus(await multipartRequest(state, "POST", BASE, { _id: id, name: "old.txt" }, "original bytes"), 201);
    assert.equal(created._file.storage, "memory");
    assertPrimaryOnly(states, [created]);
    const replaced = expectStatus(await multipartRequest(state, "PUT", path, { name: "new.txt" }, "replacement bytes"), 200);
    assert.notEqual(replaced._file.key, created._file.key);
    assert.equal(await storage.getBlob(created._file.key), null);
    assertPrimaryOnly(states, [replaced]);
    const patched = expectStatus(await request(state, "PATCH", path, { $set: { reviewed: true } }), 200);
    assert.deepEqual(patched, { ...replaced, reviewed: true });
    assertPrimaryOnly(states, [patched]);
    await sync();
    for (const reader of states) {
      const blob = await fetch(`${reader.url}${path}/blob`, { signal: AbortSignal.timeout(5000) });
      assert.equal(blob.status, 200);
      assert.equal(blob.headers.get("content-type"), "text/plain");
      assert.equal(await blob.text(), "replacement bytes");
    }
    expectStatus(await request(state, "DELETE", path), 204);
    assert.equal(await storage.getBlob(replaced._file.key), null);
    await sync();
    for (const { node } of states) assert.equal(node.get(DATABASE, COLLECTION, id), undefined);
    assertOrigins(states);
  }
  assert.deepEqual(await storage.list("files/"), []);
});

test("primary forwarding executes single, JSON and NDJSON hooks exactly once at ingress", async (t) => {
  const calls = [];
  const { states } = await clusterFixture(t, { hooks: (index) => createObjectHookRegistry().register("count", async (context, next) => {
    calls.push({ index, operation: context.operation, count: context.count });
    await next();
  }) });
  for (const { node } of states) node.setCollectionMeta(DATABASE, COLLECTION, { hooks: { use: ["count"] } });
  for (const [ingress, state] of states.entries()) for (const mode of ["single", "json", "ndjson"]) {
    const single = mode === "single";
    const streaming = mode === "ndjson";
    const objects = (single ? [SHARDS[Math.floor(ingress / 2)]] : SHARDS).map((shard) => ({
      _id: idForShard(state.node, shard, `hook-${ingress}-${mode}`), value: 1,
    }));
    const path = single ? `${BASE}/${objects[0]._id}` : BASE;
    const patches = objects.map(({ _id }) => ({ _id, $set: { patched: true } }));
    const ids = objects.map(({ _id }) => _id);
    for (const [operation, method, target, body, status] of [
      ["create", "POST", BASE, single ? objects[0] : objects, 201],
      ["update", "PUT", path, single ? objects[0] : objects, 200],
      ["update", "PATCH", path, single ? { $set: { patched: true } } : patches, 200],
      ["delete", "DELETE", path, single ? undefined : streaming ? ids.map((_id) => ({ _id })) : { ids }, single ? 204 : 200],
    ]) {
      calls.length = 0;
      expectStatus(await request(state, method, target, body, { streaming }), status);
      assert.deepEqual(calls, [{ index: ingress, operation, count: objects.length }]);
    }
  }
  assertOrigins(states);
});

test("configured bootstrap users are originated only by the first peer for their shard", async (t) => {
  const nodes = NODE_IDS.map((id) => unitNode(t, { id }));
  const users = SHARDS.map((shard, index) => ({
    _id: idForShard(nodes[0], shard, "configured", "_global", "users"),
    username: `operator-${index}`, password: "bootstrap-test-password",
  }));
  for (const node of nodes) await createAuthService(node, { jwtSecret: SECRET, users }, {
    environment: { OBJYDB_ADMIN_PASSWORD: "bootstrap-admin-password" },
  });
  for (const id of [...users.map((user) => user._id), "admin"]) {
    const shard = nodes[0].shardForObject("_global", "users", id);
    const primary = SHARDS.indexOf(shard) * 2;
    for (const [index, node] of nodes.entries()) {
      const user = node.get("_global", "users", id);
      if (index === primary) {
        assert.equal(user._id, id);
        assert.equal(typeof user.password, "string");
        assert.notEqual(user.password, users.find((candidate) => candidate._id === id)?.password || "bootstrap-admin-password");
      } else assert.equal(user, undefined);
    }
  }
  assertOrigins(nodes.map((node) => ({ node })));
});

test("database admin creation via a replica can write its admin user on a different shard", async (t) => {
  const { states } = await clusterFixture(t, { auth: { jwtSecret: SECRET } });
  const ingress = states[1];
  const root = expectStatus(await request(ingress, "POST", "/api/_global/users/auth", {
    username: "admin", password: "primary-test-password",
  }), 200);
  const name = idForShard(states[0].node, "s0", "admin-database");
  const id = idForShard(states[0].node, "s1", "database-admin", name, "users");
  const created = expectStatus(await request(ingress, "POST", "/api/databases", {
    name, adminUser: { _id: id, username: "db-admin", password: "database-admin-password" },
  }, { headers: { authorization: `Bearer ${root.accessToken}` } }), 201);
  assert.equal(created.name, name);
  assert.equal(created.adminUser.user._id, id);
  assert.equal(created.adminUser.user.password, undefined);
  for (const [index, { node }] of states.entries()) {
    const user = node.get(name, "users", id);
    if (index === 2) assert.equal(user.admin, true);
    else assert.equal(user, undefined);
  }
  for (const state of states) {
    const login = expectStatus(await request(state, "POST", `/api/${name}/users/auth`, {
      username: "db-admin", password: "database-admin-password",
    }), 200);
    assert.equal(login.user._id, id);
    assert.equal(typeof login.accessToken, "string");
  }
  assertOrigins(states);
});

for (const replica of [false, true]) {
  test(`localWal restores primary-mode ${replica ? "replicated" : "originated"} writes without the local write guard`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "objy-primary-writer-"));
    const managers = [];
    t.after(async () => {
      for (const manager of managers) await manager.stop();
      await rm(dir, { recursive: true, force: true });
    });
    const storage = new MemoryObjectStorage();
    const source = unitNode(t);
    const node = replica ? unitNode(t, { id: NODE_IDS[1] }) : source;
    const options = { storage, prefix: "primary-writer", flushMs: 0, snapshotMs: 0, opBatchSize: 1_000_000,
      ack: "localWal", localWal: { mode: "on", dir, fsync: true } };
    const persistence = new PersistenceManager({ node, ...options });
    managers.push(persistence);
    persistence.start();
    const keep = idForShard(source, "s0", "wal-keep");
    const removed = idForShard(source, "s0", "wal-delete");
    source.insertMany(DATABASE, COLLECTION, [{ _id: keep, value: 1 }, { _id: removed, value: 2 }]);
    source.replace(DATABASE, COLLECTION, keep, { value: 3 });
    source.remove(DATABASE, COLLECTION, removed);
    if (replica) assert.equal(node.applyRemote(source.id, structuredClone(source.log)), 4);
    assert.equal((await persistence.afterWrite()).ops, 4);
    assert.deepEqual(await storage.list("primary-writer/"), []);
    // Leave the acknowledged WAL unflushed, as on process loss.
    persistence.unsubscribe();
    persistence.unsubscribe = null;
    const fresh = unitNode(t, { id: node.id });
    const restoredPersistence = new PersistenceManager({ node: fresh, ...options });
    managers.push(restoredPersistence);
    assert.equal(fresh.canWriteShard("s0"), !replica);
    const restored = await restoredPersistence.restore();
    assert.equal(restored.localWalOps, 4);
    assert.deepEqual(fresh.get(DATABASE, COLLECTION, keep), { _id: keep, value: 3 });
    assert.equal(fresh.get(DATABASE, COLLECTION, removed), undefined);
    assert.equal(fresh.seq, replica ? 0 : source.seq);
    if (replica) assert.throws(() => fresh.replace(DATABASE, COLLECTION, keep, { value: 9 }), {
      status: 503, code: "WRITE_PRIMARY_REQUIRED",
    });
    else {
      fresh.replace(DATABASE, COLLECTION, keep, { value: 4 });
      assert.equal(fresh.seq, source.seq + 1);
    }
  });
}
