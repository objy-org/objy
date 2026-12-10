import { createRequire } from "node:module";
import { isObjectDbAggregateSpec, normalizeAggregateSpec } from "./aggregate.js";
import { accountAuthority, normalizeCollectionPermissions, normalizePermissions } from "./permissions.js";
import { getPathValue } from "./query.js";
import { isReference } from "./references.js";
import { randomSecret } from "./system-secrets.js";
import { normalizeLoginLimitConfig } from "./login-limit.js";

const require = createRequire(import.meta.url);
const JWT = require("./lib/jwt.cjs");
const { assertPassword, hashPassword, parsePasswordHash, passwordNeedsUpgrade, randomUUID, verifyPassword } = require("./lib/crypto.cjs");

export const GLOBAL_DATABASE = "_global";
export const USERS_COLLECTION = "users";

const DEFAULT_ACCESS_TTL_SECONDS = 60 * 60;
const DEFAULT_REFRESH_TTL_SECONDS = 14 * 24 * 60 * 60;

export function normalizeAuthConfig(config = {}) {
  if (config === false || config.enabled === false) return { enabled: false };

  return {
    enabled: true,
    jwtSecret: optionalString(config.jwtSecret),
    accessTokenTtlSeconds: positiveInt(config.accessTokenTtlSeconds, DEFAULT_ACCESS_TTL_SECONDS),
    refreshTokenTtlSeconds: positiveInt(config.refreshTokenTtlSeconds, DEFAULT_REFRESH_TTL_SECONDS),
    clockToleranceSeconds: positiveInt(config.clockToleranceSeconds, 0),
    loginLimit: normalizeLoginLimitConfig(config.loginLimit),
    users: Array.isArray(config.users) ? config.users : [],
  };
}

export async function createAuthService(node, config = {}, { environment = process.env } = {}) {
  const normalized = normalizeAuthConfig(config);
  if (normalized.enabled === false) return new DisabledAuthService();
  normalized.jwtSecret ||= randomSecret();
  const auth = new AuthService(node, normalized);
  await auth.ensureGlobalUsers({ adminPassword: environment?.OBJYDB_ADMIN_PASSWORD });
  return auth;
}

export class AuthService {
  constructor(node, config) {
    if (!node) throw new Error("node is required");
    this.node = node;
    this.config = config;
    this.enabled = true;
    this.bootstrapNotice = null;
  }

  async ensureGlobalUsers({ adminPassword } = {}) {
    if (this.node.getDatabaseMeta(GLOBAL_DATABASE) === null) {
      this.node.createDatabase(GLOBAL_DATABASE, { system: true });
    }

    const existingMeta = this.node.getCollectionMeta(GLOBAL_DATABASE, USERS_COLLECTION);
    if (existingMeta === null) {
      this.node.createCollection(GLOBAL_DATABASE, USERS_COLLECTION, {
        system: true,
        indexes: ["username"],
      });
    } else if (!Array.isArray(existingMeta.indexes) || !existingMeta.indexes.includes("username")) {
      this.node.setCollectionMeta(GLOBAL_DATABASE, USERS_COLLECTION, {
        ...existingMeta,
        indexes: unique([...(existingMeta.indexes || []), "username"]),
      });
    }

    for (const user of this.config.users) await this.ensureBootstrapUser(user);
    await this.ensureDefaultAdmin(adminPassword);
  }

  async ensureDefaultAdmin(adminPassword) {
    const id = "admin";
    const shard = this.node.shardForObject(GLOBAL_DATABASE, USERS_COLLECTION, id);
    if (!this.node.isPrimaryForShard(shard)) return null;
    if (this.node.has(GLOBAL_DATABASE, USERS_COLLECTION, id)) return null;
    if (this.findUserByUsername(GLOBAL_DATABASE, USERS_COLLECTION, "admin")) return null;

    const supplied = typeof adminPassword === "string" && adminPassword.length > 0;
    const password = supplied ? adminPassword : randomSecret(18);
    const user = await this.ensureBootstrapUser({
      _id: id,
      username: "admin",
      password,
      role: "admin",
      admin: true,
    });
    if (user) this.bootstrapNotice = { username: "admin", password: supplied ? null : password, supplied };
    return user;
  }

