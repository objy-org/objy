import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CRDTNode } from "../src/crdt.js";
import { startServer, shardMapFromHttp, createObjectHookRegistry } from "../src/server.js";
import { MemoryObjectStorage } from "../src/object-storage.js";
import { FileService } from "../src/files.js";
import { PersistenceManager } from "../src/persistence.js";
import { nodeCompression } from "../src/node-runtime.js";
import { CAS_READ_HEADER, CAS_CONDITION_HEADER, OBJECT_VERSION_HEADER } from "../src/object-cas.js";

const DB = "app", COLL = "docs", BASE = `/api/${DB}/${COLL}/object`;
const READ = { [CAS_READ_HEADER]: "1" };
const EXPECT = (version) => ({ [CAS_CONDITION_HEADER]: version });
const SECRET = "object-cas-test";

async function close(state) {
  await state.migration.stop();
  await state.replication.stop();
  state.server.closeAllConnections();
  if (state.server.listening) await new Promise((resolve) => state.server.close(resolve));
}

async function fixture(t, { count = 1, hooks, storage = new MemoryObjectStorage(), ...options } = {}) {
  const states = [];
  t.after(async () => {
    for (const state of states) {
      await close(state);
      state.node.db.dispose();
    }
  });
  for (let index = 0; index < count; index++) {
    const node = options.node || new CRDTNode({ id: `cas-${index}`, writeMode: "primary", retainOps: 100_000,
      storage: { compression: nodeCompression } });
    const state = await startServer({ node, auth: false, bootstrapLogger: null,
      port: { host: "127.0.0.1", port: 0 }, clusterSecret: SECRET, forwardTimeoutMs: 1000,
      files: new FileService({ storage, prefix: "cas-files", storageName: "memory" }),
      objectHooks: hooks?.(index), environment: { OBJYDB_ADMIN_PASSWORD: "cas-bootstrap-password" }, ...options });
    state.url = node.url = `http://127.0.0.1:${state.port}`;
    state.replication.enabled = false;
    states.push(state);
  }
  if (count === 4) {
    const peers = states.map(({ node, url }) => ({ nodeId: node.id, url }));
    const map = { shards: { s0: { peers: peers.slice(0, 2) }, s1: { peers: peers.slice(2) } } };
    for (const state of states) state.node.replaceShardMap(shardMapFromHttp(map, state.node.id, { secret: SECRET }));
  }
  const sync = async () => {
    for (const { node } of states) {
      await node.syncAll();
      assert.deepEqual(node.lastSyncFailures, []);
    }
  };
  return { ...states[0], states, storage, sync };
}

