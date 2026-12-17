import { DEFAULT_SHARD } from "./shard-map.js";
import { aggregateObjects, aggregatePartialObjects, isObjectDbAggregateSpec, mergeAggregatePartials } from "./aggregate.js";
import { accessTokenFromRequest } from "./auth.js";
import { CLUSTER_SECRET_HEADER, clusterSecretFromRequest, clusterSecretMatches, normalizeClusterSecret } from "./cluster-secret.js";
import { NDJSON_CONTENT_TYPE, ndjsonReadable } from "./ndjson.js";
import { MAX_QUERY_PAGE_SIZE } from "./query.js";
import { CAS_READ_HEADER, CAS_CONDITION_HEADER } from "./object-cas.js";
import { mergeOrdered, objectOrder } from "./order.js";
import { combineQueryPaths, publicAggregatePath, publicReadPath, QUERY_PATH_HEADER } from "./query-planner.js";

export const FORWARDED_HEADER = "x-objydb-forwarded";
export const TARGET_SHARD_HEADER = "x-objydb-target-shard";
export const ADMIN_APPLY_HEADER = "x-objydb-admin-apply";
export const DEFAULT_FORWARD_TIMEOUT_MS = 60_000;

export class ShardRequestRouter {
  constructor({ node, forwardTimeoutMs = DEFAULT_FORWARD_TIMEOUT_MS, clusterSecret = null }) {
    if (!node) throw new Error("node is required");
    this.node = node;
    this.forwardTimeoutMs = positiveInt(forwardTimeoutMs, DEFAULT_FORWARD_TIMEOUT_MS);
    this.clusterSecret = normalizeClusterSecret(clusterSecret);
  }