  consumeBootstrapNotice() {
    const notice = this.bootstrapNotice;
    this.bootstrapNotice = null;
    return notice;
  }

  async ensureBootstrapUser(user) {
    const { id: _ignoredId, _id, ...rest } = user;
    const object = {
      role: "user",
      ...rest,
      _id: _id || user.username,
    };
    if (this.node.writeMode === "primary" && !this.node.canWriteShard(this.node.shardForObject(GLOBAL_DATABASE, USERS_COLLECTION, object._id))) return null;
    const exists = () => this.node.has(GLOBAL_DATABASE, USERS_COLLECTION, object._id)
      || this.findUserByUsername(GLOBAL_DATABASE, USERS_COLLECTION, object.username);
    if (exists()) return null;
    const [hashed] = await this.hashWritePasswords([object]);
    const prepared = this.prepareUserObject(hashed, { partial: false });
    if (exists()) return null;
    return this.node.insertMany(GLOBAL_DATABASE, USERS_COLLECTION, [prepared])[0];
  }

  login(database, collection, username, password) {
    this.assertLoginInput(database, collection, username, password);
    if (this.node.getCollectionMeta(database, collection) === null) return null;
    return this.loginFromUsers(database, collection, username, password, this.node.find(database, collection, { username }));
  }

  async loginFromUsers(database, collection, username, password, users = []) {
    this.assertLoginInput(database, collection, username, password);
    for (const candidate of users || []) {
      const { _id: id, password: storedHash } = candidate;
      if (!await verifyPassword(password, storedHash)) continue;
      const expectedHash = passwordNeedsUpgrade(storedHash)
        ? await this.upgradePassword(database, collection, { _id: id, password: storedHash }, password)
        : storedHash;
      // Hashing and durable writes yield; never issue privileges from an old user snapshot.
      const current = this.node.get(database, collection, id);
      if (!expectedHash || current?.password !== expectedHash || current.username !== username) return null;
      return this.authResponse(database, collection, current);
    }
    return null;
  }

  async upgradePassword(database, collection, { _id: id, password: previousHash }, password) {
    const hash = await hashPassword(password);
    const apply = () => {
      this.node.lifecycle?.assert(database, collection);
      if (this.node.getField(database, collection, id, "password") !== previousHash) return false;
      this.node.updateMany(database, collection, [{ _id: id, password: hash }]);
      return true;
    };
    const changed = await (this.durability?.withCapacity ? this.durability.withCapacity(apply) : apply());
    if (!changed) {
      const current = this.node.getField(database, collection, id, "password");
      return await verifyPassword(password, current) ? current : null;
    }
    await this.durability?.afterWrite();
    return hash;
  }

  assertLoginInput(database, collection, username, password) {
    assertName(database, "database");
    assertName(collection, "collection");
    if (typeof username !== "string" || username.length === 0) {
      throw httpError(400, "body.username must be a non-empty string");
    }
    if (typeof password !== "string") {
      throw httpError(400, "body.password must be a string");
    }
    assertPassword(password);
  }

  renew(database, collection, refreshToken) {
    const claims = this.verifyRefreshClaims(database, collection, refreshToken);
    const user = this.node.get(database, collection, claims.sub);
    return this.renewForUser(database, collection, refreshToken, user, claims);
  }

  renewForUser(database, collection, refreshToken, user, claims = null) {
    const verified = claims || this.verifyRefreshClaims(database, collection, refreshToken);
    if (!user) throw httpError(401, "invalid refresh token: user not found");
    if ((user.tokenVersion || 0) !== (verified.tokenVersion || 0)) {
      throw httpError(401, "invalid refresh token: token version changed");
    }
    return this.authResponse(database, collection, user, { sessionId: verified.sessionId });
  }