async function request(state, method, path = BASE, body, headers = {}) {
  const response = await fetch(state.url + path, { method, signal: AbortSignal.timeout(10_000),
    headers: { ...(body === undefined || body instanceof FormData ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : body instanceof FormData || typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

function expect(result, status) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result;
}

async function read(state, id, collection = COLL, extraHeaders = {}) {
  const result = expect(await request(state, "GET", `/api/${DB}/${collection}/object/${encodeURIComponent(id)}`, undefined,
    { ...READ, ...extraHeaders }), 200);
  result.version = result.headers.get(OBJECT_VERSION_HEADER);
  assert.match(result.version, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(result.headers.get("cache-control"), "no-store");
  return result;
}

function condition(node, id, collection = COLL) {
  return { database: DB, collection, id, version: node.objectVersion(DB, collection, id) };
}

function idFor(node, shard, prefix, collection = COLL) {
  for (let i = 0; i < 10_000; i++) {
    const id = `${prefix}-${i}`;
    if (node.shardForObject(DB, collection, id) === shard) return id;
  }
  assert.fail(`no id found for ${shard}`);
}

function fileBody(object, text) {
  const form = new FormData();
  form.set("object", JSON.stringify(object));
  form.set("file", new Blob([text], { type: "text/plain" }), "test.txt");
  return form;
}

test("versions read existing metadata without hydration or per-object version state", (t) => {
  const node = new CRDTNode({ id: "version-source", writeMode: "primary" });
  t.after(() => node.db.dispose());
  node.insertManyCount(DB, COLL, [{ _id: "a", value: 1 }, { _id: "b", value: 2 }]);
  const collection = node.db.getCollection(DB, COLL);
  const keys = Object.keys(collection.meta.get("a"));
  const meta = structuredClone(collection.meta);
  const physicalRead = collection.read;
  collection.read = () => { throw new Error("version check hydrated an object"); };
  const version = node.objectVersion(DB, COLL, "a");
  assert.equal(node.objectVersion(DB, COLL, "a"), version);
  assert.notEqual(node.objectVersion(DB, COLL, "b"), version);
  assert.equal(node.objectVersion(DB, COLL, "missing"), null);
  assert.deepEqual(collection.meta, meta);
  assert.deepEqual(Object.keys(collection.meta.get("a")), keys);
  node.replaceManyCount(DB, COLL, [{ _id: "a", value: 3 }], [{ database: DB, collection: COLL, id: "a", version }]);
  assert.notEqual(node.objectVersion(DB, COLL, "a"), version);
  assert.deepEqual(Object.keys(collection.meta.get("a")), keys);
  collection.read = physicalRead;
});

test("the shared bulk commit validates all conditions before log, data or notifications", (t) => {
  const node = new CRDTNode({ writeMode: "primary" });
  t.after(() => node.db.dispose());
  node.insertManyCount(DB, COLL, [{ _id: "a", value: 1 }, { _id: "b", value: 2 }]);
  const conditions = [condition(node, "a"), condition(node, "b")];
  node.replace(DB, COLL, "b", { value: 3 });
  let notifications = 0;
  node.onChange(() => notifications++);
  const seq = node.seq;
  assert.throws(() => node.replaceManyCount(DB, COLL, [{ _id: "a", value: 9 }, { _id: "b", value: 9 }], conditions), { status: 412 });
  assert.equal(node.seq, seq);
  assert.equal(notifications, 0);
  assert.equal(node.get(DB, COLL, "a").value, 1);
  assert.equal(node.get(DB, COLL, "b").value, 3);
  conditions[1] = condition(node, "b");
  assert.equal(node.replaceManyCount(DB, COLL, [{ _id: "a", value: 4 }, { _id: "b", value: 5 }], conditions), 2);
  assert.equal(notifications, 1);
  const beforeUpdate = condition(node, "a");
  node.update(DB, COLL, "a", { extra: true }, [beforeUpdate]);
  assert.deepEqual(node.get(DB, COLL, "a"), { _id: "a", value: 4, extra: true });
  assert.throws(() => node.updateMany(DB, COLL, [{ _id: "a", value: 999 }], [beforeUpdate]), { status: 412 });
  for (const op of node.log) {
    assert.equal(Object.hasOwn(op, "conditions"), false);
    assert.equal(Object.hasOwn(op, "version"), false);
  }
  const deleted = condition(node, "a");
  node.remove(DB, COLL, "a");
  assert.throws(() => node.removeMany(DB, COLL, ["a"], [deleted]), { status: 412 });
});

test("optional single CRUD headers preserve existing JSON bodies and unconditioned behavior", async (t) => {
  const state = await fixture(t);
  const initial = { _id: "doc", value: 1, keep: true };
  assert.deepEqual(expect(await request(state, "POST", BASE, initial), 201).body, initial);
  const ordinary = expect(await request(state, "GET", `${BASE}/doc`), 200);
  assert.deepEqual(ordinary.body, initial);
  assert.equal(ordinary.headers.get(OBJECT_VERSION_HEADER), null);
  const first = await read(state, "doc");
  assert.deepEqual(first.body, initial);
  const patch = expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { value: 2 }, $unset: ["keep"] }, EXPECT(first.version)), 200);
  assert.deepEqual(patch.body, { _id: "doc", value: 2 });
  assert.notEqual(patch.headers.get(OBJECT_VERSION_HEADER), first.version);
  const seq = state.node.seq;
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    expect(await request(state, method, `${BASE}/doc`, method === "DELETE" ? undefined : method === "PATCH"
      ? { $set: { value: 9 } } : { value: 9 }, EXPECT(first.version)), 412);
    assert.equal(state.node.seq, seq);
  }
  assert.deepEqual(state.node.get(DB, COLL, "doc"), patch.body);
  const replaced = expect(await request(state, "PUT", `${BASE}/doc`, { replaced: true }, EXPECT(patch.headers.get(OBJECT_VERSION_HEADER))), 200);
  assert.deepEqual(replaced.body, { _id: "doc", replaced: true });
  const removed = expect(await request(state, "DELETE", `${BASE}/doc`, undefined, EXPECT(replaced.headers.get(OBJECT_VERSION_HEADER))), 204);
  assert.equal(removed.headers.get(OBJECT_VERSION_HEADER), null);
  for (const method of ["PUT", "PATCH", "DELETE"]) expect(await request(state, method, `${BASE}/doc`, method === "DELETE"
    ? undefined : method === "PATCH" ? { $set: { value: 9 } } : { value: 9 }, EXPECT(first.version)), 412);
  expect(await request(state, "DELETE", `${BASE}/doc`), 404);
  assert.deepEqual(expect(await request(state, "PUT", `${BASE}/doc`, { value: 10 }), 200).body, { _id: "doc", value: 10 });
  assert.deepEqual(expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { value: 11 } }), 200).body, { _id: "doc", value: 11 });
});

