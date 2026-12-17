import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { CRDTNode } from "../src/crdt.js";
import { PersistenceManager } from "../src/persistence.js";
import { MemoryObjectStorage } from "../src/object-storage.js";
import { nodeCompression } from "../src/node-runtime.js";
import { createObjectHookRegistry } from "../src/object-hooks.js";
import { TemplateResolver } from "../src/template-resolver.js";
import { shardMapFromHttp } from "../src/server.js";
import { startTestServers, closeTestServers } from "./helpers/servers.js";

const binding = (query = {}, when) => ({ ...(when === undefined ? {} : { when }), merge: { collection: "templates", query } });

async function fixture(t, options = {}) {
  const node = options.node || new CRDTNode({ id: "templates-test", storage: { compression: nodeCompression } });
  const [state] = await startTestServers([{ node, auth: false, bootstrapLogger: null, ...options }]);
  t.after(() => closeTestServers([state]));
  state.node.createCollection("app", "templates");
  return { ...state, call: (method, path, body, headers) => call(state, method, path, body, headers) };
}

async function call(state, method, path, body, headers = {}) {
  const response = await fetch(state.url + path, { method, headers: { "content-type": "application/json", ...headers },
    signal: AbortSignal.timeout(10_000),
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
  return { status: response.status, headers: response.headers, body: await response.json().catch(() => null) };
}

test("templates are plain objects; optional target queries, ordered matches and inline structure share physical precedence", async (t) => {
  const s = await fixture(t);
  s.node.insertMany("app", "templates", [
    { _id: "a", kind: "base", rank: 1, currency: "EUR", nested: { one: 1, same: "a" }, labels: ["a"] },
    { _id: "b", kind: "base", rank: 2, currency: "USD", nested: { two: 2, same: "b" }, labels: ["b"] },
    { _id: "c", kind: "specific", currency: "GBP", active: true },
  ]);
  s.node.createCollection("app", "items", {
    templates: [binding({ kind: "base", $sort: { rank: "desc" } }), binding({ kind: "specific" }, { type: "asset" }), binding({ kind: "specific" }, { currency: "EUR" })],
    structure: [{ apply: { nested: { same: "inline" } } }],
  });
  s.node.insertMany("app", "items", [
    { _id: "one", type: "asset", currency: null, nested: { one: 9 }, labels: [] },
    { _id: "two", type: "other" },
  ]);
  const result = await s.call("GET", "/api/app/items/object?$refDepth=0");
  assert.equal(result.status, 200);
  const [one, two] = result.body;
  assert.equal(one._id, "one");
  assert.equal(one.currency, null);
  assert.deepEqual(one.nested, { one: 9, two: 2, same: "inline" });
  assert.deepEqual(one.labels, []);
  assert.equal(one.active, true);
  assert.equal(two.currency, "EUR");
  assert.equal(two.active, undefined, "target queries do not observe earlier virtual defaults");
  assert.deepEqual(two.labels, ["a"]);
  two.labels.push("client-edit");
  assert.deepEqual((await s.call("GET", "/api/app/items/object/two?$refDepth=0")).body.labels, ["a"]);
  assert.deepEqual(s.node.get("app", "items", "two"), { _id: "two", type: "other" });
  assert.deepEqual(s.node.get("app", "templates", "a").labels, ["a"]);
});

test("template selection uses native filters and indexes, deduplicates per operation, and does not cache across requests", async (t) => {
  const s = await fixture(t);
  s.node.setCollectionMeta("app", "templates", { indexes: ["kind"] });
  s.node.insertMany("app", "templates", Array.from({ length: 1000 }, (_, i) => ({ _id: `t-${i}`, kind: i === 9 ? "selected" : "unused", value: i })));
  await s.node.awaitIndexes("app", "templates");
  s.node.createCollection("app", "items", { templates: [binding({ kind: { $in: ["selected"] } }), binding({ kind: { $in: ["selected"] } }, { type: "asset" })] });
  s.node.insertMany("app", "items", Array.from({ length: 100 }, (_, i) => ({ _id: `i-${i}`, type: "asset" })));
  const original = s.node.find.bind(s.node);
  let queries = 0;
  t.mock.method(s.node, "find", (...args) => { if (args[1] === "templates") queries++; return original(...args); });
  const rows = await s.call("GET", "/api/app/items/object?limit=100&$refDepth=0");
  assert.equal(rows.body.length, 100);
  assert.ok(rows.body.every((row) => row.value === 9));
  assert.equal(queries, 1);
  assert.match(s.node.queryPath("app", "templates", { kind: { $in: ["selected"] } }), /index/);
  s.node.replace("app", "templates", "t-9", { kind: "selected", value: 42 });
  assert.equal((await s.call("GET", "/api/app/items/object/i-1?$refDepth=0")).body.value, 42);
  assert.equal(queries, 2);
});

test("all template result pages are consumed in stable order; explicit query paging is preserved", async (t) => {
  const s = await fixture(t);
  s.node.insertMany("app", "templates", Array.from({ length: 600 }, (_, i) => ({ _id: `t-${String(i).padStart(3, "0")}`, value: i })));
  s.node.createCollection("app", "items", { templates: [binding()] });
  s.node.insert("app", "items", { _id: "item" });
  assert.equal((await s.call("GET", "/api/app/items/object/item?$refDepth=0")).body.value, 599);
  s.node.setCollectionMeta("app", "items", { templates: [binding({ $sort: { value: "desc" }, $page: 2, $pageSize: 2 })] });
  assert.equal((await s.call("GET", "/api/app/items/object/item?$refDepth=0")).body.value, 596);
});

test("template metadata validation is narrow and protected fields never enter target views", async (t) => {
  const s = await fixture(t);
  const invalid = [
    {}, [null], [{ when: {} }], [{ merge: null }], [{ merge: [] }],
    [{ merge: { collection: "templates" } }], [{ merge: { query: {} } }],
    [{ merge: { collection: "", query: {} } }], [{ merge: { collection: 1, query: {} } }],
    [{ merge: { collection: "templates", query: [] } }],
    [{ ...binding(), when: [] }], [{ ...binding(), extra: true }],
    [{ merge: { ...binding().merge, extra: true } }],
    [binding({ $aggregate: {} })], [{ ...binding(), when: { password: "x" } }],
    [{ ...binding(), when: { $sort: { value: "asc" } } }],
    [{ collection: "templates", applyQuery: {} }], [{ ...binding(), query: {} }],
    [{ mergeFrom: { collection: "templates", query: {} } }],
  ];
  for (const templates of invalid) {
    const result = await s.call("PUT", "/api/app/items/meta", { templates });
    assert.equal(result.status, 400, JSON.stringify(templates));
  }
  s.node.insert("app", "templates", { _id: "source", password: "hidden", admin: true, permissions: [{ read: true }], publicValue: 1 });
  s.node.createCollection("app", "items", { templates: [binding()] });
  s.node.insert("app", "items", { _id: "target" });
  assert.deepEqual((await s.call("GET", "/api/app/items/object/target?$refDepth=0")).body, { _id: "target", publicValue: 1 });
});

test("template meta round-trips the when/merge contract with an optional target condition", async (t) => {
  const s = await fixture(t);
  const result = await s.call("PUT", "/api/app/items/meta", { templates: [binding({ kind: "asset" })] });
  const expected = { indexes: [], columns: [], templates: [{ when: {}, merge: { collection: "templates", query: { kind: "asset" } } }] };
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, expected);
  assert.deepEqual((await s.call("GET", "/api/app/items/meta")).body, expected);
  s.node.insertMany("app", "templates", [{ _id: "a", kind: "asset", value: 42 }, { _id: "b", kind: "other", value: 99 }]);
  s.node.insert("app", "items", { _id: "item" });
  assert.equal((await s.call("GET", "/api/app/items/object/item?$refDepth=0")).body.value, 42);
  result.body.templates[0].merge.query.kind = "other";
  assert.deepEqual(s.node.getCollectionMeta("app", "items"), expected);
});

test("filters, ordering, aggregates and column/compression data stay physical", async (t) => {
  const s = await fixture(t);
  s.node.insert("app", "templates", { _id: "defaults", status: "active", score: 100, payload: "fallback" });
  s.node.createCollection("app", "items", { templates: [binding()], indexes: ["status"], columns: ["score"],
    tiering: { keep: ["status", "score"], minBytes: 1 } });
  s.node.insertMany("app", "items", [{ _id: "a", score: 1, payload: "cold-".repeat(500) }, { _id: "b", status: "active", score: 2 }, { _id: "c" }]);
  await s.node.awaitIndexes("app", "items");
  const found = await s.call("POST", "/api/app/items/search", { status: "active", $refDepth: 0 });
  assert.deepEqual(found.body.map((row) => row._id), ["b"]);
  const sum = await s.call("POST", "/api/app/items/search", { $aggregate: { fields: { sum: { $sum: "score" }, count: { $count: true } } } });
  assert.deepEqual(sum.body, [{ sum: 3, count: 3 }]);
  const object = (await s.call("GET", "/api/app/items/object/a?$refDepth=0")).body;
  assert.equal(object.score, 1);
  assert.equal(object.payload, "cold-".repeat(500));
  assert.equal(s.node.get("app", "items", "a").status, undefined);
  assert.equal((await s.call("GET", "/api/app/items/object/c?$refDepth=0")).body.score, 100);
  assert.equal(s.node.get("app", "items", "c").score, undefined);
  assert.deepEqual((await s.call("POST", "/api/app/items/search", { score: 100 })).body, []);
});

test("CRUD object responses use templates without persisting defaults; minimal and NDJSON writes need no templates", async (t) => {
  const s = await fixture(t);
  s.node.insert("app", "templates", { _id: "defaults", label: "view" });
  s.node.createCollection("app", "items", { templates: [binding()] });
  for (const [method, path, body] of [
    ["POST", "/api/app/items/object", { _id: "one" }],
    ["PUT", "/api/app/items/object/one", { value: 1 }],
    ["PATCH", "/api/app/items/object/one", { $set: { value: 2 } }],
  ]) {
    const result = await s.call(method, path, body);
    assert.ok(result.status < 300, JSON.stringify(result.body));
    assert.equal(result.body.label, "view");
    assert.equal(s.node.get("app", "items", "one").label, undefined);
  }
  for (const [method, body, key] of [["POST", [{ _id: "two" }], "items"], ["PUT", [{ _id: "two", value: 1 }], "items"], ["PATCH", [{ _id: "two", $set: { value: 2 } }], "items"]]) {
    const result = await s.call(method, "/api/app/items/object", body);
    assert.equal(result.body[key][0].label, "view");
    assert.equal(s.node.get("app", "items", "two").label, undefined);
  }
  s.node.setCollectionMeta("app", "items", { templates: [{ merge: { collection: "missing", query: {} } }] });
  const blocked = await s.call("POST", "/api/app/items/object", { _id: "blocked" });
  assert.equal(blocked.status, 503);
  assert.equal(s.node.has("app", "items", "blocked"), false);
  const singleMinimal = await s.call("POST", "/api/app/items/object", { _id: "single-blocked" }, { prefer: "return=minimal" });
  assert.equal(singleMinimal.status, 503, "single-object endpoints retain their ordinary response contract");
  assert.equal(s.node.has("app", "items", "single-blocked"), false);
  const count = await s.call("POST", "/api/app/items/search", { $aggregate: { fields: { count: { $count: true } } } });
  assert.equal(count.status, 200);
  assert.deepEqual(count.body, [{ count: 2 }], "aggregates do not depend on template availability");
  const minimal = await s.call("POST", "/api/app/items/object", [{ _id: "minimal" }], { prefer: "return=minimal" });
  assert.equal(minimal.status, 201);
  for (const [method, body] of [["POST", { _id: "stream" }], ["PATCH", { _id: "stream", $set: { value: 1 } }], ["PUT", { _id: "stream", value: 2 }], ["DELETE", "stream"]]) {
    const result = await s.call(method, "/api/app/items/object", JSON.stringify(body) + "\n", { "content-type": "application/x-ndjson", prefer: "return=minimal" });
    assert.ok(result.status < 300, JSON.stringify(result.body));
  }
});

test("source queries and reference views do not recursively apply templates or run source hooks", async (t) => {
  let hooks = 0;
  const registry = createObjectHookRegistry().register("source", async (_context, next) => { hooks++; return next(); });
  const s = await fixture(t, { objectHooks: registry });
  s.node.setCollectionMeta("app", "templates", { templates: [{ merge: { collection: "missing", query: {} } }], hooks: { read: ["source"] }, structure: [{ apply: { forbiddenVirtual: true } }] });
  s.node.insert("app", "templates", { _id: "defaults", region: "EU" });
  s.node.createCollection("app", "owners", { templates: [binding()] });
  s.node.insert("app", "owners", { _id: "owner", name: "Alex" });
  s.node.createCollection("app", "items");
  s.node.insertMany("app", "items", Array.from({ length: 20 }, (_, i) => ({ _id: `item-${i}`, owner: { type: "reference", collection: "owners", value: "owner" } })));
  const result = await s.call("GET", "/api/app/items/object");
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body[0].owner.object.region, "EU");
  assert.equal(result.body[0].owner.object.forbiddenVirtual, undefined);
  assert.equal(hooks, 0);
  s.node.setCollectionMeta("app", "owners", { templates: [{ merge: { collection: "missing", query: {} } }] });
  const failed = await s.call("POST", "/api/app/items/object", { _id: "not-written", owner: { type: "reference", collection: "owners", value: "owner" } });
  assert.equal(failed.status, 503);
  assert.equal(s.node.has("app", "items", "not-written"), false);
});

