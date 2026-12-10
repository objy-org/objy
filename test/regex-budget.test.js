import { test } from "node:test";
import assert from "node:assert/strict";
import { CRDTNode } from "../src/crdt.js";
import { guardRegexQuery, matchesQuery, queryUsesRegex } from "../src/query.js";
import { canRead } from "../src/permissions.js";
import { compileStructure, materializeStructure } from "../src/structure.js";
import { normalizeConfig } from "../src/config.js";
import { regexBudgetActive, withRegexBudget } from "../src/regex-budget.js";
import { testServer } from "../ui/tests/helpers/server.mjs";
import { shardMapFromHttp } from "../src/server.js";

const pattern = "^(a+)+$";
const poison = "a".repeat(30) + "!";
const attack = { name: { $regex: pattern } };
const isTimeout = error => error.code === "E_REGEX_TIMEOUT" && error.status === 422;
const sum = { fields: { total: { $sum: "score" }, count: { $count: true } } };

test("regex detection follows operators rather than interpreting literal JSON as code", () => {
  for (const query of [
    { $regex: "literal field" }, { payload: { nested: { $regex: "literal" } } },
    { payload: { $eq: { $regex: "literal" } } }, { payload: { $deepEquals: { $regex: "literal" } } },
    { $where: "while (true) {}" }, { $count: { $constraints: {} } },
  ]) {
    assert.equal(queryUsesRegex(query), false);
    assert.equal(guardRegexQuery(query, () => regexBudgetActive()), false);
  }
  for (const query of [
    attack, { name: [/a/] }, { name: { $in: [/a/] } }, { name: { $nin: [/a/] } },
    { $or: { name: { $regex: "a" }, other: 1 } }, { name: { $all: [{ $regex: "a" }] } },
    { children: { $elemMatch: attack } },
    { $count: { $constraints: [attack], $constraint: { $gt: 0 } } },
  ]) assert.equal(queryUsesRegex(query), true);
});

test("regex budgets preserve flags, arrays, nested operators and existing errors", () => {
  const object = { name: "Ada", tags: ["math", "ADMIN"], children: [{ name: "Grace" }] };
  for (const query of [
    { name: /^ada$/i },
    { name: { $regex: "^ada$", $options: "i" } },
    { tags: { $regex: { pattern: "^admin$", flags: "i" } } },
    { $and: [{ name: { $regex: { pattern: "a", flags: "g" } } }, { name: { $regex: "Ada" } }] },
    { children: { $elemMatch: { name: { $regex: "^Grace$" } } } },
    { name: { $not: { $regex: "^Linus$" } } },
  ]) {
    for (let index = 0; index < 3; index++) {
      assert.equal(guardRegexQuery(query, () => matchesQuery(object, query)), true);
    }
  }
  assert.throws(() => matchesQuery(object, { name: { $regex: "[" } }), SyntaxError);
  assert.throws(() => guardRegexQuery(attack, () => { throw new Error("ordinary error"); }), /ordinary error/);
  assert.throws(() => guardRegexQuery(attack, () => { throw null; }), error => error === null);
  assert.equal(guardRegexQuery(attack, () => 42), 42);
});

test("one budget covers a whole synchronous query and does not copy its result", () => {
  const result = [];
  assert.equal(guardRegexQuery(attack, () => result), result);
  assert.throws(() => withRegexBudget(20, () => guardRegexQuery(attack, () => {
    while (true) matchesQuery({ name: "aaaa" }, attack);
  })), isTimeout);
  // The host-side finally must release the callback and reset the active guard.
  for (let index = 0; index < 3; index++) {
    assert.throws(() => withRegexBudget(20, () => matchesQuery({ name: poison }, attack)), isTimeout);
    assert.equal(matchesQuery({ name: "aaaa" }, attack), true);
  }
  assert.equal(withRegexBudget(1, () => guardRegexQuery({ name: "Ada" }, () => "plain")), "plain");
  assert.throws(() => withRegexBudget(20, () => matchesQuery({ name: "a".repeat(40) + "!" },
    { name: { $regex: "^(a|aa)+$" } })), isTimeout);
});