test("rejected CAS writes leave missing contexts untouched locally and through forwarding, including files", async (t) => {
  const { states, storage } = await fixture(t, { count: 4 });
  for (const { node } of states) node.createCollection(DB, COLL);
  const id = idFor(states[0].node, "s0", "missing-context");
  const before = states.map(({ node }) => ({ databases: node.listDatabases(), collections: node.listCollections(DB), seq: node.seq }));
  const blobs = await storage.list("cas-files/");
  let notifications = 0;
  for (const { node } of states) node.onChange(() => notifications++);
  for (const ingress of [states[0], states[3]]) {
    for (const [database, collection] of [["missing-db", COLL], [DB, "missing-collection"]]) {
      const path = `/api/${database}/${collection}/object/${id}`;
      for (const [method, body] of [
        ["PUT", { value: 1, _vec: [1, 0] }],
        ["PUT", fileBody({ value: 1 }, "must be removed after rejection")],
        ["PATCH", { $set: { value: 1 } }],
        ["DELETE", undefined],
      ]) {
        expect(await request(ingress, method, path, body, EXPECT("a".repeat(43))), 412);
        for (const [index, { node }] of states.entries()) {
          assert.deepEqual(node.listDatabases(), before[index].databases);
          assert.deepEqual(node.listCollections(DB), before[index].collections);
          assert.equal(node.db.getCollection(database, collection), null);
          assert.equal(node.seq, before[index].seq);
        }
        assert.deepEqual(await storage.list("cas-files/"), blobs);
        assert.equal(notifications, 0);
      }
    }
  }
});

test("tokens cannot be reused for another id, collection or database", async (t) => {
  const state = await fixture(t);
  for (const [db, coll, id] of [[DB, COLL, "a"], [DB, COLL, "b"], [DB, "other", "a"], ["other", COLL, "a"]]) {
    state.node.insert(db, coll, { _id: id, value: 1 });
  }
  const { version } = await read(state, "a");
  for (const [db, coll, id] of [[DB, COLL, "b"], [DB, "other", "a"], ["other", COLL, "a"]]) {
    expect(await request(state, "PUT", `/api/${db}/${coll}/object/${id}`, { value: 9 }, EXPECT(version)), 412);
    assert.equal(state.node.get(db, coll, id).value, 1);
  }
});

