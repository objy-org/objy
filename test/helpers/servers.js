import { startServer, shardMapFromHttp } from "../../src/server.js";
import { createReplicationScheduler } from "../../src/replication-scheduler.js";
import { setTimeout as sleep } from "node:timers/promises";

export async function startTestServers(options, createMap) {
  const states = [];
  try {
    for (const config of options) {
      const { enabled: hintsEnabled, ...hints } = config.replicationHints || {};
      const state = { node: config.node, persistence: config.persistence,
        replication: config.replication || createReplicationScheduler({ node: config.node, ...hints, hintsEnabled }) };
      states.push(state);
      // Bind the actual listener before advertising its address; never probe and release a port.
      Object.assign(state, await startServer({ ...config, port: 0, replication: state.replication }));
      state.url = state.node.url = `http://127.0.0.1:${state.port}`;
    }
    if (createMap) {
      const map = createMap(states.map((state) => state.url));
      for (const [index, state] of states.entries()) state.node.replaceShardMap(shardMapFromHttp(map, state.node.id, {
        secret: options[index].clusterSecret ?? options[index].auth?.clusterSecret ?? options[index].auth?.jwtSecret,
        timeoutMs: options[index].replicationTimeoutMs,
      }));
    }
    return states;
  } catch (error) {
    await closeTestServers(states).catch(() => {});
    throw error;
  }
}

export async function closeTestServers(states) {
  const results = await Promise.allSettled(states.map(async (state) => {
    const stopped = await Promise.allSettled([state.migration?.stop(), state.replication?.stop()]);
    try {
      if (state.server) {
        state.server.closeAllConnections();
        await new Promise((resolve) => state.server.close(resolve));
      }
      await state.persistence?.stop();
    } finally {
      state.node.db.dispose();
    }
    for (const result of stopped) if (result.status === "rejected") throw result.reason;
  }));
  const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason);
  if (errors.length) throw new AggregateError(errors, "test server cleanup failed");
}

export async function waitForTestServer(state, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(`${state.url}/health`, { headers: { connection: "close" },
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
      if (!response.ok || (await response.json()).node !== state.node.id) throw new Error("test server is not ready");
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await sleep(5);
    }
  }
}