test("template and expanded-result budgets fail explicitly rather than truncating defaults or committing writes", async (t) => {
  const s = await fixture(t, { imports: { maxBulkObjects: 2, maxBulkBytes: 1024, maxObjectBytes: 1024 } });
  s.node.insertMany("app", "templates", [{ _id: "a", labels: [1] }, { _id: "b", labels: [2] }, { _id: "c", labels: [3] }]);
  s.node.createCollection("app", "items", { templates: [binding()] });
  s.node.insert("app", "items", { _id: "one" });
  assert.equal((await s.call("GET", "/api/app/items/object/one")).status, 413);
  s.node.removeMany("app", "templates", ["b", "c"]);
  s.node.replace("app", "templates", "a", { large: "x".repeat(700) });
  const failed = await s.call("POST", "/api/app/items/object", [{ _id: "two" }, { _id: "three" }]);
  assert.equal(failed.status, 413);
  assert.equal(s.node.has("app", "items", "two"), false);
  assert.equal(s.node.has("app", "items", "three"), false);
});

test("template bindings and ordinary source objects survive persistence without storing virtual target fields", async (t) => {
  const storage = new MemoryObjectStorage();
  const node = new CRDTNode({ id: "persist-templates" });
  const persistence = new PersistenceManager({ node, storage, flushMs: 0, snapshotMs: 0 });
  persistence.start();
  const s = await fixture(t, { node, persistence });
  s.node.insert("app", "templates", { _id: "source", value: 42 });
  s.node.createCollection("app", "empty", { templates: [binding()] });
  s.node.createCollection("app", "items", { templates: [binding()] });
  s.node.insert("app", "items", { _id: "target" });
  assert.equal((await s.call("GET", "/api/app/items/object/target")).body.value, 42);
  await persistence.checkpoint();
  await persistence.flush();
  const fresh = new CRDTNode({ id: "restored-templates" });
  await new PersistenceManager({ node: fresh, storage }).restore();
  const restored = await fixture(t, { node: fresh });
  assert.equal(fresh.get("app", "items", "target").value, undefined);
  assert.ok(fresh.getCollectionMeta("app", "empty").templates.length);
  assert.equal(fresh.db.templateCollections.size, 2);
  assert.deepEqual(fresh.getCollectionMeta("app", "empty").templates[0], { when: {}, merge: { collection: "templates", query: {} } });
  assert.equal((await restored.call("GET", "/api/app/items/object/target")).body.value, 42);
});

