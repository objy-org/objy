import { createServer } from "node:http";
import { createAuthService } from "./auth.js";
import { localClusterStatus } from "./cluster-status.js";
import { CRDTNode } from "./crdt.js";
import { ContextLifecycle } from "./context-lifecycle.js";
import { HttpRouter, guardRequest, json, requestUrl } from "./http-router.js";
import { createAuthInterface } from "./interfaces/auth.js";
import { createClusterInterface, httpPeer, shardMapFromHttp } from "./interfaces/cluster.js";
import { createPublicObjectInterface } from "./interfaces/public-object.js";
import { createUiInterface } from "./interfaces/ui.js";
import { createCorsHandler } from "./http-cors.js";
import { normalizeClusterSecret } from "./cluster-secret.js";
import { createMemoryGuard } from "./memory-guard.js";
import { normalizeImportConfig } from "./config.js";
import { createObjectHookRegistry, createObjectHookRunner } from "./object-hooks.js";
import { createReplicationScheduler } from "./replication-scheduler.js";
import { ShardRequestRouter } from "./shard-router.js";
import { randomSecret } from "./system-secrets.js";
import { nodeCompression, readHeapUsageRatio } from "./node-runtime.js";
import { LiveResharding } from "./live-resharding.js";
import { normalizeWriteMode } from "./primary-state.js";
import { normalizeRegexTimeoutMs, withRegexBudget } from "./regex-budget.js";

export { createObjectHookRegistry, httpPeer, shardMapFromHttp };

export async function startRestoreStatusServer({
  port = 0,
  node,
  memoryGuard,
  replication,
  restoreStatus,
} = {}) {
  const n = node || new CRDTNode({ storage: { compression: nodeCompression, readHeapUsageRatio } });
  const server = createServer(guardRequest((req, res) => {
    const url = requestUrl(req);
    if (url.pathname === "/health") {
      return json(res, 200, {
        ok: true,
        node: n.id,
        restoring: restoreStatus?.restoring === true,
        restore: restoreStatus?.snapshot?.() || null,
      });
    }
    if (url.pathname === "/api/config" || url.pathname === "/cluster/status") {
      return json(res, 200, {
        ...localClusterStatus(n, memoryGuard, replication, restoreStatus, {
          details: url.searchParams.get("details") === "1",
        }),
        local: true,
        reachable: true,
      });
    }
    return json(res, 503, {
      error: "database is restoring",
      restore: restoreStatus?.snapshot?.() || null,
    }, { "retry-after": "5" });
  }, (err) => {
    if (!err?.status || err.status >= 500) console.error(`startup request failed: ${err?.stack || err?.message || "unknown error"}`);
  }));

  await new Promise((resolve) => server.listen(port, resolve));
  return { server, port: server.address().port, close: () => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }) };
}

