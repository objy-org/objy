import { test } from "node:test";
import assert from "node:assert/strict";
import { AuthService } from "../src/auth.js";
import { aggregateRows } from "../src/aggregate.js";
import { CRDTNode, localPeer } from "../src/crdt.js";
import { MemoryObjectStorage } from "../src/object-storage.js";
import { PersistenceManager } from "../src/persistence.js";
import { nodeCompression } from "../src/node-runtime.js";
import { startServer, shardMapFromHttp, createObjectHookRegistry } from "../src/server.js";

const READER = { permissions: [{ query: {}, perm: "r" }] };
const SECRET = "aggregate-visibility-tests";
const rows = [
  { _id: "a", kind: "x", score: 10, visible: true, password: "hidden-a",
    profile: { label: "same", password: "nested-a" }, entries: [{ _vec: [1, 2] }] },
  { _id: "b", kind: "x", score: 20, visible: true, password: "hidden-b",
    profile: { label: "same", password: "nested-b" }, entries: [{ _vec: [3, 4] }] },
  { _id: "c", kind: "y", score: 60, visible: false, password: "hidden-c",
    profile: { label: "same", password: "nested-c" }, entries: [{ _vec: [5, 6] }] },
];

async function fixture(t, options = {}) {
  const state = await startServer({ port: { host: "127.0.0.1", port: 0 },
    auth: { jwtSecret: SECRET }, clusterSecret: SECRET, environment: {}, bootstrapLogger: null, ...options });
  const base = `http://127.0.0.1:${state.port}`;
  state.node.url = base;
  state.node.createCollection("app", "docs");
  t.after(async () => {
    await state.migration.stop();
    await state.replication.stop();
    state.server.closeAllConnections();
    await new Promise((resolve) => state.server.close(resolve));
    state.node.db.dispose();
  });
  const token = (grants = READER) => state.auth.enabled ? state.auth.issueTokenPair("app", "users", {
    _id: "reader", username: "reader", ...grants,
  }).accessToken : "";
  const query = async (method, body, grants = READER, collection = "docs", headers = {}) => {
    const response = await fetch(`${base}/api/app/${collection}/${method === "GET" ? `object?q=${encodeURIComponent(JSON.stringify(body))}` : "search"}`, {
      method, headers: { authorization: `Bearer ${token(grants)}`, "content-type": "application/json", ...headers },
      body: method === "GET" ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), path: response.headers.get("x-objydb-query-path") };
  };
  return { ...state, base, token, query };
}

test("aggregation visibility uses source paths, not output aliases or sort keys", () => {
  const auth = new AuthService({}, {});
  for (const path of ["password", "password.hash", "password.0"]) {
    assert.throws(() => auth.assertAggregateReadable({ groupBy: ["kind", path], fields: {} }), { status: 403 });
    for (const op of ["$sum", "$avg", "$min", "$max", "$count"]) {
      assert.throws(() => auth.assertAggregateReadable({ fields: { safe: { [op]: path } } }), { status: 403 });
    }
    for (const metric of ["sum", "avg", "min", "max"]) {
      for (const operand of [path, [path], [[path]]]) {
        assert.throws(() => auth.assertAggregateReadable({ [metric]: operand }), { status: 403 });
      }
    }
    assert.throws(() => auth.assertAggregateReadable({ groupBy: [path] }), { status: 403 });
  }
  auth.assertAggregateReadable({ fields: { password: { $sum: "score" }, _vec: { $count: true } },
    $sort: { password: -1 }, min: ["password"] }); // Inactive legacy syntax is not an input.
  auth.assertAggregateResultReadable([{ password: 30, _vec: 2, label: "password" }]);
  for (const value of [{ password: null }, [{ nested: { _vec: [] } }]]) {
    auth.assertAggregateResultReadable([{ alias: value }]);
    auth.assertAggregateResultReadable({ min: { profile: value } });
  }
  for (const path of ["_vec", "_vec.0", "profile.password", "entries.0._vec", "settings.object.password"]) {
    auth.assertAggregateReadable({ groupBy: path, fields: { n: { $count: path } } });
  }
  const owner = { type: "reference", collection: "people", value: "person",
    object: { password: "protected", profile: { password: "ordinary-data" } } };
  const object = { owner, settings: { object: { password: "not-a-reference" } } };
  for (const path of ["owner.object", "owner.object.password"]) {
    assert.throws(() => auth.readAggregateValue(object, path), { status: 403 });
  }
  assert.equal(auth.readAggregateValue(object, "owner.object.profile.password"), "ordinary-data");
  assert.equal(auth.readAggregateValue(object, "settings.object.password"), "not-a-reference");
  assert.throws(() => auth.assertAggregateResultReadable([{ alias: { nested: [owner] } }]), { status: 403 });
  assert.throws(() => auth.assertAggregateReadable({ fields: { n: { $unknown: "score" } } }), /unknown operator/);
});