test("the template collection directory follows meta changes, deletion and disposal", async (t) => {
  const s = await fixture(t), store = s.node.db;
  assert.equal(store.templateCollections.size, 0);
  s.node.createCollection("app", "items", { templates: [binding()] });
  const first = store.getCollection("app", "items");
  assert.deepEqual([...store.templateCollections], [first]);
  s.node.setCollectionMeta("app", "items", { templates: [binding(), binding()] });
  assert.equal(store.templateCollections.size, 1);
  s.node.setCollectionMeta("app", "items", {});
  assert.equal(store.templateCollections.size, 0);
  s.node.setCollectionMeta("app", "items", { templates: [binding()] });
  s.node.removeCollection("app", "items");
  assert.equal(store.templateCollections.size, 0);
  s.node.createCollection("other", "items", { templates: [binding()] });
  s.node.removeDatabase("other");
  assert.equal(store.templateCollections.size, 0);
  s.node.createCollection("third", "items", { templates: [binding()] });
  store.dispose();
  assert.equal(store.templateCollections.size, 0);
});

test("unrelated templates do not add target queries, cloned reads or collection scans to local PATCH", async (t) => {
  const s = await fixture(t);
  s.node.vectorWarmupEnabled = false;
  s.node.createCollection("app", "items");
  s.node.insert("app", "items", { _id: "item", payload: { values: Array.from({ length: 1000 }, (_, i) => i) } });
  let queries = 0, reads = 0, plans = 0;
  const find = s.node.find.bind(s.node), target = s.node.db.getCollection("app", "items"), read = target.read.bind(target);
  t.mock.method(s.node, "find", (...args) => { queries++; return find(...args); });
  t.mock.method(target, "read", (...args) => { reads++; return read(...args); });
  const originalPlan = TemplateResolver.prototype.plan;
  t.mock.method(TemplateResolver.prototype, "plan", function (...args) { plans++; return originalPlan.apply(this, args); });
  const patch = () => s.call("PATCH", "/api/app/items/object/item", { $set: { value: 1 } });
  assert.equal((await patch()).status, 200);
  const ordinaryReads = reads;
  s.node.createCollection("app", "unrelated", { templates: [binding()] });
  s.node.createCollection("other", "unrelated", { templates: [binding()] });
  t.mock.method(s.node.db.dbs, Symbol.iterator, () => { throw new Error("must not scan databases for templates"); });
  for (const suffix of ["", "?$refDepth=0"]) {
    reads = queries = 0;
    const result = await s.call("PATCH", `/api/app/items/object/item${suffix}`, { $set: { value: 2 } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(reads, ordinaryReads, "preflight must not add another detached object copy");
    assert.equal(queries, 0);
    assert.equal(plans, 0, "unrelated writes need no template resolver plans");
  }
});

test("PATCH preflight sees unchanged compressed and column references without mutating storage", async (t) => {
  const s = await fixture(t);
  s.node.createCollection("other", "owners", { templates: [{ merge: { collection: "missing", query: {} } }] });
  s.node.insert("other", "owners", { _id: "owner" });
  const owner = { type: "reference", database: "other", collection: "owners", value: "owner" };
  for (const columns of [[], ["owner"]]) {
    const collection = columns.length ? "column-items" : "cold-items";
    s.node.createCollection("app", collection, { columns, tiering: { keep: ["value"], minBytes: 1 } });
    const before = { _id: "item", value: 1, owner, payload: "cold-".repeat(500) };
    s.node.insert("app", collection, before);
    await s.node.awaitIndexes("app", collection);
    const failed = await s.call("PATCH", `/api/app/${collection}/object/item`, { $set: { value: 2 } });
    assert.equal(failed.status, 503, JSON.stringify(failed.body));
    assert.deepEqual(s.node.get("app", collection, "item"), before);
    const stripped = await s.call("PATCH", `/api/app/${collection}/object/item`, { $set: { value: 3 }, $unset: ["owner"] });
    assert.equal(stripped.status, 200, JSON.stringify(stripped.body));
    assert.equal(stripped.body.owner, undefined);
    assert.equal(stripped.body.value, 3);
  }
});

test("PATCH preflight still resolves matching rules before mutation and skips unmatched sources", async (t) => {
  const s = await fixture(t);
  s.node.createCollection("app", "items", { templates: [{ when: { active: true }, merge: { collection: "missing", query: {} } }] });
  s.node.insert("app", "items", { _id: "item", active: false, value: 1 });
  const ordinary = await s.call("PATCH", "/api/app/items/object/item?$refDepth=0", { $set: { value: 2 } });
  assert.equal(ordinary.status, 200, JSON.stringify(ordinary.body));
  const failed = await s.call("PATCH", "/api/app/items/object/item?$refDepth=0", { $set: { active: true } });
  assert.equal(failed.status, 503, JSON.stringify(failed.body));
  assert.deepEqual(s.node.get("app", "items", "item"), { _id: "item", active: false, value: 2 });
});

test("write hooks that enable templates still receive preflight before committing", async (t) => {
  let node;
  const hooks = createObjectHookRegistry().register("enable-templates", async (_context, next) => {
    node.setCollectionMeta("app", "items", { templates: [{ merge: { collection: "missing", query: {} } }] });
    return next();
  });
  const s = await fixture(t, { objectHooks: hooks });
  node = s.node;
  node.createCollection("app", "items", { hooks: { create: ["enable-templates"] } });
  const result = await s.call("POST", "/api/app/items/object", { _id: "blocked" });
  assert.equal(result.status, 503, JSON.stringify(result.body));
  assert.equal(node.has("app", "items", "blocked"), false);
});

for (const writeMode of ["multiwriter", "primary"]) {
  test(`remote PATCH preflight contacts only the relevant shard (${writeMode})`, async (t) => {
    const secret = "scoped-template-check";
    const states = await startTestServers(Array.from({ length: 3 }, (_, i) => ({
      node: new CRDTNode({ id: `scoped-${i}`, writeMode }), auth: false, clusterSecret: secret, bootstrapLogger: null,
      forwardTimeoutMs: 200, replicationHints: { enabled: false },
    })), (urls) => ({ shards: Object.fromEntries(urls.map((url, i) => [`s${i}`, { peers: [{ nodeId: `scoped-${i}`, url }] }])) }));
    t.after(() => closeTestServers(states));
    for (const state of states) {
      state.replication.enabled = false;
      state.node.createCollection("app", "items");
      state.node.createCollection("other", "unrelated", { templates: [binding()] });
    }
    let id = 0;
    while (states[0].node.shardForObject("app", "items", String(id)) !== "s1") id++;
    states[1].node.insert("app", "items", { _id: String(id), value: 1 });
    states[2].server.closeAllConnections();
    await new Promise((resolve) => states[2].server.close(resolve));
    const result = await call(states[0], "PATCH", `/api/app/items/object/${id}`, { $set: { value: 2 } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.value, 2);
    assert.equal(states[1].node.get("app", "items", String(id)).value, 2);
    const rows = [[], []];
    for (let candidate = 0; rows.some((group) => group.length < 300); candidate++) {
      const object = { _id: `bulk-${candidate}`, value: candidate };
      const shard = states[0].node.shardForObject("app", "items", object._id);
      const index = shard === "s0" ? 0 : shard === "s1" ? 1 : -1;
      if (index >= 0 && rows[index].length < 300) rows[index].push(object);
    }
    for (const [index, group] of rows.entries()) states[index].node.insertMany("app", "items", group);
    const patches = rows.flat().map((object) => ({ _id: object._id, $set: { value: -1 } }));
    const bulk = await call(states[0], "PATCH", "/api/app/items/object", patches);
    assert.equal(bulk.status, 200, JSON.stringify(bulk.body));
    assert.equal(bulk.body.updated, 600);
    assert.equal(bulk.body.items.length, 600);
    for (const [index, group] of rows.entries()) {
      for (const object of group) assert.equal(states[index].node.get("app", "items", object._id).value, -1);
    }
  });
}

test("source permissions and target permissions remain independent and virtual fields never grant access", async (t) => {
  const s = await fixture(t, { auth: { jwtSecret: "template-auth", users: [
    { _id: "reader", username: "reader", password: "test", permissions: [{ perm: "r", query: { visible: true } }] },
    { _id: "writer", username: "writer", password: "test", collectionPermissions: { write: ["items"] } },
    { _id: "scoped", username: "scoped", password: "test", collectionPermissions: { read: ["items"], write: ["items"] } },
  ] }, environment: { OBJYDB_ADMIN_PASSWORD: "admin-test" } });
  s.node.insert("app", "templates", { _id: "source", visible: true, value: 42 });
  s.node.createCollection("app", "items", { templates: [binding()] });
  s.node.insertMany("app", "items", [{ _id: "visible", visible: true }, { _id: "hidden" }]);
  const login = async (username) => (await s.call("POST", "/api/_global/users/auth", { username, password: "test" })).body.accessToken;
  const reader = { authorization: `Bearer ${await login("reader")}` };
  const result = await s.call("GET", "/api/app/items/object", undefined, reader);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.map((row) => row._id), ["visible"]);
  assert.equal(result.body[0].value, 42);
  s.node.replace("app", "templates", "source", { visible: false, value: 99 });
  assert.equal((await s.call("GET", "/api/app/items/object/visible", undefined, reader)).body.value, undefined);
  const writer = { authorization: `Bearer ${await login("writer")}` };
  const created = await s.call("POST", "/api/app/items/object", { _id: "write-only" }, writer);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(created.body, { inserted: 1 });
  const scoped = { authorization: `Bearer ${await login("scoped")}` };
  assert.equal((await s.call("GET", "/api/app/items/object/visible", undefined, scoped)).status, 403);
  assert.equal((await s.call("POST", "/api/app/items/object", { _id: "blocked-reader" }, scoped)).status, 403);
  assert.equal(s.node.has("app", "items", "blocked-reader"), false);
});

for (const writeMode of ["multiwriter", "primary"]) {
  test(`sharded templates use the existing ${writeMode} routing, query order and failure policy`, async (t) => {
    const secret = "templates-cluster";
    const states = await startTestServers(Array.from({ length: 4 }, (_, index) => ({
      node: new CRDTNode({ id: `template-${index}`, writeMode }), auth: false, clusterSecret: secret,
      forwardTimeoutMs: 1000, replicationTimeoutMs: 1000, bootstrapLogger: null, replicationHints: { enabled: false },
    })), (urls) => ({ shards: { s0: { peers: urls.slice(0, 2).map((url, i) => ({ url, nodeId: `template-${i}` })) },
      s1: { peers: urls.slice(2).map((url, i) => ({ url, nodeId: `template-${i + 2}` })) } } }));
    t.after(() => closeTestServers(states));
    for (const { node, replication } of states) {
      replication.enabled = false;
      node.createCollection("app", "templates", { indexes: ["kind"] });
      node.createCollection("app", "items", { templates: [binding({ kind: "base", $sort: { value: "asc" } })] });
    }
    const source = Array.from({ length: 601 }, (_, i) => ({ _id: `t-${i}`, kind: "base", value: i }));
    const inserted = await call(states[1], "POST", "/api/app/templates/object", source, { prefer: "return=minimal" });
    assert.equal(inserted.status, 201, JSON.stringify(inserted.body));
    assert.equal((await call(states[1], "POST", "/api/app/items/object", [{ _id: "target" }], { prefer: "return=minimal" })).status, 201);
    for (const { node } of states) await node.syncAll();
    for (const state of states) {
      const read = await call(state, "GET", "/api/app/items/object/target?$refDepth=0");
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(read.body.value, 600);
      assert.equal(read.body._id, "target");
      assert.equal(state.node.get("app", "items", "target")?.value, undefined);
    }
    if (writeMode === "primary") {
      const shard = states[0].node.shardForObject("app", "templates", "t-600");
      const writer = states[shard === "s0" ? 0 : 2];
      writer.node.replace("app", "templates", "t-600", { kind: "base", value: 999 });
      // The receiving replica is deliberately stale; source reads must still use the writer.
      assert.equal((await call(states[1], "GET", "/api/app/items/object/target?$refDepth=0")).body.value, 999);
    }
    const failed = states[2];
    failed.server.closeAllConnections();
    await new Promise((resolve) => failed.server.close(resolve));
    const read = await call(states[1], "GET", "/api/app/items/object/target?$refDepth=0");
    assert.equal(read.status, writeMode === "primary" ? 503 : 200, JSON.stringify(read.body));
    if (writeMode === "primary") {
      const write = await call(states[1], "POST", "/api/app/items/object", { _id: "must-not-commit" });
      assert.equal(write.status, 503);
      assert.ok(states.every(({ node }) => !node.has("app", "items", "must-not-commit")));
    }
  });
}

test("template selection supports reference filters and vectors; vector target results receive the same view", async (t) => {
  const s = await fixture(t);
  s.node.createCollection("app", "categories");
  s.node.insertMany("app", "categories", [{ _id: "asset", kind: "asset" }, { _id: "other", kind: "other" }]);
  s.node.insertMany("app", "templates", [{ _id: "a", label: "asset", _vec: [1, 0], category: { type: "reference", collection: "categories", value: "asset" } },
    { _id: "b", label: "other", _vec: [0, 1], category: { type: "reference", collection: "categories", value: "other" } }]);
  s.node.createCollection("app", "items", { templates: [binding({ "category.object.kind": "asset" })] });
  s.node.insert("app", "items", { _id: "target", _vec: [1, 0] });
  await s.node.awaitVectorIndexes();
  const read = await s.call("GET", "/api/app/items/object/target?$refDepth=0");
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.label, "asset");
  assert.equal(read.body.category.object, undefined);
  s.node.setCollectionMeta("app", "items", { templates: [binding({ $vector: { vector: [0, 1], limit: 1 } })] });
  const vector = await s.call("POST", "/api/app/items/search", { $vector: { vector: [1, 0], limit: 1 }, $refDepth: 0 });
  assert.equal(vector.status, 200, JSON.stringify(vector.body));
  assert.equal(vector.body[0].label, "other");
  assert.equal(vector.body[0]._score, 1);
});

test("referenced template budgets and absent reference targets are checked before full writes", async (t) => {
  const s = await fixture(t, { imports: { maxBulkObjects: 5, maxBulkBytes: 1024, maxObjectBytes: 1024 } });
  s.node.insert("app", "templates", { _id: "large", large: "x".repeat(700) });
  s.node.createCollection("app", "owners", { templates: [binding()] });
  s.node.insert("app", "owners", { _id: "owner" });
  s.node.createCollection("app", "items");
  const reference = { type: "reference", collection: "owners", value: "owner" };
  const write = await s.call("POST", "/api/app/items/object", [{ _id: "a", owner: reference }, { _id: "b", owner: reference }]);
  assert.equal(write.status, 413);
  assert.equal(s.node.has("app", "items", "a"), false);
  s.node.setCollectionMeta("app", "owners", { templates: [{ merge: { collection: "missing", query: {} } }] });
  const absent = await s.call("POST", "/api/app/items/object", { _id: "absent", owner: { ...reference, value: "missing" } });
  assert.equal(absent.status, 201, JSON.stringify(absent.body));
  assert.equal(absent.body.owner.object, null);
});

test("unmatched target rules do not fetch sources and a mixed page resolves each matching source once", async (t) => {
  const s = await fixture(t);
  s.node.insert("app", "templates", { _id: "source", label: "view" });
  s.node.createCollection("app", "items", { templates: [binding({}, { active: true }), { when: { archived: true }, merge: { collection: "missing", query: {} } }] });
  s.node.insertMany("app", "items", [{ _id: "a", active: false }, { _id: "b", active: true }, { _id: "c", active: false }]);
  let queries = 0;
  const original = s.node.find.bind(s.node);
  t.mock.method(s.node, "find", (...args) => { if (args[1] === "templates") queries++; return original(...args); });
  assert.equal((await s.call("GET", "/api/app/items/object/a?$refDepth=0")).status, 200);
  assert.equal(queries, 0);
  const all = await s.call("GET", "/api/app/items/object?$refDepth=0");
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual(all.body.map((row) => row.label), [undefined, "view", undefined]);
  assert.equal(queries, 1);
});

test("cross-database reference templates are preflighted and source changes leave CAS versions physical", async (t) => {
  const s = await fixture(t, { node: new CRDTNode({ id: "cas-template", writeMode: "primary" }) });
  s.node.createCollection("other", "owners", { templates: [{ merge: { collection: "missing", query: {} } }] });
  s.node.insert("other", "owners", { _id: "owner" });
  s.node.createCollection("app", "items");
  const failed = await s.call("POST", "/api/app/items/object", { _id: "blocked", owner: { type: "reference", database: "other", collection: "owners", value: "owner" } });
  assert.equal(failed.status, 503);
  assert.equal(s.node.has("app", "items", "blocked"), false);
  s.node.setCollectionMeta("app", "items", { templates: [binding()] });
  s.node.insert("app", "templates", { _id: "source", label: "old" });
  s.node.insert("app", "items", { _id: "item", value: 1 });
  const version = s.node.objectVersion("app", "items", "item");
  s.node.replace("app", "templates", "source", { label: "new" });
  assert.equal(s.node.objectVersion("app", "items", "item"), version);
  assert.equal((await s.call("GET", "/api/app/items/object/item?$refDepth=0")).body.label, "new");
});

test("remote template responses share one byte budget across shard fan-out and recover on the next request", async (t) => {
  const states = await startTestServers(Array.from({ length: 3 }, (_, index) => ({
    node: new CRDTNode({ id: `budget-${index}` }), auth: false, clusterSecret: "template-budget", bootstrapLogger: null,
    imports: { maxBulkObjects: 4, maxBulkBytes: 1024, maxObjectBytes: 1024 },
    replicationHints: { enabled: false }, forwardTimeoutMs: 1000,
  })), (urls) => ({ shards: Object.fromEntries(urls.map((url, index) => [`s${index}`, { peers: [{ url, nodeId: `budget-${index}` }] }])) }));
  t.after(() => closeTestServers(states));
  for (const { node } of states) {
    node.createCollection("app", "templates");
    node.createCollection("app", "items", { templates: [binding()] });
  }
  for (let index = 1; index < states.length; index++) {
    let id = 0;
    while (states[index].node.shardForObject("app", "templates", String(id)) !== `s${index}`) id++;
    states[index].node.insert("app", "templates", { _id: String(id), large: "x".repeat(700) });
  }
  const failed = await call(states[0], "POST", "/api/app/items/object", { _id: "blocked" });
  assert.equal(failed.status, 413, JSON.stringify(failed.body));
  assert.ok(states.every(({ node }) => !node.has("app", "items", "blocked")));
  for (const object of states[2].node.find("app", "templates", {})) states[2].node.remove("app", "templates", object._id);
  const retry = await call(states[0], "POST", "/api/app/items/object", { _id: "blocked" });
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
  assert.equal(retry.body.large.length, 700);
});

test("preflight combines partial physical references and defaults without mutating either", async (t) => {
  const s = await fixture(t);
  s.node.insert("app", "templates", { _id: "reference-default", owner: { type: "reference", collection: "owners", value: "default-owner" } });
  s.node.createCollection("app", "items", { templates: [binding()] });
  s.node.createCollection("app", "owners");
  s.node.insert("app", "owners", { _id: "actual-owner", region: "EU" });
  const physical = { _id: "item", owner: { value: "actual-owner" } };
  const created = await s.call("POST", "/api/app/items/object", physical);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.owner.object.region, "EU");
  assert.deepEqual(s.node.get("app", "items", "item"), physical);
  assert.equal(s.node.get("app", "templates", "reference-default").owner.value, "default-owner");
  s.node.setCollectionMeta("app", "owners", { templates: [{ merge: { collection: "missing", query: {} } }] });
  const failed = await s.call("POST", "/api/app/items/object", { _id: "blocked", owner: { value: "actual-owner" } });
  assert.equal(failed.status, 503);
  assert.equal(s.node.has("app", "items", "blocked"), false);
  const masked = await s.call("POST", "/api/app/items/object", { _id: "masked", owner: null });
  assert.equal(masked.status, 201, JSON.stringify(masked.body));
  assert.equal(masked.body.owner, null);
});