export async function startServer({
  port = 0,
  peers = [],
  shardMap,
  node,
  shardMapStore,
  auth,
  persistence,
  durability,
  files,
  memoryGuard,
  clusterSecret,
  forwardTimeoutMs,
  replicationTimeoutMs,
  replication,
  restoreStatus,
  replicationHints,
  writeMode,
  maxJsonBytes,
  regexTimeoutMs,
  imports,
  objectHooks,
  environment = process.env,
  bootstrapLogger = console.log,
  interfaces = [],
  useDefaultInterfaces = true,
  cors = false,
  trustedProxies = [],
} = {}) {
  const handleCors = createCorsHandler(cors);
  const regexBudget = normalizeRegexTimeoutMs(regexTimeoutMs);
  const n = node || new CRDTNode({ storage: { compression: nodeCompression, readHeapUsageRatio } });
  if (writeMode !== undefined) n.writeMode = normalizeWriteMode(writeMode);
  if (persistence && imports) persistence.imports = normalizeImportConfig(imports);
  const secret = normalizeClusterSecret(clusterSecret ?? auth?.clusterSecret ?? auth?.jwtSecret) || randomSecret();
  const guard = createMemoryGuard(memoryGuard);
  const hookRunner = createObjectHookRunner(n, objectHooks || createObjectHookRegistry());
  const scheduler = replication || createReplicationScheduler({ node: n, ...normalizeReplicationHintOptions(replicationHints) });
  if (persistence?.restoreScope) {
    n.setLogTruncatedHandler?.(({ scope }) => persistence.restoreScope(scope));
  }

  if (shardMap) n.replaceShardMap(shardMapFromHttp(shardMap, n.id, { secret, timeoutMs: replicationTimeoutMs }));
  for (const peer of peers) n.addPeer(httpPeer(peer, n.id, { secret, timeoutMs: replicationTimeoutMs }));
  const authService = await createAuthService(n, auth, { environment });
  const lifecycle = n.lifecycle || new ContextLifecycle({ node: n, persistence });
  if (shardMapStore) shardMapStore.node = n;
  lifecycle.files = files;
  if (files) files.lifecycle = lifecycle;
  const state = { node: n, auth: authService, server: null, port, router: null, memoryGuard: guard, replication: scheduler, restoreStatus, objectHooks: hookRunner };

  const router = new HttpRouter({ maxBodyBytes: maxJsonBytes });
  const context = createInterfaceContext({
    node: n,
    shardMapStore,
    auth: authService,
    persistence,
    durability,
    files,
    memoryGuard: guard,
    restoreStatus,
    clusterSecret: secret,
    forwardTimeoutMs,
    replicationScheduler: scheduler,
    imports,
    objectHooks: hookRunner,
    trustedProxies,
  });
  const migration = new LiveResharding({ node: n, shardMapStore, persistence, replication: scheduler,
    secret, memoryGuard: guard, timeoutMs: forwardTimeoutMs || 60_000 });
  context.migration = state.migration = migration;
  authService.durability = context.durability;
  lifecycle.send = async (url, body) => {
    const result = await context.routing.forwardJson({ headers: {} }, { url }, null, "/cluster/context", { method: "POST", body, forwardedOnly: true });
    if (result.status !== 200) throw Object.assign(new Error(result.body?.error || `peer returned ${result.status}`), { status: result.status });
    return result.body;
  };
  const activeInterfaces = [
    ...(useDefaultInterfaces ? defaultInterfaces() : []),
    ...interfaces,
  ];
  for (const iface of activeInterfaces) await registerInterface(iface, router, context);

  const server = createServer(guardRequest((req, res) => withRegexBudget(regexBudget, async () => {
    if (handleCors(req, res)) return;
    if (await migration.request(req, () => router.handle(req, res))) return;
    json(res, 404, { error: "not found" });
  })));
  server.once("close", () => hookRunner.dispose());

  await new Promise((resolve) => server.listen(port, resolve));
  state.server = server;
  state.port = server.address().port;
  state.router = router;
  const bootstrap = authService.consumeBootstrapNotice?.();
  if (bootstrap) {
    await persistence?.afterWrite?.();
    await persistence?.flush?.();
    scheduler.afterLocalWrite?.();
    bootstrapLogger?.(bootstrapMessage(bootstrap));
  }
  n.startIndexWarmup?.();
  n.startVectorIndexWarmup().catch((err) => {
    console.error(`vector index warmup failed: ${err.message}`);
  });
  migration.resume();
  return state;
}

function bootstrapMessage({ username, password, supplied }) {
  if (supplied) return `OBJY DB initialized global administrator ${username} from OBJYDB_ADMIN_PASSWORD`;
  return [
    "OBJY DB initialized global administrator",
    `username: ${username}`,
    `password: ${password}`,
    "This password will not be displayed again.",
  ].join("\n");
}

export function defaultInterfaces() {
  return [
    createClusterInterface(),
    createAuthInterface(),
    createPublicObjectInterface(),
    createUiInterface(),
  ];
}

export function createInterfaceContext({
  node,
  shardMapStore,
  auth,
  persistence,
  files,
  durability,
  memoryGuard,
  restoreStatus,
  clusterSecret,
  forwardTimeoutMs,
  replicationScheduler,
  imports,
  objectHooks,
  trustedProxies = [],
}) {
  const durableWrite = durability || {
    afterWrite: () => persistence?.afterWrite?.() || Promise.resolve({ records: 0, ops: 0 }),
    getStats: () => persistence?.getStats?.() || null,
    withCapacity: (apply, options) => persistence ? persistence.withCapacity(apply, options) : apply(),
  };
  return {
    node,
    lifecycle: node.lifecycle,
    shardMapStore,
    persistence,
    auth,
    files,
    imports,
    clusterSecret,
    memoryGuard,
    restoreStatus,
    routing: new ShardRequestRouter({ node, forwardTimeoutMs, clusterSecret }),
    objectHooks,
    trustedProxies,
    replicationScheduler,
    durability: {
      ...durableWrite,
      afterWrite: async () => {
        const result = await durableWrite.afterWrite();
        replicationScheduler?.afterLocalWrite?.();
        return result;
      },
    },
    data: {
      node,
      store: node.db,
    },
    replication: {
      syncAll: () => node.syncAll(),
      httpPeer,
    },
    cluster: {
      shardMapStore,
      shardMapFromHttp,
    },
  };
}

function normalizeReplicationHintOptions(options = {}) {
  const { enabled, ...rest } = options || {};
  return {
    ...rest,
    ...(enabled !== undefined ? { hintsEnabled: enabled } : {}),
  };
}

async function registerInterface(iface, router, context) {
  if (typeof iface === "function") {
    await iface(router, context);
    return;
  }
  if (iface && typeof iface.register === "function") {
    await iface.register(router, context);
    return;
  }
  throw new TypeError("interface must be a function or an object with register(router, context)");
}