test("both public query routes reject protected sources before execution, including for admins", async (t) => {
  const { node, query } = await fixture(t);
  node.insertManyCount("app", "docs", rows);
  let executed = 0;
  const aggregate = node.aggregate.bind(node);
  node.aggregate = (...args) => { executed++; return aggregate(...args); };
  const specs = [
    { groupBy: "password", fields: { n: { $count: true } } },
    { groupBy: ["kind", "password.hash"], fields: {} },
    { fields: { renamed: { $min: "password" } } },
    { fields: { n: { $count: "password" } } },
    { groupBy: ["password"] }, { min: [["password"]] }, { max: ["password"] },
  ];
  for (const method of ["GET", "POST"]) for (const grants of [READER, { admin: true }]) {
    for (const $aggregate of specs) {
      const result = await query(method, { $aggregate }, grants);
      assert.equal(result.status, 403, JSON.stringify(result));
      assert.match(result.body.error, /top-level password/);
      assert.equal(JSON.stringify(result.body).includes("hidden-a"), false);
    }
  }
  assert.equal(executed, 0);
  // Trusted engine consumers, including authentication, still see raw fields.
  assert.deepEqual(node.aggregate("app", "docs", {}, { fields: { first: { $min: "password" } } }), [{ first: "hidden-a" }]);
});

test("ordinary nested passwords and vectors remain usable as aggregate data across storage plans", async (t) => {
  const { node, query, base } = await fixture(t, { node: new CRDTNode({ storage: { compression: nodeCompression } }) });
  node.insertManyCount("app", "docs", rows);
  const metas = [
    {}, { indexes: ["profile", "entries"] }, { columns: ["profile", "entries", "score"] },
    { tiering: { mode: "compressedMemory", offload: ["profile", "entries"], minBytes: 1 } },
  ];
  for (const meta of metas) {
    node.setCollectionMeta("app", "docs", meta);
    for (const ready of [false, true]) {
      if (ready) await node.awaitIndexes("app", "docs");
      for (const method of ["GET", "POST"]) for (const $aggregate of [
        { groupBy: "profile", fields: { n: { $count: true } } },
        { groupBy: "entries", fields: { n: { $count: true } } },
        { min: ["profile"] }, { max: ["entries"] }, { groupBy: "profile" },
        { fields: { first: { $min: "profile.password" }, count: { $count: "entries.0._vec" } } },
      ]) {
        const result = await query(method, { $aggregate });
        assert.equal(result.status, 200, JSON.stringify({ meta, ready, result }));
        assert.deepEqual(result.body, aggregateRows(rows, $aggregate));
      }
    }
  }
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
});

test("safe aggregations preserve aliases, calculations, paging and permission filters across plans", async (t) => {
  const { node, query, base, token } = await fixture(t);
  node.insertManyCount("app", "docs", rows);
  const grants = { permissions: [{ query: { visible: true }, perm: "r" }] };
  const specs = [
    { fields: { password: { $sum: "score" }, _vec: { $avg: "score" }, n: { $count: true } } },
    { groupBy: "kind", fields: { n: { $count: true } } },
    { groupBy: "kind", fields: { password: { $min: "score" }, _vec: { $max: "score" }, n: { $count: "score" } }, $sort: { password: -1 }, $page: 1, $pageSize: 1 },
    { sum: ["score"], avg: ["score"], min: ["score"], max: ["score"] },
    { groupBy: "kind", sum: ["score"], avg: ["score"] },
  ];
  const paths = new Set();
  for (const meta of [{}, { indexes: ["kind"] }, { indexes: ["kind"], columns: ["score"] }]) {
    node.setCollectionMeta("app", "docs", meta);
    await node.awaitIndexes("app", "docs");
    for (const actor of [READER, grants]) for (const method of ["GET", "POST"]) for (const $aggregate of specs) {
      const result = await query(method, { $aggregate }, actor);
      assert.equal(result.status, 200, JSON.stringify(result));
      assert.deepEqual(result.body, aggregateRows(actor === READER ? rows : rows.filter((row) => row.visible), $aggregate));
      paths.add(result.path);
    }
  }
  assert.ok(paths.has("aggregate-scan"));
  assert.ok([...paths].some((path) => path.includes("index")));
  assert.ok([...paths].some((path) => path.includes("column")));
  const response = await fetch(`${base}/api/app/docs/object/a`, { headers: { authorization: `Bearer ${token()}` } });
  const object = await response.json();
  assert.equal(object.password, undefined);
  assert.deepEqual(object.profile, rows[0].profile);
  assert.deepEqual(object.entries, rows[0].entries);
});