test("preflight includes references to objects created by the same bulk, including self references", async (t) => {
  const s = await fixture(t, { imports: { maxBulkObjects: 5, maxBulkBytes: 1024, maxObjectBytes: 1024 } });
  s.node.insert("app", "templates", { _id: "source", large: "x".repeat(600), owner: { type: "reference", collection: "items", value: "new" } });
  s.node.createCollection("app", "items", { templates: [binding()] });
  const failed = await s.call("POST", "/api/app/items/object", [{ _id: "new" }]);
  assert.equal(failed.status, 413, JSON.stringify(failed.body));
  assert.equal(s.node.has("app", "items", "new"), false);
});

test("keep-alive requests release template plans after successful and failed operations", async (t) => {
  const s = await fixture(t);
  let request;
  s.server.on("request", (incoming) => { request = incoming; });
  s.node.insert("app", "templates", { _id: "source", value: 1 });
  s.node.createCollection("app", "items", { templates: [binding()] });
  s.node.insert("app", "items", { _id: "item" });
  for (const status of [200, 503]) {
    assert.equal((await s.call("GET", "/api/app/items/object/item")).status, status);
    assert.ok(!Object.getOwnPropertySymbols(request).some((key) => key.description === "template resolver"));
    s.node.setCollectionMeta("app", "items", { templates: [{ merge: { collection: "missing", query: {} } }] });
  }
});

