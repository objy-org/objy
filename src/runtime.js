import { randomBytes, randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";

export { randomUUID };

export function randomBase64Url(size) {
  const length = Number(size);
  if (!Number.isInteger(length) || length <= 0) throw new TypeError("random byte count must be a positive integer");
  return randomBytes(length).toString("base64url");
}

export function yieldToEventLoop() {
  return setImmediate();
}