test("unsupported, malformed, bulk and NDJSON conditions fail before any operation", async (t) => {
  const state = await fixture(t);
  state.node.insert(DB, COLL, { _id: "doc", value: 1 });
  const { version } = await read(state, "doc");
  const seq = state.node.seq;
  for (const headers of [{ [CAS_READ_HEADER]: "0" }, { ...READ, ...EXPECT(version) }, EXPECT(version)]) {
    expect(await request(state, "GET", `${BASE}/doc`, undefined, headers), 400);
  }
  for (const headers of [READ, EXPECT("*"), EXPECT(""), EXPECT("bad"), EXPECT(`${version}, ${version}`), { ...READ, ...EXPECT(version) }]) {
    expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { value: 9 } }, headers), 400);
  }
  for (const streaming of [false, true]) for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const items = method === "PATCH" ? [{ _id: "doc", $set: { value: 9 } }]
      : method === "DELETE" ? [{ _id: "doc" }] : [{ _id: "doc", value: 9 }];
    const body = streaming ? items.map((item) => JSON.stringify(item)).join("\n") + "\n" : items;
    expect(await request(state, method, BASE, body, { ...EXPECT(version),
      ...(streaming ? { "content-type": "application/x-ndjson", prefer: "return=minimal" } : {}) }), 400);
  }
  for (const [method, path, body] of [
    ["POST", "/api/databases", { name: "must-not-exist" }],
    ["GET", BASE, undefined], ["POST", `/api/${DB}/${COLL}/search`, {}],
    ["PUT", `/api/${DB}/${COLL}/meta`, { indexes: ["value"] }],
    ["GET", `${BASE}/doc/blob`, undefined],
  ]) expect(await request(state, method, path, body, method === "GET" ? READ : EXPECT(version)), 400);
  expect(await request(state, "PUT", `${BASE}/doc`, '{"value":9}\n', { ...EXPECT(version), "content-type": "application/x-ndjson" }), 400);
  assert.equal(state.node.seq, seq);
  assert.deepEqual(state.node.get(DB, COLL, "doc"), { _id: "doc", value: 1 });
  assert.equal(state.node.listDatabases().includes("must-not-exist"), false);
});

test("multiwriter rejects explicit CAS but leaves its existing API untouched", async (t) => {
  const state = await fixture(t, { writeMode: "multiwriter" });
  expect(await request(state, "POST", BASE, { _id: "doc", value: 1 }), 201);
  expect(await request(state, "GET", `${BASE}/doc`, undefined, READ), 400);
  expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { value: 2 } }, EXPECT("a".repeat(43))), 400);
  assert.throws(() => state.node.replace(DB, COLL, "doc", { value: 2 }, [condition(state.node, "doc")]), { status: 400 });
  assert.equal(state.node.get(DB, COLL, "doc").value, 1);
  expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { value: 3 } }), 200);
});

test("CAS reads and writes through all four nodes use the primary even when replicas are stale", async (t) => {
  const { states, sync } = await fixture(t, { count: 4 });
  for (const [shard, writer] of [["s0", states[0]], ["s1", states[2]]]) {
    const id = idFor(writer.node, shard, "routed");
    const path = `${BASE}/${id}`;
    expect(await request(states[3], "POST", BASE, { _id: id, value: 0 }), 201);
    for (const [index, ingress] of states.entries()) {
      const current = await read(ingress, id);
      assert.equal(current.version, writer.node.objectVersion(DB, COLL, id));
      assert.equal(current.body.value, index);
      const next = expect(await request(ingress, index % 2 ? "PUT" : "PATCH", path,
        index % 2 ? { value: index + 1 } : { $set: { value: index + 1 } }, EXPECT(current.version)), 200);
      assert.equal(next.body.value, index + 1);
      assert.equal(next.headers.get(OBJECT_VERSION_HEADER), writer.node.objectVersion(DB, COLL, id));
    }
    await sync();
    const current = await read(states[1], id);
    const contested = await Promise.all(Array.from({ length: 48 }, (_, index) => request(states[index % 4], "PATCH", path,
      { $set: { winner: index } }, EXPECT(current.version))));
    assert.equal(contested.filter((result) => result.status === 200).length, 1);
    assert.equal(contested.filter((result) => result.status === 412).length, 47);
    const updated = await read(states[3], id);
    expect(await request(states[1], "DELETE", path, undefined, EXPECT(updated.version)), 204);
    await sync();
    for (const state of states) assert.equal(state.node.get(DB, COLL, id), undefined);
  }
  for (const replica of [states[1], states[3]]) assert.equal(replica.node.seq, 0);
});