test("scans, field indexes, columns, references and planner inspection recover after cancellation", async () => {
  const node = new CRDTNode({ id: "regex-test" });
  try {
    node.insertMany("db", "items", [{ _id: "good", name: "aaaa", score: 10 }, { _id: "bad", name: poison, score: 20 }]);
    node.insertMany("db", "links", [{ _id: "link", owner: { type: "reference", collection: "items", value: "bad" } }]);
    for (const indexed of [false, true]) {
      if (indexed) {
        node.setCollectionMeta("db", "items", { indexes: ["name"], columns: ["score"] });
        await node.db.awaitIndexes("db", "items");
      }
      const seq = node.seq;
      for (const run of [
        () => node.find("db", "items", attack),
        () => node.findIds("db", "items", attack),
        () => node.count("db", "items", attack),
        () => node.aggregate("db", "items", attack, sum),
        () => node.find("db", "links", { "owner.object.name": { $regex: pattern } }),
        () => node.count("db", "links", { "owner.object.name": { $regex: pattern } }),
      ]) {
        assert.throws(() => withRegexBudget(20, run), isTimeout);
        assert.equal(node.seq, seq);
        assert.equal(node.count("db", "items"), 2);
        assert.deepEqual(node.findIds("db", "items", { name: { $regex: "^a+$" } }), ["good"]);
        assert.deepEqual(node.aggregate("db", "items", {}, sum), [{ total: 30, count: 2 }]);
        assert.equal(typeof node.queryPath("db", "items", { name: { $regex: "^a+$" } }), "string");
        assert.equal(typeof node.aggregatePath("db", "items", { name: { $regex: "^a+$" } }, sum), "string");
      }
    }
  } finally { node.db.dispose(); }
});

test("the shared matcher also bounds regex in permissions and virtual structure predicates", () => {
  const user = { permissions: [{ query: attack, perm: "r" }] };
  assert.throws(() => withRegexBudget(20, () => canRead(user, { name: poison }, "items")), isTimeout);
  const plan = compileStructure([{ condition: attack, apply: { status: "default" } }]);
  const object = { name: poison };
  assert.throws(() => withRegexBudget(20, () => materializeStructure(object, plan)), isTimeout);
  assert.deepEqual(object, { name: poison });
});

test("regex timeout configuration is bounded, explicit and independent of forwarding timeouts", () => {
  assert.equal(normalizeConfig({}, null, {}, { requireNode: false }).server.regexTimeoutMs, 15000);
  assert.equal(normalizeConfig({ server: { regexTimeoutMs: 40 } }, null, {}, { requireNode: false }).server.regexTimeoutMs, 40);
  for (const value of [0, -1, 1.5, "30", null, Infinity, 0x1_0000_0000]) {
    assert.throws(() => normalizeConfig({ server: { regexTimeoutMs: value } }, null, {}, { requireNode: false }), /regexTimeoutMs/);
  }
});

test("GET, POST search, aggregates and reference predicates return 422 and leave HTTP usable", async () => {
  const backend = await testServer({ regexTimeoutMs: 25 });
  try {
    backend.runtime.node.insertMany("db", "items", [{ _id: "bad", name: poison, score: 20, _vec: [1, 0] }]);
    backend.runtime.node.insertMany("db", "links", [{ _id: "link", owner: { type: "reference", collection: "items", value: "bad" } }]);
    await backend.runtime.node.startVectorIndexWarmup();
    for (const [collection, query, method] of [
      ["items", attack, "GET"], ["items", attack, "POST"],
      ["items", { ...attack, $aggregate: sum }, "POST"],
      ["items", { ...attack, $vector: { vector: [1, 0], limit: 1 } }, "POST"],
      ["links", { "owner.object.name": { $regex: pattern } }, "POST"],
      ["links", { "owner.object.name": { $regex: pattern }, $aggregate: sum }, "POST"],
    ]) {
      const path = `/api/db/${collection}/${method === "GET" ? "object?q=" + encodeURIComponent(JSON.stringify(query)) : "search"}`;
      const response = await fetch(backend.url + path, method === "POST"
        ? { method, headers: { "content-type": "application/json" }, body: JSON.stringify(query) } : {});
      assert.equal(response.status, 422, await response.clone().text());
      assert.equal((await response.json()).code, "E_REGEX_TIMEOUT");
      assert.equal((await fetch(backend.url + "/health")).status, 200);
    }
    const invalid = await fetch(backend.url + "/api/db/items/search", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: { $regex: "[" } }),
    });
    assert.equal(invalid.status, 400);
  } finally { await backend.close(); }
});

test("simultaneous servers keep independent budgets and continue serving after repeated attacks", async () => {
  const servers = await Promise.all([20, 60].map(regexTimeoutMs => testServer({ regexTimeoutMs })));
  try {
    for (const backend of servers) backend.runtime.node.insert("db", "items", { _id: "bad", name: poison });
    const responses = await Promise.all(servers.map(async (backend, index) => {
      const response = await fetch(backend.url + "/api/db/items/search", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(attack),
      });
      assert.equal(response.status, 422);
      assert.match((await response.json()).error, new RegExp(`${[20, 60][index]}ms`));
      return fetch(backend.url + "/health");
    }));
    assert.ok(responses.every(response => response.status === 200));
  } finally { for (const backend of servers) await backend.close(); }
});