test("raw vector inputs are not forbidden by aggregation visibility policy", async (t) => {
  const { node, query, base, token } = await fixture(t);
  node.insertManyCount("app", "docs", [{ _id: "vector", _vec: [2, 3], profile: { _vec: [4, 5] } }]);
  for (const method of ["GET", "POST"]) for (const $aggregate of [
    { groupBy: "_vec", fields: { n: { $count: true } } },
    { fields: { total: { $sum: "_vec.0" }, count: { $count: "_vec" } } },
    { min: ["_vec"] },
  ]) {
    const result = await query(method, { $aggregate });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.deepEqual(result.body, JSON.parse(JSON.stringify(aggregateRows([node.get("app", "docs", "vector")], $aggregate))));
  }
  const response = await fetch(`${base}/api/app/docs/object/vector`, { headers: { authorization: `Bearer ${token()}` } });
  const object = await response.json();
  assert.equal(object._vec, undefined);
  assert.deepEqual(object.profile._vec, [4, 5]);
});

test("container validation only inspects readable aggregate results, not excluded objects", async (t) => {
  const { node, query } = await fixture(t);
  node.insertManyCount("app", "docs", [
    { _id: "public", visible: true, profile: { label: "safe" } },
    { _id: "private", visible: false, profile: { password: "private" } },
  ]);
  const grants = { permissions: [{ query: { visible: true }, perm: "r" }] };
  const result = await query("POST", { $aggregate: { groupBy: "profile", fields: { n: { $count: true } } } }, grants);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, [{ profile: { label: "safe" }, n: 1 }]);
});

test("reference reads and aggregates protect target roots without reserving nested application names", async (t) => {
  const { node, query, base, token } = await fixture(t);
  node.insertManyCount("app", "people", [{ _id: "person", team: "engineering", password: "reference-secret",
    profile: { password: "nested-reference-secret" } }]);
  node.insertManyCount("app", "docs", [{ _id: "doc", score: 7,
    owner: { type: "reference", collection: "people", value: "person" },
    settings: { object: { password: "application-data" } } }]);
  for (const method of ["GET", "POST"]) for (const $aggregate of [
    { groupBy: "owner.object.password", fields: { n: { $count: true } } },
    { groupBy: "owner.object", fields: { n: { $count: true } } },
    { min: ["owner.object"] }, { min: ["owner", "owner.object.team"] },
  ]) assert.equal((await query(method, { $aggregate, $refDepth: 0 })).status, 403);
  const result = await query("POST", { $aggregate: { groupBy: "owner.object.team", fields: { n: { $count: true } } } });
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.deepEqual(result.body, [{ "owner.object.team": "engineering", n: 1 }]);
  for (const path of ["owner.object.profile.password", "settings.object.password"]) {
    const result = await query("POST", { $aggregate: { fields: { value: { $min: path } } } });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.deepEqual(result.body, [{ value: path.startsWith("owner") ? "nested-reference-secret" : "application-data" }]);
  }
  const response = await fetch(`${base}/api/app/docs/object/doc?$refDepth=2`, { headers: { authorization: `Bearer ${token()}` } });
  const object = await response.json();
  assert.equal(object.owner.object.password, undefined);
  assert.deepEqual(object.owner.object.profile, { password: "nested-reference-secret" });
  assert.deepEqual(object.settings, { object: { password: "application-data" } });
  assert.equal(node.getField("app", "people", "person", "password"), "reference-secret");
});

test("hook-modified aggregate sources are checked after hooks run", async (t) => {
  let calls = 0;
  const hooks = createObjectHookRegistry().register("change-source", async (context, next) => {
    calls++;
    context.input.query.$aggregate.fields.total.$sum = "password";
    await next();
  });
  const { node, query } = await fixture(t, { objectHooks: hooks });
  node.setCollectionMeta("app", "docs", { hooks: { read: ["change-source"] } });
  node.insertManyCount("app", "docs", rows);
  for (const method of ["GET", "POST"]) {
    assert.equal((await query(method, { $aggregate: { fields: { total: { $sum: "score" } } } })).status, 403);
  }
  assert.equal(calls, 2);
});

test("explicitly disabled authentication retains raw read and aggregate behavior", async (t) => {
  const { node, query } = await fixture(t, { auth: false });
  node.insertManyCount("app", "docs", rows);
  for (const method of ["GET", "POST"]) for (const $aggregate of [
    { fields: { exposed: { $min: "password" } } },
    { groupBy: "profile", fields: { n: { $count: true } } }, { min: ["profile"] },
  ]) {
    const result = await query(method, { $aggregate });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, aggregateRows(rows, $aggregate));
  }
});

