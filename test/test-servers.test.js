import { test } from "node:test";
import assert from "node:assert/strict";
import { CRDTNode } from "../src/crdt.js";
import { createReplicationScheduler } from "../src/replication-scheduler.js";
import { startTestServers, closeTestServers, waitForTestServer } from "./helpers/servers.js";

function configs(count) {
  return Array.from({ length: count }, (_, index) => ({
    node: new CRDTNode({ id: `fixture-${index}` }), auth: false, clusterSecret: "fixture-test",
  }));
}

test("parallel test clusters advertise distinct ports held by their real listeners", async (t) => {
  const states = [];
  t.after(() => closeTestServers(states));
  const results = await Promise.allSettled(Array.from({ length: 8 }, async () => {
    const cluster = await startTestServers(configs(3), (urls) => ({
      shards: { one: { peers: urls.map((url) => ({ url })) } },
    }));
    states.push(...cluster);
    return cluster;
  }));
  for (const result of results) assert.equal(result.status, "fulfilled", result.reason?.stack);
  assert.equal(new Set(states.map((state) => state.port)).size, 24);
  for (const state of states) {
    assert.ok(state.server.listening);
    assert.equal(state.server.address().port, state.port);
    assert.equal(state.node.url, state.url);
    const response = await fetch(`${state.url}/health`);
    assert.equal((await response.json()).node, state.node.id);
    assert.ok(state.node.shardMap.allPeers().some((peer) => peer.url === state.url));
  }
});

test("partial test cluster startup failure closes listeners, subscriptions and databases", async () => {
  const options = configs(2);
  const disposed = [];
  for (const config of options) {
    config.replication = createReplicationScheduler({ node: config.node });
    const dispose = config.node.db.dispose.bind(config.node.db);
    config.node.db.dispose = () => { disposed.push(config.node.id); dispose(); };
  }
  const failure = new Error("injected second node startup failure");
  options[1].interfaces = [() => { throw failure; }];
  await assert.rejects(startTestServers(options), (error) => error === failure);
  assert.deepEqual(disposed.sort(), ["fixture-0", "fixture-1"]);
  for (const config of options) assert.ok(config.replication.abort.signal.aborted);
  await assert.rejects(fetch(`${options[0].node.url}/health`, { signal: AbortSignal.timeout(1000) }));
});

test("invalid test topology closes every listener already started", async () => {
  const options = configs(3);
  const failure = new Error("injected topology setup failure");
  await assert.rejects(startTestServers(options, () => { throw failure; }), (error) => error === failure);
  for (const config of options) {
    await assert.rejects(fetch(`${config.node.url}/health`, { signal: AbortSignal.timeout(1000) }));
  }
});

test("test cleanup still closes every listener and database when persistence stop fails", async () => {
  const states = await startTestServers(configs(2));
  let disposed = 0;
  for (const state of states) {
    const dispose = state.node.db.dispose.bind(state.node.db);
    state.node.db.dispose = () => { disposed++; dispose(); };
  }
  states[0].persistence = { stop: async () => { throw new Error("injected flush failure"); } };
  await assert.rejects(closeTestServers(states), /test server cleanup failed/);
  assert.equal(disposed, 2);
  for (const state of states) assert.equal(state.server.listening, false);
});

test("test readiness tolerates a stale HTTP connection without retrying data operations", async (t) => {
  const states = await startTestServers(configs(1));
  t.after(() => closeTestServers(states));
  const originalFetch = globalThis.fetch;
  let probes = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(new URL(url).pathname, "/health");
    if (++probes === 1) throw new TypeError("fetch failed");
    return originalFetch(url, options);
  });
  await waitForTestServer(states[0]);
  assert.equal(probes, 2);
});