test("CAS conditions are checked after persistence backpressure, not before waiting", async (t) => {
  const state = await fixture(t);
  state.node.insert(DB, COLL, { _id: "doc", value: 1 });
  const { version } = await read(state, "doc");
  let entered, release;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  state.auth.durability.withCapacity = async (apply) => { entered(); await gate; return apply(true); };
  const pending = request(state, "PATCH", `${BASE}/doc`, { $set: { value: 9 } }, EXPECT(version));
  await waiting;
  state.node.replace(DB, COLL, "doc", { value: 2 });
  const seq = state.node.seq;
  release();
  expect(await pending, 412);
  assert.equal(state.node.seq, seq);
  assert.equal(state.node.get(DB, COLL, "doc").value, 2);
});

test("CAS conditions are checked after asynchronous password preparation", async (t) => {
  const state = await fixture(t);
  state.node.insert(DB, COLL, { _id: "doc", value: 1 });
  const { version } = await read(state, "doc");
  let entered, release;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  state.auth.hashWritePasswords = async (input) => { entered(); await gate; return input; };
  const pending = request(state, "PUT", `${BASE}/doc`, { value: 9 }, EXPECT(version));
  await waiting;
  state.node.replace(DB, COLL, "doc", { value: 2 });
  const seq = state.node.seq;
  release();
  expect(await pending, 412);
  assert.equal(state.node.seq, seq);
});

test("a writer losing its role while CAS waits cannot commit the conditional write", async (t) => {
  const { states } = await fixture(t, { count: 4 });
  const state = states[0];
  const id = idFor(state.node, "s0", "role-change");
  state.node.insert(DB, COLL, { _id: id, value: 1 });
  const { version } = await read(state, id);
  let entered, release;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  state.auth.durability.withCapacity = async (apply) => { entered(); await gate; return apply(true); };
  const seq = state.node.seq;
  const pending = request(state, "PATCH", `${BASE}/${id}`, { $set: { value: 9 } }, EXPECT(version));
  await waiting;
  state.node.removePeerFromShard({ shard: "s0", peer: { url: state.url } });
  release();
  expect(await pending, 503);
  assert.equal(state.node.seq, seq);
  assert.equal(state.node.get(DB, COLL, id).value, 1);
});

test("body and version capture the same committed state even while durability waits", async (t) => {
  const state = await fixture(t);
  state.node.insert(DB, COLL, { _id: "doc", value: 1 });
  const { version } = await read(state, "doc");
  let entered, release;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  state.auth.durability.afterWrite = async () => { entered(); await gate; };
  const pending = request(state, "PUT", `${BASE}/doc`, { value: 2 }, EXPECT(version));
  await waiting;
  const committed = state.node.objectVersion(DB, COLL, "doc");
  state.node.replace(DB, COLL, "doc", { value: 3 });
  release();
  const result = expect(await pending, 200);
  assert.deepEqual(result.body, { _id: "doc", value: 2 });
  assert.equal(result.headers.get(OBJECT_VERSION_HEADER), committed);
  assert.notEqual(committed, state.node.objectVersion(DB, COLL, "doc"));
  expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { value: 4 } }, EXPECT(committed)), 412);
});

test("read hooks cannot pair an older body with a newer version", async (t) => {
  let afterRead = () => {};
  const state = await fixture(t, { hooks: () => createObjectHookRegistry().register("after", async (context, next) => {
    await next();
    if (context.operation === "read") afterRead();
  }) });
  state.node.setCollectionMeta(DB, COLL, { hooks: { use: ["after"] } });
  state.node.insert(DB, COLL, { _id: "doc", value: 1 });
  const old = state.node.objectVersion(DB, COLL, "doc");
  afterRead = () => state.node.replace(DB, COLL, "doc", { value: 2 });
  const result = await read(state, "doc");
  assert.deepEqual(result.body, { _id: "doc", value: 1 });
  assert.equal(result.version, old);
  assert.notEqual(result.version, state.node.objectVersion(DB, COLL, "doc"));
});