test("shard partials preserve nested application data while protecting root passwords", async (t) => {
  const states = [];
  for (const id of ["a", "b"]) states.push(await fixture(t, { node: new CRDTNode({ id }) }));
  const map = { shards: Object.fromEntries(states.map((s) => [s.node.id, { peers: [{ nodeId: s.node.id, url: s.base }] }])) };
  for (const state of states) state.node.replaceShardMap(shardMapFromHttp(map, state.node.id, { secret: SECRET }));
  const all = Array.from({ length: 120 }, (_, index) => ({ ...rows[index % rows.length], _id: `doc-${index}`, score: index }));
  for (const state of states) {
    state.node.setCollectionMeta("app", "docs", { indexes: ["kind", "profile"], columns: ["score"] });
    state.node.insertManyCount("app", "docs", all.filter((row) => state.node.shardForObject("app", "docs", row._id) === state.node.id));
    await state.node.awaitIndexes("app", "docs");
  }
  for (const state of states) for (const method of ["GET", "POST"]) {
    const $aggregate = { groupBy: "kind", fields: { password: { $sum: "score" }, _vec: { $avg: "score" },
      low: { $min: "score" }, high: { $max: "score" }, n: { $count: true } }, $sort: { password: -1 }, $pageSize: 1 };
    const result = await state.query(method, { $aggregate });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.deepEqual(result.body, aggregateRows(all, $aggregate));
    assert.equal((await state.query(method, { $aggregate: { groupBy: "password", fields: {} } })).status, 403);
    const grouped = { groupBy: "profile", fields: { n: { $count: true } }, $sort: { profile: 1 } };
    const resultWithNestedData = await state.query(method, { $aggregate: grouped });
    assert.equal(resultWithNestedData.status, 200);
    assert.deepEqual(resultWithNestedData.body, aggregateRows(all, grouped));
  }
  // Forwarded partials preserve ordinary nested data too.
  assert.equal((await states[1].query("GET", { $aggregate: { groupBy: "profile", fields: { n: { $count: true } }, $partial: true } }, READER, "docs", {
    "x-objydb-forwarded": "1", "x-objydb-target-shard": "b", "x-objydb-cluster-secret": SECRET,
  })).status, 200);
});

test("replication and snapshot restore keep raw fields available to trusted engine consumers", async (t) => {
  const { node: source } = await fixture(t);
  const replica = new CRDTNode({ id: "replica" }), restored = new CRDTNode({ id: "restored" });
  const persistence = new PersistenceManager({ node: source, storage: new MemoryObjectStorage(), flushMs: 0, snapshotMs: 0 });
  persistence.start();
  try {
    source.insertManyCount("app", "docs", rows);
    replica.addPeer(localPeer(source));
    await replica.syncAll();
    await persistence.checkpoint();
    await new PersistenceManager({ node: restored, storage: persistence.storage, flushMs: 0, snapshotMs: 0 }).restore();
    for (const node of [replica, restored]) {
      assert.equal(node.getField("app", "docs", "a", "password"), "hidden-a");
      assert.deepEqual(node.aggregate("app", "docs", {}, { min: ["password"] }), { count: 3, min: { password: "hidden-a" } });
    }
  } finally {
    await persistence.stop();
    replica.db.dispose();
    restored.db.dispose();
  }
});

test("remote references hide target root passwords but keep nested application passwords usable", async (t) => {
  const states = [];
  for (const id of ["a", "b"]) states.push(await fixture(t, { node: new CRDTNode({ id }) }));
  const map = { shards: Object.fromEntries(states.map((s) => [s.node.id, { peers: [{ nodeId: s.node.id, url: s.base }] }])) };
  for (const state of states) {
    state.node.replaceShardMap(shardMapFromHttp(map, state.node.id, { secret: SECRET }));
    state.node.createCollection("app", "people");
  }
  const idFor = (collection, shard) => {
    let index = 0;
    while (states[0].node.shardForObject("app", collection, `row-${index}`) !== shard) index++;
    return `row-${index}`;
  };
  const person = idFor("people", "b"), doc = idFor("docs", "a");
  states[1].node.insertManyCount("app", "people", [{ _id: person, password: "remote-root", profile: { password: "application-value" } }]);
  states[0].node.insertManyCount("app", "docs", [{ _id: doc, owner: { type: "reference", collection: "people", value: person } }]);
  for (const state of states) {
    const response = await fetch(`${state.base}/api/app/docs/object/${doc}`, { headers: { authorization: `Bearer ${state.token()}` } });
    assert.equal(response.status, 200);
    const object = await response.json();
    assert.equal(object.owner.object.password, undefined);
    assert.equal(object.owner.object.profile.password, "application-value");
    for (const method of ["GET", "POST"]) {
      assert.equal((await state.query(method, { $aggregate: { fields: { value: { $min: "owner.object.password" } } } })).status, 403);
      const result = await state.query(method, { $aggregate: { fields: { value: { $min: "owner.object.profile.password" } } } });
      assert.equal(result.status, 200, JSON.stringify(result));
      assert.deepEqual(result.body, [{ value: "application-value" }]);
    }
  }
});