  targetShard(req) {
    const value = req.headers[TARGET_SHARD_HEADER];
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  isForwarded(req) {
    if (req.headers[FORWARDED_HEADER] !== "1") return false;
    if (!this.clusterSecret) return true;
    return clusterSecretMatches(clusterSecretFromRequest(req), this.clusterSecret);
  }

  subrequest(req) {
    const headers = { ...req.headers };
    for (const name of [FORWARDED_HEADER, TARGET_SHARD_HEADER, ADMIN_APPLY_HEADER, CAS_READ_HEADER, CAS_CONDITION_HEADER]) delete headers[name];
    return Object.assign(Object.create(req), { headers, cas: null });
  }

  shardForObject(database, collection, id) {
    return this.node.shardForObject(database, collection, id);
  }

  ownsShard(shard = DEFAULT_SHARD) {
    return this.node.ownsShard(shard);
  }

  shouldHandleObjectLocally(req, database, collection, id) {
    const shard = this.shardForObject(database, collection, id);
    this.assertTargetShardMatches(req, shard);
    const readOnly = (req.method === "GET" || req.method === "HEAD") && !req.cas;
    if (readOnly ? this.ownsShard(shard) : this.node.canWriteShard(shard)) return true;
    if (this.isForwarded(req)) {
      throw httpError(409, `forward target cannot handle shard ${shard}`);
    }
    return false;
  }

  groupByShard(req, database, collection, items, idOf) {
    const groups = new Map();
    const seen = new Set();
    for (const item of items || []) {
      const id = String(idOf(item));
      if (seen.has(id)) throw httpError(400, `duplicate _id in bulk request: ${id}`);
      seen.add(id);
      const shard = this.shardForObject(database, collection, id);
      this.assertTargetShardMatches(req, shard);
      let group = groups.get(shard);
      if (!group) {
        group = {
          shard,
          local: this.node.canWriteShard(shard),
          items: [],
        };
        if (!group.local && this.isForwarded(req)) {
          throw httpError(409, `forward target cannot write shard ${shard}`);
        }
        groups.set(shard, group);
      }
      group.items.push(item);
    }
    return [...groups.values()];
  }

  async find(req, database, collection, criteria = {}, options = {}) {
    const targetShard = this.targetShard(req);
    if (targetShard) {
      this.assertOwnsTargetShard(targetShard);
      return this.findLocalShard(database, collection, criteria, options, targetShard);
    }

    let targets = this.queryTargets(database, collection, { write: options.writerRead });
    if (options.shards) targets = targets.filter((target) => options.shards.has(target.shard));
    if (!targets.length) return { objects: [], count: countIfNeeded(options, () => 0), path: "scan" };
    if (targets.length === 1 && targets[0].local && targets[0].shard === null) {
      return this.findLocalShard(database, collection, criteria, options, null);
    }
    if (targets.every((target) => target.local)) {
      return this.findLocalShards(database, collection, criteria, options, targets.map((target) => target.shard).filter(Boolean));
    }

    const streams = [];
    const paths = [];
    let count = options.includeCount ? 0 : undefined;
    const shardOptions = shardFetchOptions(options);
    const localShards = targets.filter((target) => target.local).map((target) => target.shard).filter(Boolean);
    const remoteResults = await remoteAfterLocalWork(this.forwardRemoteTargets(targets, (target) => (
      this._findRemoteShard(req, target.shard, database, collection, criteria, shardOptions)
    ), req.templateSource ? 4 : undefined), () => {
      if (localShards.length) {
        const local = this.findLocalShards(database, collection, criteria, shardOptions, localShards);
        if (options.includeCount) count += local.count;
        streams.push(local.objects);
        if (local.path) paths.push(local.path);
      }
    });
    for (const { remote } of remoteResults) {
      if (!ok(remote.status)) throw httpError(remote.status, remote.body?.error || "remote query failed", remote.body);
      const objects = responseObjects(remote.body);
      if (options.includeCount) count += responseCount(remote.body, objects.length);
      streams.push(objects);
      const remotePath = responseQueryPath(remote);
      if (remotePath) paths.push(remotePath);
    }

    return {
      count,
      objects: paginate(options.sortBy ? mergeOrdered(streams, objectOrder(options)) : streams.flat(), options),
      path: combineQueryPaths(paths),
    };
  }

  async _findRemoteShard(req, shard, database, collection, criteria, options) {
    const limit = options.limit ?? Infinity;
    const objects = [];
    const paths = [];
    let remote;
    do {
      const batchLimit = Math.min(MAX_QUERY_PAGE_SIZE, limit - objects.length);
      remote = await this.forwardToShard(req, shard, objectPath(database, collection), {
        method: "GET",
        query: queryForFind(criteria, { ...options, refDepth: 0, limit: batchLimit, offset: (options.offset || 0) + objects.length }),
        retryStatuses: [409, 503, 504],
        writerRead: options.writerRead,
      });
      if (!ok(remote.status)) return remote;
      const rows = responseObjects(remote.body);
      for (const row of rows) objects.push(row);
      paths.push(responseQueryPath(remote));
      if (rows.length < batchLimit) break;
    } while (objects.length < limit);
    if (options.sortBy && objects.length > MAX_QUERY_PAGE_SIZE) objects.sort(objectOrder(options));
    return {
      ...remote,
      body: Array.isArray(remote.body) ? objects : { ...remote.body, objects },
      headers: { ...remote.headers, [QUERY_PATH_HEADER]: combineQueryPaths(paths) },
    };
  }

  async aggregate(req, database, collection, criteria = {}, spec = {}) {
    const targetShard = this.targetShard(req);
    if (targetShard) {
      this.assertOwnsTargetShard(targetShard);
      if (isObjectDbAggregateSpec(spec)) {
        return {
          rows: this.node.aggregateShards(database, collection, criteria, spec, [targetShard]),
          path: publicAggregatePath(this.node.aggregatePathShards(database, collection, criteria, spec, [targetShard])),
        };
      }
      const rows = this.findLocalShard(database, collection, criteria, {}, targetShard).objects;
      return {
        rows: isPartialAggregateSpec(spec) ? aggregatePartialObjects(rows, spec) : aggregateObjects(rows, spec),
        path: "aggregate-scan",
      };
    }

    const targets = this.queryTargets(database, collection);
    if (targets.length === 1 && targets[0].local && targets[0].shard === null) {
      return {
        rows: this.node.aggregate(database, collection, criteria, spec),
        path: publicAggregatePath(this.node.aggregatePath(database, collection, criteria, spec)),
      };
    }
    if (targets.every((target) => target.local)) {
      return {
        rows: this.node.aggregate(database, collection, criteria, spec),
        path: publicAggregatePath(this.node.aggregatePath(database, collection, criteria, spec)),
      };
    }

    if (isObjectDbAggregateSpec(spec)) {
      const partials = [];
      const paths = [];
      const localShards = targets.filter((target) => target.local).map((target) => target.shard).filter(Boolean);
      const partialSpec = partialAggregateSpec(spec);
      const remoteResults = await remoteAfterLocalWork(this.forwardRemoteTargets(targets, (target) => (
        this.forwardToShard(req, target.shard, objectPath(database, collection), {
          method: "GET",
          query: queryForAggregate(criteria, partialSpec),
          retryStatuses: [409, 503, 504],
        })
      )), () => {
        if (localShards.length) {
          partials.push(...this.node.aggregateShards(database, collection, criteria, partialSpec, localShards));
          paths.push(publicAggregatePath(this.node.aggregatePathShards(database, collection, criteria, partialSpec, localShards)));
        }
      });
      for (const { remote } of remoteResults) {
        if (!ok(remote.status)) throw httpError(remote.status, remote.body?.error || "remote aggregate failed", remote.body);
        partials.push(...responseObjects(remote.body));
        const remotePath = responseQueryPath(remote);
        if (remotePath) paths.push(remotePath);
      }
      return {
        rows: mergeAggregatePartials(partials, spec),
        path: combineQueryPaths(paths),
      };
    }

    const rows = [];
    const paths = [];
    const localShards = targets.filter((target) => target.local).map((target) => target.shard).filter(Boolean);
    const remoteResults = await remoteAfterLocalWork(this.forwardRemoteTargets(targets, (target) => (
      this.forwardToShard(req, target.shard, objectPath(database, collection), {
        method: "GET",
        query: queryForCriteria(criteria),
        retryStatuses: [409, 503, 504],
      })
    )), () => {
      if (localShards.length) {
        const local = this.findLocalShards(database, collection, criteria, {}, localShards);
        rows.push(...local.objects);
        if (local.path) paths.push(`aggregate-${local.path}`);
      }
    });
    for (const { remote } of remoteResults) {
      if (!ok(remote.status)) throw httpError(remote.status, remote.body?.error || "remote aggregate scan failed", remote.body);
      rows.push(...responseObjects(remote.body));
      const remotePath = responseQueryPath(remote);
      if (remotePath) paths.push(`aggregate-${remotePath}`);
    }
    return {
      rows: aggregateObjects(rows, spec),
      path: combineQueryPaths(paths) || "aggregate-scan",
    };
  }

  async vectorSearch(req, database, collection, criteria = {}, vector = {}, options = {}) {
    const targetShard = this.targetShard(req);
    if (targetShard) {
      this.assertOwnsTargetShard(targetShard);
      return finalizeVectorRows(
        this.vectorSearchLocalShard(database, collection, criteria, vector, targetShard, options),
        vector,
        options,
      );
    }

    const targets = this.queryTargets(database, collection, { write: options.writerRead });
    if (targets.length === 1 && targets[0].local && targets[0].shard === null) {
      return finalizeVectorRows(
        this.vectorSearchLocalShard(database, collection, criteria, vector, null, options),
        vector,
        options,
      );
    }
    if (targets.every((target) => target.local)) {
      const shards = targets.map((target) => target.shard).filter(Boolean);
      return finalizeVectorRows(
        this.vectorSearchLocalShards(database, collection, criteria, vector, shards, options),
        vector,
        options,
      );
    }

    const all = [];
    const localShards = targets.filter((target) => target.local).map((target) => target.shard).filter(Boolean);
    const remoteResults = await remoteAfterLocalWork(this.forwardRemoteTargets(targets, (target) => (
      this.forwardToShard(req, target.shard, searchPath(database, collection), {
        method: "POST",
        body: queryForVectorSearch(criteria, vector, options),
        readOnly: true,
        writerRead: options.writerRead,
        retryStatuses: [409, 503, 504],
      })
    ), req.templateSource ? 4 : undefined), () => {
      if (localShards.length) {
        all.push(...this.vectorSearchLocalShards(database, collection, criteria, vector, localShards, options));
      }
    });
    for (const { remote } of remoteResults) {
      if (!ok(remote.status)) throw httpError(remote.status, remote.body?.error || "remote vector search failed", remote.body);
      all.push(...responseObjects(remote.body));
    }

    return finalizeVectorRows(all, vector, options);
  }

  findLocalShard(database, collection, criteria = {}, options = {}, shard) {
    if (!shard) {
      return {
        count: countIfNeeded(options, () => this.node.count(database, collection, criteria)),
        objects: this.node.find(database, collection, criteria, options),
        path: publicReadPath(this.node.queryPath(database, collection, criteria, options)),
      };
    }
    return this.findLocalShards(database, collection, criteria, options, [shard]);
  }

  findLocalShards(database, collection, criteria = {}, options = {}, shards = []) {
    const shardSet = new Set((shards || []).filter(Boolean));
    if (!shardSet.size) {
      return {
        count: countIfNeeded(options, () => this.node.count(database, collection, criteria)),
        objects: this.node.find(database, collection, criteria, options),
        path: publicReadPath(this.node.queryPath(database, collection, criteria, options)),
      };
    }
    return {
      count: countIfNeeded(options, () => this.node.countShards(database, collection, criteria, [...shardSet])),
      objects: this.node.findShards(database, collection, criteria, options, [...shardSet]),
      path: publicReadPath(this.node.queryPathShards(database, collection, criteria, options, [...shardSet])),
    };
  }

  vectorSearchLocalShard(database, collection, criteria = {}, vector = {}, shard = null, options = {}) {
    if (!shard) return this.vectorSearchLocalShards(database, collection, criteria, vector, [], options);
    return this.vectorSearchLocalShards(database, collection, criteria, vector, [shard], options);
  }

  vectorSearchLocalShards(database, collection, criteria = {}, vector = {}, shards = [], options = {}) {
    const queryVec = vector.queryVec || vector.vector;
    const limit = vector.limit || 20;
    const shardSet = new Set((shards || []).filter(Boolean));
    const includeId = shardSet.size
      ? (id) => shardSet.has(this.shardForObject(database, collection, id))
      : null;
    if (criteria && Object.keys(criteria).length > 0) {
      const ids = this.node.findIds(database, collection, criteria, includeId ? { includeId } : {});
      const hits = this.node.rankVectorIds(database, collection, ids, queryVec, limit);
      return hits.map((hit) => {
        const row = this.node.get(database, collection, hit._id, { refDepth: 0 });
        return row ? { ...row, _score: hit._score } : null;
      }).filter(Boolean);
    }

    const hits = includeId
      ? this.node.vectorSearchShards(database, collection, queryVec, limit, [...shardSet], { ef: vector.ef })
      : this.node.vectorSearch(database, collection, queryVec, limit, { ef: vector.ef });
    return hits
      .map((hit) => {
        const row = this.node.get(database, collection, hit._id, { refDepth: 0 });
        return row ? { ...row, _score: hit._score } : null;
      })
      .filter(Boolean);
  }

  queryTargets(database, collection, { write = false } = {}) {
    const shards = this.node.shardMap.shardsForCollection(database, collection);
    if (!shards.length) return [{ shard: null, local: true }];
    return shards.map((shard) => ({
      shard,
      local: write ? this.node.canWriteShard(shard) : this.ownsShard(shard),
    }));
  }

  async forwardToObject(req, database, collection, id, path, options = {}) {
    const shard = this.shardForObject(database, collection, id);
    return this.forwardToShard(req, shard, path, options);
  }

  async forwardToObjectRaw(req, database, collection, id, path, options = {}) {
    const shard = this.shardForObject(database, collection, id);
    return this.forwardToShardRaw(req, shard, path, options);
  }

  async forwardRemoteTargets(targets, forward, concurrency = Infinity) {
    const remote = targets.filter((target) => !target.local);
    if (remote.length <= concurrency) return Promise.all(remote.map(async (target) => ({ target, remote: await forward(target) })));
    const results = new Array(remote.length);
    let cursor = 0;
    const runners = await Promise.allSettled(Array.from({ length: concurrency }, async () => {
      while (cursor < remote.length) {
        const index = cursor++, target = remote[index];
        results[index] = { target, remote: await forward(target) };
      }
    }));
    const failed = runners.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    return results;
  }

  async forwardToShard(req, shard, path, {
    method = "GET",
    body,
    query,
    retryStatuses = [409, 502, 503, 504],
    readOnly = method === "GET",
    writerRead = Boolean(req.templateSource),
    timeoutMs,
  } = {}) {
    const peers = this.node.routingPeersForShard(shard, { write: writerRead || !readOnly || Boolean(req.cas) });
    if (!peers.length) throw httpError(503, `no remote peer available for shard ${shard}`);

    let last = null;
    for (const peer of peers) {
      try {
        const response = await this.forwardJson(req, peer, shard, path, { method, body, query, timeoutMs });
        last = response;
        if (!retryStatuses.includes(response.status) || !retryableForward(readOnly, response)) return response;
      } catch (err) {
        req.operationSignal?.throwIfAborted();
        last = {
          status: err.status || 503,
          body: { error: err.message },
        };
        if (!retryableForward(readOnly, null, err)) return last;
      }
    }
    return last;
  }

  async forwardToShardNdjson(req, shard, path, {
    method = "POST",
    items = [],
    query,
    retryStatuses = [409, 502, 503, 504],
    readOnly = false,
    timeoutMs,
  } = {}) {
    const peers = this.node.routingPeersForShard(shard, { write: !readOnly });
    if (!peers.length) throw httpError(503, `no remote peer available for shard ${shard}`);

    let last = null;
    for (const peer of peers) {
      try {
        const response = await this.forwardNdjson(req, peer, shard, path, { method, items, query, timeoutMs });
        last = response;
        if (!retryStatuses.includes(response.status) || !retryableForward(readOnly, response)) return response;
      } catch (err) {
        req.operationSignal?.throwIfAborted();
        last = {
          status: err.status || 503,
          body: { error: err.message },
          headers: {},
        };
        if (!retryableForward(readOnly, null, err)) return last;
      }
    }
    return last;
  }

  async forwardToShardRaw(req, shard, path, {
    method = "GET",
    body,
    contentType,
    query,
    retryStatuses = [409, 502, 503, 504],
    readOnly = method === "GET",
    timeoutMs,
  } = {}) {
    const peers = this.node.routingPeersForShard(shard, { write: !readOnly });
    if (!peers.length) throw httpError(503, `no remote peer available for shard ${shard}`);

    let last = null;
    for (const peer of peers) {
      try {
        const response = await this.forwardRaw(req, peer, shard, path, { method, body, contentType, query, timeoutMs });
        last = response;
        if (!retryStatuses.includes(response.status) || !retryableForward(readOnly, response)) return response;
      } catch (err) {
        req.operationSignal?.throwIfAborted();
        last = {
          status: err.status || 503,
          body: { error: err.message },
          headers: {},
        };
        if (!retryableForward(readOnly, null, err)) return last;
      }
    }
    return last;
  }

  async forwardToAllPeers(req, path, {
    method = "GET",
    body,
    retryStatuses = [502, 503, 504],
    allowUnavailable = false,
    timeoutMs,
    adminApply = false,
  } = {}) {
    const peers = this.node.shardMap.allPeers().filter((peer) => peer.url && !this.node._isSelfPeer(peer));
    const unique = new Map(peers.map((peer) => [peer.url, peer]));
    const responses = await Promise.all([...unique.values()].map((peer) => (
      this.forwardJson(req, peer, null, path, {
        method,
        body,
        forwardedOnly: true,
        timeoutMs,
        adminApply,
      }).catch((err) => ({
        status: err.status || 503,
        body: err.body || { error: err.message },
        peer,
        unavailable: true,
      }))
    )));
    const failed = responses.find((response) => (
      (retryStatuses.includes(response.status) || !ok(response.status)) &&
      !(allowUnavailable && response.unavailable)
    ));
    if (failed) return failed;
    const unavailable = responses.filter((response) => response.unavailable).length;
    return {
      status: 200,
      body: {
        ok: true,
        peers: responses.length - unavailable,
        ...(allowUnavailable && unavailable ? { unavailablePeers: unavailable } : {}),
      },
    };
  }

  async forwardJson(req, peer, shard, path, { method = "GET", body, query, forwardedOnly = false, timeoutMs, adminApply = false } = {}) {
    const suffix = query ? `?${query}` : "";
    const headers = forwardedOnly
      ? forwardedControlHeaders(req, body !== undefined, this.clusterSecret)
      : forwardedHeaders(req, shard, body !== undefined, this.clusterSecret);
    Object.assign(headers, this.node.lifecycle?.requestHeader(req));
    Object.assign(headers, this.node.migration?.headers());
    if (adminApply) headers[ADMIN_APPLY_HEADER] = "1";
    return this._withForwardTimeout(req, timeoutMs, async (signal) => {
      if (req.responseBudget?.remaining <= 0) throw httpError(413, "forwarded response exceeds the operation byte budget");
      const response = await fetch(`${peer.url}${path}${suffix}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
      const text = await readForwardedText(response, req.responseBudget);
      return {
        status: response.status,
        body: text ? JSON.parse(text) : null,
        headers: Object.fromEntries(response.headers),
      };
    });
  }

  async forwardNdjson(req, peer, shard, path, { method = "POST", items = [], query, timeoutMs } = {}) {
    const suffix = query ? `?${query}` : "";
    const headers = forwardedHeaders(req, shard, true, this.clusterSecret);
    Object.assign(headers, this.node.migration?.headers());
    Object.assign(headers, this.node.lifecycle?.requestHeader(req));
    headers["content-type"] = NDJSON_CONTENT_TYPE;
    headers.prefer = preferMinimal(headers.prefer);
    return this._withForwardTimeout(req, timeoutMs, async (signal) => {
      const response = await fetch(`${peer.url}${path}${suffix}`, {
        method,
        headers,
        body: ndjsonReadable(items),
        duplex: "half",
        signal,
      });
      const text = await response.text();
      return {
        status: response.status,
        body: text ? JSON.parse(text) : null,
        headers: Object.fromEntries(response.headers),
      };
    });
  }

  async forwardRaw(req, peer, shard, path, { method = "GET", body, contentType, query, timeoutMs } = {}) {
    const suffix = query ? `?${query}` : "";
    const headers = forwardedHeaders(req, shard, body !== undefined, this.clusterSecret);
    Object.assign(headers, this.node.migration?.headers());
    Object.assign(headers, this.node.lifecycle?.requestHeader(req));
    if (contentType) headers["content-type"] = contentType;
    return this._withForwardTimeout(req, timeoutMs, async (signal) => {
      const response = await fetch(`${peer.url}${path}${suffix}`, {
        method,
        headers,
        body,
        signal,
      });
      const buffer = Buffer.from(await response.arrayBuffer());
      const contentResponseType = response.headers.get("content-type") || "";
      const isJson = contentResponseType.toLowerCase().includes("application/json");
      return {
        status: response.status,
        body: isJson && buffer.length ? JSON.parse(buffer.toString("utf8")) : buffer,
        headers: Object.fromEntries(response.headers),
      };
    });
  }

  async _withForwardTimeout(req, timeoutMs, run) {
    const forwardTimeoutMs = positiveInt(timeoutMs, this.forwardTimeoutMs);
    const controller = new AbortController();
    const unlink = linkRequestAbort(req, controller);
    const timer = setTimeout(() => controller.abort(), forwardTimeoutMs);
    timer.unref?.();
    try {
      return await run(controller.signal);
    } catch (err) {
      req.operationSignal?.throwIfAborted();
      if (err?.name === "AbortError") {
        throw httpError(504, `forward timeout after ${forwardTimeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      unlink?.();
    }
  }

  assertTargetShardMatches(req, shard) {
    const targetShard = this.targetShard(req);
    if (targetShard && targetShard !== shard) {
      throw httpError(409, `object belongs to shard ${shard}, not forwarded shard ${targetShard}`);
    }
  }

  assertOwnsTargetShard(shard) {
    if (!this.ownsShard(shard)) throw httpError(409, `forward target does not own shard ${shard}`);
  }
}

export function httpError(status, message, body) {
  const err = new Error(message);
  err.status = status;
  err.body = body;
  return err;
}

function retryableForward(readOnly, response, error) {
  if (readOnly) return true;
  if (error) return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(error.cause?.code || error.code);
  return response.body?.operationStarted === false;
}

export function ok(status) {
  return status >= 200 && status < 300;
}

export function objectPath(database, collection, id = null) {
  const base = `/api/${encodeURIComponent(database)}/${encodeURIComponent(collection)}/object`;
  return id === null ? base : `${base}/${encodeURIComponent(id)}`;
}

export function searchPath(database, collection) {
  return `/api/${encodeURIComponent(database)}/${encodeURIComponent(collection)}/search`;
}

function queryForCriteria(criteria) {
  const query = new URLSearchParams();
  if (criteria && Object.keys(criteria).length > 0) query.set("q", JSON.stringify(criteria));
  return query.toString();
}

function queryForFind(criteria, options = {}) {
  const query = new URLSearchParams(queryForCriteria(criteria));
  if (options.sortBy) query.set("sortBy", options.sortBy);
  if (options.sort) query.set("sort", options.sort);
  if (options.limit !== undefined && Number.isFinite(options.limit)) query.set("limit", String(options.limit));
  if (options.offset !== undefined && Number.isFinite(options.offset)) query.set("offset", String(options.offset));
  if (options.refDepth !== undefined) query.set("$refDepth", String(options.refDepth));
  return query.toString();
}

function queryForAggregate(criteria, spec = {}) {
  const query = new URLSearchParams();
  query.set("q", JSON.stringify({
    ...(criteria || {}),
    $aggregate: spec,
    $refDepth: 0,
  }));
  return query.toString();
}

function linkRequestAbort(req, controller) {
  const signal = req.operationSignal;
  if (!signal) return null;
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  return () => signal.removeEventListener("abort", abort);
}

function queryForVectorSearch(criteria, vector = {}, options = {}) {
  return {
    ...(criteria || {}),
    $vector: {
      vector: vector.queryVec || vector.vector,
      limit: vector.limit,
      ...(vector.ef ? { ef: vector.ef } : {}),
    },
    $refDepth: 0,
    ...(options.sortBy ? { $sort: { [options.sortBy]: options.sort === "desc" ? "desc" : "asc" } } : {}),
  };
}

async function remoteAfterLocalWork(remoteResultsPromise, localWork) {
  try {
    await localWork();
    return await remoteResultsPromise;
  } catch (err) {
    await remoteResultsPromise.catch(() => {});
    throw err;
  }
}

function partialAggregateSpec(spec = {}) {
  return { ...(spec || {}), $partial: true };
}

function isPartialAggregateSpec(spec = {}) {
  return spec?.$partial === true;
}

function shardFetchOptions(options = {}) {
  const limit = Number.isFinite(options.limit) ? options.limit : undefined;
  const offset = Number.isFinite(options.offset) ? options.offset : 0;
  return {
    ...(options.sortBy ? { sortBy: options.sortBy } : {}),
    ...(options.sort ? { sort: options.sort } : {}),
    ...(limit !== undefined ? { limit: offset + limit } : {}),
    offset: 0,
    ...(options.includeCount ? { includeCount: true } : {}),
    ...(options.writerRead ? { writerRead: true } : {}),
  };
}

function countIfNeeded(options, count) {
  return options.includeCount ? count() : undefined;
}

function forwardedHeaders(req, shard, hasBody, clusterSecret) {
  const headers = {
    [FORWARDED_HEADER]: "1",
    [TARGET_SHARD_HEADER]: shard,
    ...(clusterSecret ? { [CLUSTER_SECRET_HEADER]: clusterSecret } : {}),
  };
  const token = accessTokenFromRequest(req);
  if (token) headers.authorization = `Bearer ${token}`;
  if (req.headers.prefer) headers.prefer = req.headers.prefer;
  for (const name of [CAS_READ_HEADER, CAS_CONDITION_HEADER]) {
    if (req.headers[name] !== undefined) headers[name] = req.headers[name];
  }
  if (hasBody) headers["content-type"] = "application/json";
  return headers;
}

function forwardedControlHeaders(req, hasBody, clusterSecret) {
  const headers = {
    [FORWARDED_HEADER]: "1",
    ...(clusterSecret ? { [CLUSTER_SECRET_HEADER]: clusterSecret } : {}),
  };
  const token = accessTokenFromRequest(req);
  if (token) headers.authorization = `Bearer ${token}`;
  if (req.headers.prefer) headers.prefer = req.headers.prefer;
  if (hasBody) headers["content-type"] = "application/json";
  return headers;
}

function preferMinimal(value) {
  const current = String(value || "");
  if (/\breturn=minimal\b/i.test(current)) return current;
  return current ? `${current}, return=minimal` : "return=minimal";
}

function sortObjects(objects, options = {}) {
  if (!options.sortBy) return [...objects];
  return [...objects].sort(objectOrder(options));
}

function paginate(objects, options = {}) {
  const offset = options.offset || 0;
  const limit = options.limit ?? Infinity;
  if (limit <= 0) return [];
  const result = [];
  let skipped = 0;
  for (const object of objects) {
    if (skipped++ < offset) continue;
    result.push(object);
    if (result.length >= limit) break;
  }
  return result;
}

function finalizeVectorRows(rows, vector = {}, options = {}) {
  const limit = Number.isFinite(vector.limit) ? vector.limit : 20;
  const ranked = [...(rows || [])]
    .filter((row) => typeof row?._score === "number")
    .sort((left, right) => right._score - left._score)
    .slice(0, limit);
  return options.sortBy ? sortObjects(ranked, options) : ranked;
}

function responseObjects(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.objects)) return body.objects;
  return [];
}

function responseQueryPath(response = {}) {
  return response.headers?.[QUERY_PATH_HEADER] || response.headers?.[QUERY_PATH_HEADER.toLowerCase()] || null;
}

function responseCount(body, fallback) {
  return Number.isFinite(body?.count) ? body.count : fallback;
}

async function readForwardedText(response, budget) {
  if (!budget) return response.text();
  const chunks = [];
  for await (const chunk of response.body || []) {
    budget.remaining -= chunk.byteLength;
    if (budget.remaining < 0) throw httpError(413, "forwarded response exceeds the operation byte budget");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}