test("bulk permission timeouts precede mutations; NDJSON retains existing committed-chunk semantics", async () => {
  let flushed = 0, inCapacity = false;
  const backend = await testServer({
    regexTimeoutMs: 25, imports: { maxBulkObjects: 2 },
    auth: { enabled: true, users: [{ _id: "editor", username: "editor", password: "regex-editor-test",
      permissions: [{ query: attack, perm: "crud" }] }] },
    environment: { OBJYDB_ADMIN_PASSWORD: "regex-admin-test" },
    durability: {
      withCapacity(apply) { inCapacity = true; try { return apply(); } finally { inCapacity = false; } },
      async afterWrite() { flushed++; },
    },
  });
  const node = backend.runtime.node;
  try {
    node.insertMany("db", "items", [{ _id: "good", name: "aaaa", score: 1 }, { _id: "bad", name: poison, score: 2 }]);
    const login = await fetch(backend.url + "/api/_global/users/auth", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "editor", password: "regex-editor-test" }),
    });
    assert.equal(login.status, 200);
    const token = (await login.json()).accessToken;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const flushedBefore = flushed;
    for (const [method, body] of [
      ["POST", [{ _id: "new-good", name: "aaaa" }, { _id: "new-bad", name: poison }]],
      ["PUT", [{ _id: "good", name: "aaaa", score: 9 }, { _id: "bad", name: poison, score: 9 }]],
      ["PATCH", [{ _id: "good", $set: { score: 9 } }, { _id: "bad", $set: { score: 9 } }]],
      ["DELETE", ["good", "bad"]],
    ]) {
      const seq = node.seq;
      const response = await fetch(backend.url + "/api/db/items/object", { method, headers, body: JSON.stringify(body) });
      assert.equal(response.status, 422, await response.clone().text());
      assert.equal(node.seq, seq);
      assert.equal(node.count("db", "items"), 2);
      assert.equal(node.get("db", "items", "good").score, 1);
      assert.equal(flushed, flushedBefore);
      assert.equal(inCapacity, false);
    }
    const stream = await fetch(backend.url + "/api/db/items/object", {
      method: "POST", headers: { ...headers, "content-type": "application/x-ndjson", prefer: "return=minimal" },
      body: [{ _id: "stream-good", name: "aaaa" }, { _id: "stream-good-2", name: "aaaa" },
        { _id: "stream-bad", name: poison }].map(value => JSON.stringify(value)).join("\n") + "\n",
    });
    assert.equal(stream.status, 422);
    assert.equal((await stream.json()).inserted, 2);
    assert.equal(node.has("db", "items", "stream-good"), true);
    assert.equal(node.has("db", "items", "stream-bad"), false);
  } finally { await backend.close(); }
});

test("sharded fan-out propagates timeout errors without partial results or changing data", async () => {
  const secret = "regex-cluster-test";
  const servers = [];
  try {
    for (const id of ["regex-a", "regex-b"]) servers.push(await testServer({
      node: new CRDTNode({ id }), clusterSecret: secret, regexTimeoutMs: 25,
    }));
    const map = { shards: Object.fromEntries(servers.map((server, index) => [`shard-${index}`, {
      peers: [{ id: server.runtime.node.id, url: server.url }],
    }])) };
    for (const server of servers) {
      server.runtime.node.url = server.url;
      server.runtime.node.replaceShardMap(shardMapFromHttp(map, server.runtime.node.id, { secret }));
      server.runtime.node.createCollection("db", "items");
    }
    let rows = 0;
    for (let i = 0; i < 10; i++) {
      const object = { _id: `item-${i}`, name: i % 2 ? "aaaa" : poison, score: 1 };
      const shard = servers[0].runtime.node.shardForObject("db", "items", object._id);
      const owner = servers.find(server => server.runtime.node.ownsShard(shard));
      owner.runtime.node.insert("db", "items", object); rows++;
    }
    const seqs = servers.map(server => server.runtime.node.seq);
    assert.ok(servers.every(server => server.runtime.node.count("db", "items") > 0));
    for (const query of [attack, { ...attack, $aggregate: sum }]) {
      const response = await fetch(servers[0].url + "/api/db/items/search", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(query),
      });
      assert.equal(response.status, 422, await response.clone().text());
      assert.equal((await response.json()).code, "E_REGEX_TIMEOUT");
    }
    const response = await fetch(servers[1].url + "/api/db/items/search", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ $aggregate: sum }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [{ total: rows, count: rows }]);
    assert.deepEqual(servers.map(server => server.runtime.node.seq), seqs);
  } finally { for (const server of servers) await server.close(); }
});
