import { createHash } from "node:crypto";
import { BlockList, isIP } from "node:net";

export const MAX_LOGIN_COUNTERS = 10_000;
export const MAX_LOGIN_BODY_BYTES = 16 * 1024;

export function normalizeLoginLimitConfig(config = {}) {
  if (config === false) return false;
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new TypeError("auth.loginLimit must be an object or false");
  return Object.fromEntries(Object.entries({ windowMs: 60_000, perIp: 30, perAccount: 10 }).map(([key, fallback]) => {
    const value = config[key] ?? fallback;
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`auth.loginLimit.${key} must be a positive integer`);
    return [key, value];
  }));
}

export function normalizeTrustedProxies(addresses = []) {
  if (!Array.isArray(addresses) || addresses.some((address) => typeof address !== "string" || !isIP(address))) {
    throw new TypeError("server.trustedProxies must be an array of IP addresses");
  }
  return [...addresses];
}

export class LoginLimiter {
  constructor(config = {}, { trustedProxies = [], now = () => performance.now() } = {}) {
    this.config = normalizeLoginLimitConfig(config);
    this.now = now;
    this.entries = new Map();
    this.sweep = this.entries.entries();
    this.proxies = new BlockList();
    for (const address of normalizeTrustedProxies(trustedProxies)) this.proxies.addAddress(normalizeAddress(address), "ipv6");
  }

  ip(req) {
    if (!this.config) return;
    let address = normalizeAddress(req.socket?.remoteAddress) || "unknown";
    const forwarded = req.headers["x-forwarded-for"];
    if (address !== "unknown" && this.proxies.check(address, "ipv6") && forwarded !== undefined) {
      if (typeof forwarded !== "string") throw Object.assign(new Error("invalid forwarded client address"), { status: 400 });
      const chain = forwarded.split(",");
      for (let index = chain.length - 1; index >= 0 && this.proxies.check(address, "ipv6"); index--) {
        address = normalizeAddress(chain[index].trim());
        if (!address) throw Object.assign(new Error("invalid forwarded client address"), { status: 400 });
      }
    }
    this.take(`ip:${address}`, this.config.perIp);
  }

  account(database, collection, username) {
    if (!this.config) return;
    const key = createHash("sha256").update(JSON.stringify([database, collection, username])).digest("base64url");
    this.take(`account:${key}`, this.config.perAccount);
  }

  take(key, limit) {
    const now = this.now();
    // Bound cleanup work per check, including requests made while the table is full.
    for (let count = 0; count < 8; count++) {
      const next = this.sweep.next();
      if (next.done) { this.sweep = this.entries.entries(); break; }
      if (next.value[1].expiresAt <= now) this.entries.delete(next.value[0]);
    }
    let entry = this.entries.get(key);
    if (entry?.expiresAt <= now) { this.entries.delete(key); entry = undefined; }
    if (entry && entry.count >= limit) throw limited(entry.expiresAt - now);
    if (!entry) {
      if (this.entries.size >= MAX_LOGIN_COUNTERS) throw limited(1000);
      entry = { count: 0, expiresAt: now + this.config.windowMs };
      this.entries.set(key, entry);
    }
    entry.count++;
  }
}

function normalizeAddress(address) {
  const family = typeof address === "string" ? isIP(address) : 0;
  if (!family) return null;
  const source = family === 4 ? `::ffff:${address}` : address.split("%")[0];
  return new URL(`http://[${source}]/`).hostname.slice(1, -1);
}

function limited(waitMs) {
  return Object.assign(new Error("too many login attempts; retry later"), {
    status: 429,
    headers: { "retry-after": String(Math.max(1, Math.ceil(waitMs / 1000))) },
  });
}
