import { DEFAULT_MAX_BODY_BYTES, json, readJson, remoteHttpError } from "../http-router.js";
import { LoginLimiter, MAX_LOGIN_BODY_BYTES } from "../login-limit.js";

export function createAuthInterface() {
  return {
    name: "auth",
    register(router, { auth, node, routing, trustedProxies }) {
      const limiter = auth.enabled && auth.config?.loginLimit !== false
        ? new LoginLimiter(auth.config?.loginLimit, { trustedProxies }) : null;
      router.post("/api/:database/:collection/auth", async (req, res) => {
        try {
          const external = limiter && !routing.isForwarded(req);
          if (external) limiter.ip(req);
          if (auth.enabled) req.maxBodyBytes = Math.min(req.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES, MAX_LOGIN_BODY_BYTES);
          const body = await readJson(req);
          if (external && typeof body?.username === "string" && body.username.length) {
            limiter.account(req.params.database, req.params.collection, body.username);
          }
          const result = await loginWithRouting(req, {
            auth,
            node,
            routing,
            database: req.params.database,
            collection: req.params.collection,
            username: body?.username,
            password: body?.password,
          });
          if (!result) return json(res, 401, { error: "invalid username or password" });
          json(res, 200, result);
        } catch (err) {
          if (!req.complete) res.shouldKeepAlive = false;
          json(res, err.status || 500, err.body || { error: err.message }, err.headers || {});
        }
      });

      router.post("/api/:database/:collection/renew", async (req, res) => {
        try {
          const body = await readJson(req);
          json(res, 200, await renewWithRouting(req, {
            auth,
            node,
            routing,
            database: req.params.database,
            collection: req.params.collection,
            refreshToken: body?.refreshToken,
          }));
        } catch (err) {
          json(res, err.status || 500, err.body || { error: err.message });
        }
      });
    },
  };
}

async function loginWithRouting(req, { auth, node, routing, database, collection, username, password }) {
  if (!auth.enabled) return auth.login(database, collection, username, password);
  auth.assertLoginInput(database, collection, username, password);

  const targetShard = routing.targetShard(req);
  if (targetShard) {
    routing.assertOwnsTargetShard(targetShard);
    node.assertCanWriteShard(targetShard);
    return auth.loginFromUsers(
      database,
      collection,
      username,
      password,
      localAuthUsers({ node, routing, database, collection, username, shard: targetShard }),
    );
  }

  const targets = routing.queryTargets(database, collection, { write: true });
  for (const target of targets.filter((candidate) => candidate.local)) {
    const result = await auth.loginFromUsers(
      database,
      collection,
      username,
      password,
      localAuthUsers({ node, routing, database, collection, username, shard: target.shard }),
    );
    if (result) return result;
  }

  for (const target of targets.filter((candidate) => !candidate.local)) {
    const remote = await routing.forwardToShard(req, target.shard, authPath(database, collection), {
      method: "POST",
      body: { username, password },
      retryStatuses: [409, 503],
    });
    if (remote.status === 200) return remote.body;
    if (remote.status === 401 || remote.status === 404) continue;
    throw remoteHttpError(remote, `auth failed on shard ${target.shard}`);
  }

  return null;
}

async function renewWithRouting(req, { auth, node, routing, database, collection, refreshToken }) {
  if (!auth.enabled) return auth.renew(database, collection, refreshToken);

  const claims = auth.verifyRefreshClaims(database, collection, refreshToken);
  const shard = routing.shardForObject(database, collection, claims.sub);
  routing.assertTargetShardMatches(req, shard);

  if (routing.ownsShard(shard)) {
    const user = node.get(database, collection, claims.sub);
    return auth.renewForUser(database, collection, refreshToken, user, claims);
  }

  if (routing.isForwarded(req)) {
    throw Object.assign(new Error(`forward target does not own shard ${shard}`), { status: 409 });
  }

  const remote = await routing.forwardToShard(req, shard, renewPath(database, collection), {
    method: "POST",
    body: { refreshToken },
    readOnly: true,
    retryStatuses: [409, 503],
  });
  if (remote.status === 200) return remote.body;
  throw remoteHttpError(remote, `renew failed on shard ${shard}`);
}

function localAuthUsers({ node, routing, database, collection, username, shard }) {
  if (node.getCollectionMeta(database, collection) === null) return [];
  if (!shard) return node.find(database, collection, { username });
  return node.findShards(database, collection, { username }, {}, [shard]);
}

function authPath(database, collection) {
  return `/api/${encodeURIComponent(database)}/${encodeURIComponent(collection)}/auth`;
}

function renewPath(database, collection) {
  return `/api/${encodeURIComponent(database)}/${encodeURIComponent(collection)}/renew`;
}