  verifyRefreshClaims(database, collection, refreshToken) {
    assertName(database, "database");
    assertName(collection, "collection");
    if (typeof refreshToken !== "string" || refreshToken.length === 0) {
      throw httpError(400, "body.refreshToken must be a non-empty string");
    }

    let claims;
    try {
      claims = JWT.verifyRefreshToken(refreshToken, this.config.jwtSecret, {
        clockToleranceSeconds: this.config.clockToleranceSeconds,
      });
    } catch (err) {
      throw httpError(401, `invalid refresh token: ${err.message}`);
    }

    if (claims.database !== database) {
      throw httpError(403, "token database does not match URL database");
    }
    if (claims.collection !== collection) {
      throw httpError(403, "token collection does not match URL collection");
    }

    return claims;
  }

  authResponse(database, collection, user, { sessionId = null } = {}) {
    const pair = this.issueTokenPair(database, collection, user, { sessionId });
    return {
      user: this.redactUser(user),
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
      access_token: pair.accessToken,
      refresh_token: pair.refreshToken,
      token_type: "Bearer",
      token: pair,
      expiresIn: this.config.accessTokenTtlSeconds,
      expires_in: this.config.accessTokenTtlSeconds,
    };
  }

  issueTokenPair(database, collection, user, { sessionId = null } = {}) {
    const id = sessionId || randomUUID();
    return {
      accessToken: this.issueToken(database, collection, user, "access", this.config.accessTokenTtlSeconds, id),
      refreshToken: this.issueToken(database, collection, user, "refresh", this.config.refreshTokenTtlSeconds, id),
    };
  }

  issueToken(database, collection, user, type, ttlSeconds, sessionId) {
    const now = Math.floor(Date.now() / 1000);
    const authority = accountAuthority(user);
    return JWT.sign({
      typ: type,
      sub: user._id,
      id: user._id,
      username: user.username,
      ...authority,
      userFamily: authority.role,
      admin: authority.admin || authority.role === "admin",
      authorisations: user.authorisations || {},
      applications: Array.isArray(user.applications) ? user.applications : [],
      database,
      tenant: database,
      client: database,
      collection,
      family: collection,
      globalUser: this.isGlobalUsersCollection(database, collection),
      sessionId,
      tokenId: sessionId,
      iat: now,
      exp: now + ttlSeconds,
    }, this.config.jwtSecret);
  }

  authenticateRequest(req) {
    const token = accessTokenFromRequest(req);
    if (!token) {
      return { ok: false, status: 401, code: "ACCESS_TOKEN_REQUIRED", error: "missing or malformed Authorization header" };
    }

    try {
      const claims = JWT.verifyAccessToken(token, this.config.jwtSecret, {
        clockToleranceSeconds: this.config.clockToleranceSeconds,
      });
      if (typeof claims.sub !== "string" || typeof claims.database !== "string" || typeof claims.collection !== "string") {
        return { ok: false, status: 401, code: "ACCESS_TOKEN_INVALID", error: "invalid token: user identity claims required" };
      }
      if (req.params?.database && !this.canAccessDatabase(claims, req.params.database)) {
        return { ok: false, status: 403, code: "DATABASE_ACCESS_DENIED", error: "token database does not match URL database" };
      }
      req.jwt = claims;
      req.auth = {
        mode: claims.globalUser === true ? "global-user" : "database-user",
        claims,
        user: {
          id: claims.sub,
          username: claims.username,
          role: claims.role || "user",
          admin: claims.admin === true,
          permissions: normalizePermissions(claims.permissions),
          collectionPermissions: normalizeCollectionPermissions(claims.collectionPermissions),
          database: claims.database,
          collection: claims.collection,
        },
      };
      return { ok: true, claims };
    } catch (err) {
      return { ok: false, status: 401, code: err.code === 'E_TOKEN_EXPIRED' ? 'ACCESS_TOKEN_EXPIRED' : 'ACCESS_TOKEN_INVALID', error: `invalid token: ${err.message}` };
    }
  }