test("references, virtual fields and child hook lookups do not inherit source CAS", async (t) => {
  const calls = [];
  let owner;
  const { states, sync } = await fixture(t, { count: 4, hooks: (index) => createObjectHookRegistry().register("lookup", async (context, next) => {
    calls.push({ index, operation: context.operation });
    if (context.operation === "update") {
      assert.equal((await context.lookup.get("owners", owner)).name, "Eva");
      assert.equal((await context.lookup.find("owners", { name: "Eva" })).length, 1);
    }
    await next();
  }) });
  const source = idFor(states[0].node, "s0", "references");
  owner = idFor(states[0].node, "s1", "owner", "owners");
  for (const { node } of states) node.setCollectionMeta(DB, COLL, { hooks: { use: ["lookup"] },
    structure: [{ condition: {}, apply: { virtual: "before" } }] });
  expect(await request(states[1], "POST", `/api/${DB}/owners/object`, { _id: owner, name: "Anna" }), 201);
  expect(await request(states[3], "POST", BASE, { _id: source, owner: { type: "reference", collection: "owners", value: owner } }), 201);
  await sync();
  const first = await read(states[3], source);
  assert.equal(first.body.owner.object.name, "Anna");
  expect(await request(states[1], "PATCH", `/api/${DB}/owners/object/${owner}`, { $set: { name: "Eva" } }), 200);
  await sync();
  for (const { node } of states) node.setCollectionMeta(DB, COLL, { hooks: { use: ["lookup"] },
    structure: [{ condition: {}, apply: { virtual: "after" } }] });
  const second = await read(states[1], source);
  assert.equal(second.version, first.version);
  assert.equal(second.body.virtual, "after");
  assert.equal(second.body.owner.object.name, "Eva");
  calls.length = 0;
  const updated = expect(await request(states[3], "PATCH", `${BASE}/${source}`, { $set: { reviewed: true } }, EXPECT(first.version)), 200);
  assert.equal(updated.body.owner.object.name, "Eva");
  assert.equal(updated.body.reviewed, true);
  assert.deepEqual(calls, [{ index: 3, operation: "update" }]);
});

test("permissions and authentication remain required before version comparison", async (t) => {
  const state = await fixture(t, { auth: { jwtSecret: SECRET } });
  const [user] = await state.auth.hashWritePasswords([{ _id: "doc", username: "doc", visible: true, password: "not-public" }]);
  state.node.insert(DB, COLL, user);
  const token = (perm, query = {}) => ({ authorization: `Bearer ${state.auth.issueTokenPair(DB, "users", {
    _id: "actor", username: "actor", permissions: [{ perm, query }],
  }).accessToken}` });
  expect(await request(state, "GET", `${BASE}/doc`, undefined, READ), 401);
  expect(await request(state, "GET", `${BASE}/doc`, undefined, { ...READ, ...token("u") }), 403);
  const current = await read(state, "doc", COLL, token("ru"));
  assert.equal(current.body.password, undefined);
  const seq = state.node.seq;
  for (const perm of ["r", "u", ""]) expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { value: 9 } },
    { ...EXPECT("a".repeat(43)), ...token(perm) }), 403);
  expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { visible: false } },
    { ...EXPECT(current.version), ...token("ru", { visible: true }) }), 403);
  assert.equal(state.node.seq, seq);
  expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { value: 2 } }, { ...EXPECT(current.version), ...token("ru") }), 200);
});

test("CAS writes preserve indexes, columns, compression and vector contents", async (t) => {
  const state = await fixture(t);
  state.node.setCollectionMeta(DB, COLL, { indexes: ["kind"], columns: ["score"],
    tiering: { mode: "compressedMemory", offload: ["payload"], minBytes: 1 } });
  const payload = "compressible cold data ".repeat(1000);
  const initial = { _id: "doc", kind: "before", score: 2, payload, _vec: [1, 0, 0] };
  expect(await request(state, "POST", BASE, initial), 201);
  await state.node.awaitIndexes(DB, COLL);
  const first = await read(state, "doc");
  const patched = expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { kind: "after", score: 7 } }, EXPECT(first.version)), 200);
  assert.equal(patched.body.payload, payload);
  assert.equal(patched.body.score, 7);
  const version = patched.headers.get(OBJECT_VERSION_HEADER);
  await state.node.awaitIndexes(DB, COLL);
  assert.equal(state.node.objectVersion(DB, COLL, "doc"), version);
  assert.equal(state.node.count(DB, COLL, { kind: "before" }), 0);
  assert.equal(state.node.count(DB, COLL, { kind: "after" }), 1);
  assert.deepEqual(state.node.db.getVector(DB, COLL, "doc"), [1, 0, 0]);
  const aggregate = expect(await request(state, "POST", `/api/${DB}/${COLL}/search`, {
    $aggregate: { fields: { total: { $sum: "score" }, count: { $count: true } } },
  }), 200);
  assert.deepEqual(aggregate.body, [{ total: 7, count: 1 }]);
  expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { kind: "bad", score: 999 } }, EXPECT(first.version)), 412);
  assert.equal(state.node.count(DB, COLL, { kind: "bad" }), 0);
  assert.equal(state.node.getField(DB, COLL, "doc", "score"), 7);
});

