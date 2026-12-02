import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, shardMapFromHttp, createObjectHookRegistry } from "../src/server.js";
import { canUpdate, canUpdateBefore } from "../src/permissions.js";
import { CRDTNode, localPeer } from "../src/crdt.js";
import { FileService } from "../src/files.js";
import { MemoryObjectStorage } from "../src/object-storage.js";
import { PersistenceManager } from "../src/persistence.js";
import { nodeCompression } from "../src/node-runtime.js";

const PATH = "/api/app/docs/object";
const RULE = (perm, query = {}) => ({ permissions: [{ query, perm }] });
const ACTORS = [
  ["none", {}, false], ["read", RULE("r"), false], ["update", RULE("u"), false],
  ["read-update", RULE("ru"), true],
  ["collection-write", { collectionPermissions: { write: ["docs"] } }, false],
  ["collection-read", { collectionPermissions: { read: ["docs"] } }, false],
  ["collection-both", { collectionPermissions: { read: ["docs"], write: ["docs"] } }, true],
  ["mixed-grants", { ...RULE("u"), collectionPermissions: { read: ["docs"] } }, true],
  ["mixed-rules", { ...RULE("r"), collectionPermissions: { write: ["docs"] } }, true],
  ["admin", { admin: true }, true],
];

async function fixture(t, options = {}) {
  const state = await startServer({ port: { host: "127.0.0.1", port: 0 },
    auth: { jwtSecret: "update-policy-tests" }, clusterSecret: "update-policy-cluster",
    environment: {}, bootstrapLogger: null, ...options });
  const base = `http://127.0.0.1:${state.port}`;
  state.node.url = base;
  for (const collection of ["docs", "users"]) state.node.createCollection("app", collection);
  t.after(async () => {
    await state.migration.stop();
    await state.replication.stop();
    state.server.closeAllConnections();
    await new Promise((resolve) => state.server.close(resolve));
    state.node.db.dispose();
  });
  const token = (grants = RULE("crud"), database = "app") => state.auth.issueTokenPair(database, "users", {
    _id: "user", username: "user", ...grants,
  }).accessToken;
  const call = async (method, path, body, grants, format = "json") => {
    let payload, headers = { authorization: `Bearer ${token(grants)}` };
    if (format === "file") {
      payload = new FormData();
      payload.append("object", JSON.stringify(body));
      payload.append("file", new Blob(["file bytes"], { type: "text/plain" }), "test.txt");
    } else {
      headers["content-type"] = format === "stream" ? "application/x-ndjson" : "application/json";
      if (format === "stream") headers.prefer = "return=minimal";
      payload = body === undefined ? undefined : format === "stream"
        ? body.map((row) => JSON.stringify(row)).join("\n") + "\n" : JSON.stringify(body);
    }
    const response = await fetch(base + path, { method, headers, body: payload });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  return { ...state, base, token, call };
}

test("update authorization combines read and update grants without changing create or delete policy", () => {
  const before = { _id: "doc", owner: "user" }, after = { ...before, score: 2 };
  for (const [name, actor, allowed] of ACTORS) {
    assert.equal(canUpdateBefore(actor, before, "docs"), allowed, name);
    assert.equal(canUpdate(actor, before, after, "docs"), allowed, name);
  }
  const actor = { permissions: [{ query: { owner: "user" }, perm: "r" }, { query: {}, perm: "u" }] };
  assert.equal(canUpdate(actor, before, { ...after, owner: "other" }, "docs"), true);
  assert.equal(canUpdate(actor, { ...before, owner: "other" }, after, "docs"), false);
  assert.equal(canUpdate(RULE("ru", { owner: "user" }), before, { ...after, owner: "other" }, "docs"), false);
  assert.equal(canUpdate(null, before, after, "docs"), true);
  let fields = 0;
  const matches = (id, query) => {
    assert.equal(id, "doc"); fields++;
    return query.owner === before.owner;
  };
  assert.equal(canUpdate(RULE("ru", { owner: "user" }), "doc", after, "docs", matches), true);
  assert.equal(fields, 2);
});

test("single, bulk, streamed and file updates enforce the same read-plus-update matrix", async (t) => {
  const storage = new MemoryObjectStorage();
  const { node, call } = await fixture(t, { files: new FileService({ storage }) });
  for (const [name, grants, allowed] of ACTORS) for (const method of ["PUT", "PATCH"]) {
    for (const format of ["single", "bulk", "stream", ...(method === "PUT" ? ["file"] : [])]) {
      const id = `${name}-${method}-${format}`;
      const initial = { _id: id, owner: "user", status: "before", privateValue: "not-public" };
      node.insertManyCount("app", "docs", [initial]);
      const seq = node.seq, files = storage.objects.size;
      const value = method === "PATCH" ? { $set: { status: "after" } } : { owner: "user", status: "after" };
      const bulk = format === "bulk" || format === "stream";
      const result = await call(method, bulk ? PATH : `${PATH}/${id}`,
        bulk ? [{ _id: id, ...value }] : value, grants, format === "file" || format === "stream" ? format : "json");
      assert.equal(result.status, allowed ? 200 : 403, `${id}: ${JSON.stringify(result)}`);
      if (allowed) assert.equal(node.getField("app", "docs", id, "status"), "after", id);
      else {
        assert.deepEqual(node.get("app", "docs", id), initial, id);
        assert.equal(node.seq, seq, id);
        assert.equal(storage.objects.size, files, id);
      }
    }
  }
});

test("unreadable PATCH targets are rejected through field readers before hydration or patch compilation", async (t) => {
  const { node, call } = await fixture(t, { node: new CRDTNode({ storage: { compression: nodeCompression } }) });
  node.setCollectionMeta("app", "docs", { columns: ["owner"], indexes: ["status"],
    tiering: { mode: "compressedMemory", keep: ["status"], minBytes: 1 } });
  node.insertManyCount("app", "docs", [{ _id: "hidden", owner: "other", status: "before", payload: "cold ".repeat(1000) }]);
  await node.awaitIndexes("app", "docs");
  const get = node.get;
  node.get = function (db, collection, ...args) {
    if (db === "app" && collection === "docs") throw new Error("denied PATCH hydrated its target");
    return get.call(this, db, collection, ...args);
  };
  t.after(() => { node.get = get; });
  const grants = { permissions: [{ query: { owner: "user" }, perm: "r" }, { query: {}, perm: "u" }] };
  for (const format of ["single", "bulk", "stream"]) {
    const result = await call("PATCH", format === "single" ? `${PATH}/hidden` : PATH,
      format === "single" ? { invalidOperator: true } : [{ _id: "hidden", invalidOperator: true }], grants,
      format === "stream" ? "stream" : "json");
    assert.equal(result.status, 403, JSON.stringify(result));
  }
});

test("successful writes omit unreadable objects but retain their real counts", async (t) => {
  const { node, call } = await fixture(t);
  const grants = { permissions: [{ query: { visible: true }, perm: "r" }, { query: {}, perm: "cu" }] };
  const create = await call("POST", PATH, { _id: "created", visible: false }, grants);
  assert.deepEqual(create, { status: 201, body: { inserted: 1 } });
  const bulkCreate = await call("POST", PATH, [{ _id: "readable", visible: true }, { _id: "unreadable", visible: false }], grants);
  assert.equal(bulkCreate.body.inserted, 2);
  assert.deepEqual(bulkCreate.body.items.map((row) => row._id), ["readable"]);
  for (const method of ["PUT", "PATCH"]) for (const format of ["single", "bulk", "stream"]) {
    const id = `${method}-${format}`;
    node.insertManyCount("app", "docs", [{ _id: id, visible: true, privateValue: "hidden" }]);
    const object = method === "PATCH" ? { $set: { visible: false } } : { visible: false, privateValue: "hidden" };
    const single = format === "single";
    const result = await call(method, single ? `${PATH}/${id}` : PATH, single ? object : [{ _id: id, ...object }], grants,
      format === "stream" ? "stream" : "json");
    const key = method === "PATCH" ? "updated" : "replaced";
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(result.body[key], 1);
    assert.equal(JSON.stringify(result.body).includes("hidden"), false);
    if (format === "bulk") assert.deepEqual(result.body.items, []);
    assert.equal(node.getField("app", "docs", id, "visible"), false);
  }
});

test("updates must preserve their update constraints even when read permission is broader", async (t) => {
  const storage = new MemoryObjectStorage();
  const { node, call } = await fixture(t, { files: new FileService({ storage }) });
  const grants = { permissions: [{ query: {}, perm: "r" }, { query: { owner: "user" }, perm: "u" }] };
  for (const method of ["PUT", "PATCH"]) for (const format of ["single", "bulk", "stream", ...(method === "PUT" ? ["file"] : [])]) {
    const id = `${method}-${format}`;
    node.insertManyCount("app", "docs", [{ _id: id, owner: "user" }]);
    const change = method === "PATCH" ? { $set: { owner: "other" } } : { owner: "other" };
    const single = format === "single" || format === "file";
    const result = await call(method, single ? `${PATH}/${id}` : PATH, single ? change : [{ _id: id, ...change }], grants,
      format === "stream" || format === "file" ? format : "json");
    assert.equal(result.status, 403, JSON.stringify(result));
    assert.equal(node.getField("app", "docs", id, "owner"), "user");
  }
  assert.equal(storage.objects.size, 0);
});

test("single write responses recheck readability when a later write wins during acknowledgement", async (t) => {
  const { node, auth, call } = await fixture(t);
  const grants = { permissions: [{ query: { owner: "user" }, perm: "r" }, { query: {}, perm: "u" }] };
  for (const method of ["PUT", "PATCH"]) {
    node.replaceManyCount("app", "docs", [{ _id: "race", owner: "user", privateValue: "before" }]);
    const afterWrite = auth.durability.afterWrite;
    auth.durability.afterWrite = async () => {
      node.updateMany("app", "docs", [{ _id: "race", owner: "other", privateValue: "must-not-leak" }]);
    };
    let result;
    try {
      result = await call(method, `${PATH}/race`, method === "PATCH" ? { $set: { label: "updated" } } : { owner: "user", label: "updated" }, grants);
    } finally { auth.durability.afterWrite = afterWrite; }
    assert.deepEqual(result, { status: 200, body: { [method === "PATCH" ? "updated" : "replaced"]: 1 } });
    assert.equal(node.getField("app", "docs", "race", "privateValue"), "must-not-leak");
  }
});

test("create-only grants still allow POST and PUT upserts but not updates of those objects", async (t) => {
  const { node, call } = await fixture(t);
  for (const format of ["single", "bulk", "stream"]) {
    const id = `upsert-${format}`, single = format === "single";
    const result = await call("PUT", single ? `${PATH}/${id}` : PATH,
      single ? { label: "created" } : [{ _id: id, label: "created" }], RULE("c"), format === "stream" ? "stream" : "json");
    assert.equal(result.status, 200);
    assert.equal(result.body.replaced, 1);
    assert.equal(node.getField("app", "docs", id, "label"), "created");
    assert.equal((await call("PUT", `${PATH}/${id}`, { label: "blocked" }, RULE("cu"))).status, 403);
  }
  const deleted = await call("DELETE", `${PATH}/upsert-single`, undefined, RULE("d"));
  assert.equal(deleted.status, 204);
});

test("local batches authorize all objects before writing; streams keep bounded partial successes", async (t) => {
  const { node, call } = await fixture(t, { imports: { maxBulkObjects: 2 } });
  const grants = { permissions: [{ query: { visible: true }, perm: "r" }, { query: {}, perm: "u" }] };
  for (const method of ["PUT", "PATCH"]) {
    const rows = ["first", "second", "hidden"].map((_id) => ({ _id, visible: _id !== "hidden", label: "before" }));
    const changes = rows.map((row) => method === "PATCH" ? { _id: row._id, $set: { label: "after" } } : { ...row, label: "after" });
    node.replaceManyCount("app", "docs", rows);
    const bulk = await call(method, PATH, [changes[0], changes[2]], grants);
    assert.equal(bulk.status, 403);
    assert.equal(node.getField("app", "docs", "first", "label"), "before");
    const stream = await call(method, PATH, changes, grants, "stream");
    assert.equal(stream.status, 403);
    assert.equal(stream.body[method === "PATCH" ? "updated" : "replaced"], 2);
    assert.equal(node.getField("app", "docs", "hidden", "label"), "before");
  }
});

test("hook-modified updates and writes delayed by capacity check current read permissions", async (t) => {
  const hooks = createObjectHookRegistry().register("change-target", async (context, next) => {
    for (const object of context.input.objects || context.input.patches) object._id = "hidden";
    await next();
  });
  const storage = new MemoryObjectStorage();
  const { node, auth, call } = await fixture(t, { objectHooks: hooks, files: new FileService({ storage }) });
  const grants = { permissions: [{ query: { owner: "user" }, perm: "r" }, { query: {}, perm: "u" }] };
  node.insertManyCount("app", "docs", [{ _id: "visible", owner: "user" }, { _id: "hidden", owner: "other" }]);
  node.setCollectionMeta("app", "docs", { hooks: { update: ["change-target"] } });
  for (const method of ["PUT", "PATCH"]) {
    const object = method === "PATCH" ? { _id: "visible", $set: { label: "blocked" } } : { _id: "visible", owner: "user" };
    assert.equal((await call(method, PATH, [object], grants)).status, 403);
    assert.equal((await call(method, PATH, [object], grants, "stream")).status, 403);
  }
  node.setCollectionMeta("app", "docs", {});
  for (const method of ["PUT", "PATCH"]) for (const format of ["single", "bulk", "stream", ...(method === "PUT" ? ["file"] : [])]) {
    node.replaceManyCount("app", "docs", [{ _id: "queued", owner: "user", label: "before" }]);
    let enter, release;
    const entered = new Promise((resolve) => { enter = resolve; });
    const blocked = new Promise((resolve) => { release = resolve; });
    const capacity = auth.durability.withCapacity;
    auth.durability.withCapacity = async (apply) => { enter(); await blocked; return apply(true); };
    const change = method === "PATCH" ? { $set: { label: "after" } } : { owner: "user", label: "after" };
    const single = format === "single" || format === "file";
    const pending = call(method, single ? `${PATH}/queued` : PATH, single ? change : [{ _id: "queued", ...change }], grants,
      format === "stream" || format === "file" ? format : "json");
    try {
      await entered;
      node.updateMany("app", "docs", [{ _id: "queued", owner: "other" }]);
    } finally { release(); }
    const result = await pending;
    auth.durability.withCapacity = capacity;
    assert.equal(result.status, 403, JSON.stringify(result));
    assert.equal(node.getField("app", "docs", "queued", "owner"), "other");
    assert.equal(node.getField("app", "docs", "queued", "label"), "before");
    assert.equal(storage.objects.size, 0);
  }
});

test("file writes use the same readable-result policy and preserve old files when authorization fails", async (t) => {
  const storage = new MemoryObjectStorage(), files = new FileService({ storage });
  const { node, call } = await fixture(t, { files });
  const grants = { permissions: [{ query: { visible: true }, perm: "r" }, { query: {}, perm: "cu" }] };
  assert.deepEqual(await call("POST", PATH, { _id: "new-file", visible: false }, grants, "file"),
    { status: 201, body: { inserted: 1 } });
  const created = await call("POST", PATH, { _id: "file", visible: true }, grants, "file");
  assert.equal(created.status, 201);
  const key = created.body._file.key;
  const rejected = await call("PUT", `${PATH}/file`, { visible: true }, RULE("u"), "file");
  assert.equal(rejected.status, 403);
  assert.equal(node.getField("app", "docs", "file", "_file.key"), key);
  assert.ok(await storage.getBlob(key));
  const updated = await call("PUT", `${PATH}/file`, { visible: false }, grants, "file");
  assert.deepEqual(updated, { status: 200, body: { replaced: 1 } });
  assert.equal(await storage.getBlob(key), null);
});

test("shard owners enforce updates and count-only responses through any ingress", async (t) => {
  const storage = new MemoryObjectStorage();
  const states = [];
  for (const id of ["a", "b"]) states.push(await fixture(t, {
    node: new CRDTNode({ id }), files: new FileService({ storage }),
  }));
  const map = { shards: Object.fromEntries(states.map((s) => [s.node.id, { peers: [{ nodeId: s.node.id, url: s.base }] }])) };
  for (const state of states) state.node.replaceShardMap(shardMapFromHttp(map, state.node.id, { secret: "update-policy-cluster" }));
  const grants = { permissions: [{ query: { visible: true }, perm: "r" }, { query: {}, perm: "cu" }] };
  let serial = 0;
  for (const ingress of states) for (const method of ["PUT", "PATCH"]) {
    for (const format of ["single", "bulk", "stream", ...(method === "PUT" ? ["file"] : [])]) {
      let id;
      do { id = `remote-${serial++}`; } while (ingress.node.shardForObject("app", "docs", id) !== (ingress.node.id === "a" ? "b" : "a"));
      const owner = states.find((state) => state !== ingress);
      owner.node.insertManyCount("app", "docs", [{ _id: id, visible: true, privateValue: "hidden" }]);
      const single = format === "single" || format === "file";
      const object = method === "PATCH" ? { $set: { visible: false } } : { visible: false, privateValue: "hidden" };
      const body = single ? object : [{ _id: id, ...object }];
      const destination = single ? `${PATH}/${id}` : PATH;
      const encoding = format === "stream" || format === "file" ? format : "json";
      assert.equal((await ingress.call(method, destination, body, RULE("u"), encoding)).status, 403);
      assert.equal(owner.node.getField("app", "docs", id, "visible"), true);
      const result = await ingress.call(method, destination, body, grants, encoding);
      assert.equal(result.status, 200, `${format}: ${JSON.stringify(result)}`);
      assert.equal(result.body[method === "PATCH" ? "updated" : "replaced"], 1);
      assert.equal(JSON.stringify(result.body).includes("hidden"), false);
      assert.equal(owner.node.getField("app", "docs", id, "visible"), false);
    }
  }
  let id;
  do { id = `create-${serial++}`; } while (states[0].node.shardForObject("app", "docs", id) !== "b");
  const result = await states[0].call("POST", PATH, { _id: id, visible: false }, grants, "file");
  assert.deepEqual(result, { status: 201, body: { inserted: 1 } });
  assert.equal(states[1].node.has("app", "docs", id), true);
  const rows = states.map((state, index) => {
    let _id;
    do { _id = `bulk-create-${serial++}`; } while (states[0].node.shardForObject("app", "docs", _id) !== state.node.id);
    return { _id, visible: index === 0 };
  });
  const created = await states[0].call("POST", PATH, rows, grants);
  assert.equal(created.status, 201);
  assert.equal(created.body.inserted, 2);
  assert.deepEqual(created.body.items.map((row) => row._id), [rows[0]._id]);
});

test("replication and persistence restore remain independent of public permission checks", async () => {
  const source = new CRDTNode({ id: "source" }), replica = new CRDTNode({ id: "replica" }), restored = new CRDTNode({ id: "restored" });
  const storage = new MemoryObjectStorage(), persistence = new PersistenceManager({ node: source, storage, flushMs: 0, snapshotMs: 0 });
  persistence.start();
  try {
    source.createCollection("app", "docs");
    source.insertManyCount("app", "docs", [{ _id: "doc", visible: false }]);
    source.replaceManyCount("app", "docs", [{ _id: "doc", visible: false, label: "updated" }]);
    replica.addPeer(localPeer(source));
    await replica.syncAll();
    await persistence.flush();
    await new PersistenceManager({ node: restored, storage, flushMs: 0, snapshotMs: 0 }).restore();
    for (const copy of [replica, restored]) assert.deepEqual(copy.get("app", "docs", "doc"), source.get("app", "docs", "doc"));
  } finally {
    await persistence.stop();
    for (const node of [source, replica, restored]) node.db.dispose();
  }
});