test("disconnecting a template read cancels its remote source request", async (t) => {
  let received, closed;
  const requested = new Promise((resolve) => { received = resolve; });
  const peer = createServer((_req, res) => {
    closed = once(res, "close", { signal: AbortSignal.timeout(1000) });
    received();
  });
  await new Promise((resolve) => peer.listen(0, "127.0.0.1", resolve));
  t.after(() => { peer.closeAllConnections(); return new Promise((resolve) => peer.close(resolve)); });
  const s = await fixture(t, { forwardTimeoutMs: 10_000 });
  s.node.replaceShardMap(shardMapFromHttp({ shards: {
    s0: { peers: [{ nodeId: s.node.id, url: s.url }] },
    s1: { peers: [{ nodeId: "delayed-source", url: `http://127.0.0.1:${peer.address().port}` }] },
  } }, s.node.id));
  s.node.createCollection("app", "items", { templates: [binding()] });
  let id = 0;
  while (s.node.shardForObject("app", "items", String(id)) !== "s0") id++;
  s.node.insert("app", "items", { _id: String(id) });
  const controller = new AbortController();
  const pending = fetch(`${s.url}/api/app/items/object/${id}`, { signal: controller.signal });
  await requested;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await closed;
});

test("CAS hook lookups and the response share one operation-scoped template query", async (t) => {
  const hooks = createObjectHookRegistry().register("lookup", async (context, next) => {
    assert.equal((await context.lookup.get("owners", "owner")).label, "view");
    assert.equal((await context.lookup.find("owners", {}))[0].label, "view");
    return next();
  });
  const s = await fixture(t, { node: new CRDTNode({ id: "hook-template", writeMode: "primary" }), objectHooks: hooks });
  s.node.insert("app", "templates", { _id: "source", label: "view" });
  s.node.createCollection("app", "owners", { templates: [binding()] });
  s.node.insert("app", "owners", { _id: "owner" });
  s.node.createCollection("app", "items", { templates: [binding()], hooks: { read: ["lookup"] } });
  s.node.insert("app", "items", { _id: "item" });
  let queries = 0;
  const find = s.node.find.bind(s.node);
  t.mock.method(s.node, "find", (...args) => { if (args[1] === "templates") queries++; return find(...args); });
  const result = await s.call("GET", "/api/app/items/object/item", undefined, { "x-objydb-cas": "1" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.label, "view");
  assert.equal(queries, 1);
});