for (const database of [false, true]) test(`${database ? "database" : "collection"} recreation invalidates tokens even with the same restored object timestamp`, async (t) => {
  const state = await fixture(t);
  state.node.insert(DB, COLL, { _id: "doc", value: 1 });
  const first = await read(state, "doc");
  const ts = structuredClone(state.node.db.getCollection(DB, COLL).meta.get("doc").ts);
  expect(await request(state, "DELETE", database ? `/api/databases/${DB}` : `/api/${DB}/collections/${COLL}`), 204);
  if (database) expect(await request(state, "POST", "/api/databases", { name: DB }), 201);
  expect(await request(state, "POST", `/api/${DB}/collections`, { name: COLL }), 201);
  state.node.db.getCollection(DB, COLL).applySnapshotObjects([{ id: "doc", ts, value: { value: 1 } }]);
  const second = await read(state, "doc");
  assert.deepEqual(second.body, first.body);
  assert.notEqual(second.version, first.version);
  expect(await request(state, "PUT", `${BASE}/doc`, { value: 9 }, EXPECT(first.version)), 412);
});

test("a restored node cannot accept a pre-restart token, and replica apply does not enforce CAS", async (t) => {
  const state = await fixture(t);
  state.node.insert(DB, COLL, { _id: "doc", value: 1 });
  const first = await read(state, "doc");
  const fresh = new CRDTNode({ id: state.node.id, writeMode: "primary" });
  t.after(() => fresh.db.dispose());
  fresh.applySnapshot(state.node.id, state.node.snapshot());
  assert.notEqual(fresh.objectVersion(DB, COLL, "doc"), first.version);
  assert.throws(() => fresh.replace(DB, COLL, "doc", { value: 2 }, [
    { database: DB, collection: COLL, id: "doc", version: first.version },
  ]), { status: 412 });
  const latest = fresh.objectVersion(DB, COLL, "doc");
  fresh.replace(DB, COLL, "doc", { value: 2 }, [{ database: DB, collection: COLL, id: "doc", version: latest }]);
  const replica = new CRDTNode({ id: "receiving-replica", writeMode: "primary" });
  t.after(() => replica.db.dispose());
  replica.applyRemote(fresh.id, structuredClone(fresh.log));
  assert.deepEqual(replica.get(DB, COLL, "doc"), { _id: "doc", value: 2 });
});

test("conditional writes retain WAL acknowledgement and restore without persisting conditions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "objy-cas-wal-"));
  const managers = [];
  t.after(async () => {
    for (const manager of managers) await manager.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const storage = new MemoryObjectStorage();
  const node = new CRDTNode({ id: "wal-cas", writeMode: "primary" });
  const config = { storage, prefix: "cas-wal", flushMs: 0, snapshotMs: 0, opBatchSize: 1_000_000,
    ack: "localWal", localWal: { mode: "on", dir, fsync: true } };
  const persistence = new PersistenceManager({ node, ...config });
  managers.push(persistence);
  persistence.start();
  const state = await fixture(t, { node, persistence });
  expect(await request(state, "POST", BASE, { _id: "doc", value: 1 }), 201);
  const first = await read(state, "doc");
  const second = expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { value: 2 } }, EXPECT(first.version)), 200);
  const seq = node.seq;
  expect(await request(state, "PATCH", `${BASE}/doc`, { $set: { value: 3 } }, EXPECT(first.version)), 412);
  assert.equal(node.seq, seq);
  persistence.unsubscribe();
  persistence.unsubscribe = null;
  const fresh = new CRDTNode({ id: node.id, writeMode: "primary" });
  t.after(() => fresh.db.dispose());
  const restored = new PersistenceManager({ node: fresh, ...config });
  managers.push(restored);
  const stats = await restored.restore();
  assert.equal(stats.localWalOps, 2);
  assert.deepEqual(fresh.get(DB, COLL, "doc"), second.body);
  assert.notEqual(fresh.objectVersion(DB, COLL, "doc"), second.headers.get(OBJECT_VERSION_HEADER));
});