  async hashWritePasswords(objects, { patch = false } = {}) {
    let result = objects;
    for (let i = 0; i < objects.length; i++) {
      const value = patch ? objects[i]?.$set : objects[i];
      if (value?.password === undefined) continue;
      if (typeof value.password !== "string" || value.password.length === 0) {
        throw httpError(400, "user.password must be a non-empty string");
      }
      const password = await hashPassword(value.password);
      if (result === objects) result = objects.slice();
      result[i] = patch
        ? { ...objects[i], $set: { ...value, password } }
        : { ...value, password };
    }
    return result;
  }

  prepareWriteObjects(database, collection, objects, { partial = false } = {}) {
    const prepared = objects.map((object) => {
      const existing = !partial &&
        object?.password === undefined &&
        object?.username !== undefined &&
        object?._id !== undefined &&
        object?._id !== null
        ? { password: this.node.getField(database, collection, String(object._id), "password") }
        : null;
      return this.prepareUserObject(object, { partial, existing });
    });
    this.assertUniqueUsernames(database, collection, prepared);
    return prepared;
  }

  prepareUserObject(object, { partial = false, existing = null } = {}) {
    if (!isPlainObject(object)) throw httpError(400, "user object must be a plain object");

    const next = { ...object };
    if (!partial && next.password === undefined && existing?.password !== undefined) {
      next.password = existing.password;
    }

    if (!partial && next.password !== undefined && next.username === undefined) {
      throw httpError(400, "user.username must be a non-empty string");
    }

    if (next.username !== undefined && (typeof next.username !== "string" || next.username.length === 0)) {
      throw httpError(400, "user.username must be a non-empty string");
    }
    if (next.password !== undefined) {
      if (typeof next.password !== "string" || next.password.length === 0) {
        throw httpError(400, "user.password must be a non-empty string");
      }
      if (!parsePasswordHash(next.password)) throw httpError(400, "password must be prepared before writing");
    }
    if (next.tokenVersion !== undefined) next.tokenVersion = positiveInt(next.tokenVersion, 0);
    if (next.permissions !== undefined) next.permissions = normalizePermissions(next.permissions);
    if (next.collectionPermissions !== undefined) {
      next.collectionPermissions = normalizeCollectionPermissions(next.collectionPermissions);
    }
    return next;
  }

  assertUniqueUsernames(database, collection, objects) {
    const seen = new Map();
    for (const object of objects) {
      if (object.password === undefined || !object.username) continue;
      const id = object._id === undefined || object._id === null ? null : String(object._id);
      if (seen.has(object.username)) throw httpError(409, `username already exists: ${object.username}`);
      seen.set(object.username, id);

      const matches = this.node.findIds(database, collection, { username: object.username });
      for (const existingId of matches) {
        if (!id || existingId !== id) throw httpError(409, `username already exists: ${object.username}`);
      }
    }
  }

  findUserByUsername(database, collection, username) {
    return this.node.find(database, collection, { username }, { limit: 1 })[0] || null;
  }

  redactObject(database, collection, object) {
    if (!object) return object;
    return redactSensitiveValue(object, true);
  }

  redactObjects(database, collection, objects) {
    return (objects || []).map((object) => this.redactObject(database, collection, object));
  }

  redactResult(database, collection, result) {
    if (!result) return result;
    if (Array.isArray(result)) return this.redactObjects(database, collection, result);
    if (Array.isArray(result.items)) return { ...result, items: this.redactObjects(database, collection, result.items) };
    return this.redactObject(database, collection, result);
  }

  assertAggregateReadable(spec) {
    const assertPath = (path) => {
      if (path != null && String(path).split(".")[0] === "password") {
        throw httpError(403, "aggregation cannot read top-level password");
      }
    };
    if (isObjectDbAggregateSpec(spec)) {
      const { groupBy, fields } = normalizeAggregateSpec(spec);
      for (const path of groupBy) assertPath(path);
      for (const { operand } of fields) assertPath(operand);
    } else {
      assertPath(spec?.groupBy);
      for (const metric of ["sum", "avg", "min", "max"]) {
        const paths = spec?.[metric];
        for (const path of Array.isArray(paths) ? paths : [paths]) assertPath(path);
      }
    }
  }

