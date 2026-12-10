import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { createObjectId } from "../src/object-id.js";
import { randomBase64Url, randomUUID, yieldToEventLoop } from "../src/runtime.js";

test("random IDs retain their byte length and canonical unpadded base64url format", () => {
  for (let size = 1; size <= 64; size++) {
    const value = randomBase64Url(size);
    assert.match(value, /^[A-Za-z0-9_-]+$/);
    assert.equal(value.length, Math.ceil(size * 4 / 3));
    const decoded = Buffer.from(value, "base64url");
    assert.equal(decoded.length, size);
    assert.equal(decoded.toString("base64url"), value);
  }
  assert.equal(randomBase64Url("12").length, 16);
  assert.match(createObjectId(), /^[A-Za-z0-9_-]{16}$/);
});

test("random IDs still validate the requested byte count", () => {
  for (const size of [undefined, null, 0, -1, 1.5, NaN, Infinity, "invalid", {}]) {
    assert.throws(() => randomBase64Url(size), {
      name: "TypeError", message: "random byte count must be a positive integer",
    });
  }
});

test("runtime IDs retain UUID v4 and compact object ID formats without collisions in the sample", () => {
  const ids = new Set(), uuids = new Set();
  for (let i = 0; i < 10_000; i++) {
    const id = createObjectId(), uuid = randomUUID();
    assert.match(id, /^[A-Za-z0-9_-]{16}$/);
    assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    ids.add(id); uuids.add(uuid);
  }
  assert.equal(ids.size, 10_000);
  assert.equal(uuids.size, 10_000);
});

test("yielding lets the event loop progress rather than only scheduling a microtask", async () => {
  let progressed = false;
  setImmediate(() => { progressed = true; });
  const pending = yieldToEventLoop();
  await Promise.resolve();
  assert.equal(progressed, false);
  assert.equal(await pending, undefined);
  assert.equal(progressed, true);
});

test("runtime helpers do not depend on browser globals", async () => {
  await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    delete globalThis.crypto;
    delete globalThis.setImmediate;
    const { randomBase64Url, randomUUID, yieldToEventLoop } = await import(${JSON.stringify(new URL("../src/runtime.js", import.meta.url).href)});
    assert.equal(randomBase64Url(12).length, 16);
    assert.equal(randomUUID().length, 36);
    await yieldToEventLoop();
  `]);
});