test("conditional multipart replacement forwards its version and cleans only its own failed upload", async (t) => {
  const { states, storage } = await fixture(t, { count: 4 });
  const id = idFor(states[0].node, "s0", "file");
  const path = `${BASE}/${id}`;
  const created = expect(await request(states[1], "POST", BASE, fileBody({ _id: id, name: "before" }, "original bytes")), 201);
  const first = await read(states[3], id);
  const changed = expect(await request(states[3], "PUT", path, fileBody({ name: "after" }, "new bytes"), EXPECT(first.version)), 200);
  assert.equal(changed.headers.get(OBJECT_VERSION_HEADER), states[0].node.objectVersion(DB, COLL, id));
  assert.equal(await storage.getBlob(created.body._file.key), null);
  const before = await storage.list("cas-files/");
  expect(await request(states[1], "PUT", path, fileBody({ name: "stale" }, "wrong bytes"), EXPECT(first.version)), 412);
  assert.deepEqual(await storage.list("cas-files/"), before);
  assert.equal((await storage.getBlob(changed.body._file.key)).body.toString(), "new bytes");
  const beforeUpload = await read(states[1], id);
  const putBlob = storage.putBlob.bind(storage);
  storage.putBlob = async (...args) => {
    await putBlob(...args);
    const current = states[0].node.get(DB, COLL, id);
    states[0].node.replace(DB, COLL, id, { ...current, name: "changed during upload" });
  };
  expect(await request(states[3], "PUT", path, fileBody({ name: "racing" }, "must be cleaned"), EXPECT(beforeUpload.version)), 412);
  storage.putBlob = putBlob;
  assert.deepEqual(await storage.list("cas-files/"), before);
  assert.equal(states[0].node.get(DB, COLL, id).name, "changed during upload");
  const latest = await read(states[1], id);
  expect(await request(states[3], "DELETE", path, undefined, EXPECT(latest.version)), 204);
  assert.deepEqual(await storage.list("cas-files/"), []);
});

test("primary loss never falls back to a replica for CAS reads or writes", async (t) => {
  const { states, sync } = await fixture(t, { count: 4 });
  const id = idFor(states[0].node, "s0", "outage");
  expect(await request(states[1], "POST", BASE, { _id: id, value: 1 }), 201);
  await sync();
  const first = await read(states[1], id);
  await close(states[0]);
  for (const ingress of states.slice(1)) {
    expect(await request(ingress, "GET", `${BASE}/${id}`), 200);
    expect(await request(ingress, "GET", `${BASE}/${id}`, undefined, READ), 503);
    expect(await request(ingress, "PATCH", `${BASE}/${id}`, { $set: { value: 9 } }, EXPECT(first.version)), 503);
  }
  assert.equal(states[1].node.seq, 0);
  assert.equal(states[1].node.get(DB, COLL, id).value, 1);
});

test("browser preflight allows CAS headers and exposes the response version only to allowed origins", async (t) => {
  const state = await fixture(t, { cors: { origins: ["http://client.test"] } });
  const response = await fetch(state.url + `${BASE}/doc`, { method: "OPTIONS", headers: {
    origin: "http://client.test", "access-control-request-method": "PATCH",
    "access-control-request-headers": `authorization,content-type,${CAS_READ_HEADER},${CAS_CONDITION_HEADER}`,
  } });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-headers").includes(CAS_CONDITION_HEADER), true);
  assert.equal(response.headers.get("access-control-expose-headers").includes(OBJECT_VERSION_HEADER), true);
  const denied = await fetch(state.url + `${BASE}/doc`, { method: "OPTIONS", headers: {
    origin: "http://other.test", "access-control-request-method": "PATCH", "access-control-request-headers": CAS_CONDITION_HEADER,
  } });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
});