  readAggregateValue(object, path) {
    let value = object;
    let objectRoot = true;
    for (const key of String(path).split(".")) {
      if (objectRoot && key === "password") throw httpError(403, "aggregation cannot read top-level password");
      if (!value || typeof value !== "object") return undefined;
      objectRoot = isReference(value) && key === "object";
      value = value[key];
    }
    if (objectRoot && value && Object.hasOwn(value, "password")) {
      throw httpError(403, "aggregation result contains top-level password");
    }
    return value;
  }

  assertAggregateResultReadable(result) {
    // Row keys are output aliases, not stored field names. Inspect only their values.
    for (const row of Array.isArray(result) ? result : [result]) {
      for (const value of Object.values(row || {})) {
        if (containsProtectedPassword(value)) throw httpError(403, "aggregation result contains top-level password");
      }
    }
  }

  redactUser(user) {
    if (!user) return user;
    const safe = redactSensitiveValue(user, true);
    if (safe.permissions !== undefined) safe.permissions = normalizePermissions(safe.permissions);
    if (safe.collectionPermissions !== undefined) {
      safe.collectionPermissions = normalizeCollectionPermissions(safe.collectionPermissions);
    }
    return safe;
  }

  isGlobalUsersCollection(database, collection) {
    return database === GLOBAL_DATABASE && collection === USERS_COLLECTION;
  }

  canAccessDatabase(claims, database) {
    return canAccessDatabase(claims, database);
  }
}

export function canAccessDatabase(claims, database) {
  return claims?.globalUser === true || claims?.database === database;
}

class DisabledAuthService {
  constructor() {
    this.enabled = false;
  }

  authenticateRequest() {
    return { ok: true, claims: null };
  }

  login() {
    throw httpError(404, "auth is disabled");
  }

  loginFromUsers() {
    throw httpError(404, "auth is disabled");
  }

  renew() {
    throw httpError(404, "auth is disabled");
  }

  renewForUser() {
    throw httpError(404, "auth is disabled");
  }

  verifyRefreshClaims() {
    throw httpError(404, "auth is disabled");
  }

  prepareWriteObjects(_database, _collection, objects) {
    return objects;
  }

  hashWritePasswords(objects) {
    return objects;
  }

  redactObject(_database, _collection, object) {
    return object;
  }

  redactObjects(_database, _collection, objects) {
    return objects;
  }

  redactResult(_database, _collection, result) {
    return result;
  }

  assertAggregateReadable() {}

  readAggregateValue(object, path) {
    return getPathValue(object, path);
  }

  assertAggregateResultReadable() {}
}

export function accessTokenFromRequest(req) {
  const header = req?.headers?.authorization;
  if (typeof header === "string") {
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim() || null;
  }
  return null;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function redactSensitiveValue(value, objectRoot = false) {
  if (Array.isArray(value)) return value.map((item) => redactSensitiveValue(item, objectRoot));
  if (!isPlainObject(value)) return value;
  const out = {};
  const reference = isReference(value);
  for (const [key, item] of Object.entries(value)) {
    if (objectRoot && key === "password") continue;
    out[key] = redactSensitiveValue(item, reference && key === "object");
  }
  return out;
}

function containsProtectedPassword(value, objectRoot = false) {
  if (!value || typeof value !== "object") return false;
  if (objectRoot && Object.hasOwn(value, "password")) return true;
  const reference = isReference(value);
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (containsProtectedPassword(value[key], reference && key === "object")) return true;
  }
  return false;
}

function optionalString(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function unique(values) {
  return [...new Set(values)];
}

function assertName(value, field) {
  if (typeof value !== "string" || value.length === 0) {
    throw httpError(400, `${field} must be a non-empty string`);
  }
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}
