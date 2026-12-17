import assert from "node:assert/strict";
import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { test } from "node:test";
import { CRDTNode } from "../src/crdt.js";
import { FileService, writeBlobResponse } from "../src/files.js";
import { closeTestServers, startTestServers } from "./helpers/servers.js";

const CHUNK_BYTES = 64 * 1024;

function response(options = {}) {
  const res = new Writable(options);
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
  return res;
}

function source(chunks = 128) {
  let produced = 0;
  const body = new Readable({
    highWaterMark: CHUNK_BYTES,
    read() {
      if (produced === chunks) this.push(null);
      else { produced++; this.push(Buffer.alloc(CHUNK_BYTES, produced % 256)); }
    },
  });
  return { body, produced: () => produced };
}

for (const body of [Buffer.from([0, 255, 17, 128]), "Gr\u00fc\u00dfe"]) {
  test(`buffered ${typeof body === "string" ? "text" : "binary"} downloads preserve bytes and headers`, async () => {
    const chunks = [];
    const res = response({ write(chunk, encoding, done) { chunks.push(chunk); done(); } });
    const finished = once(res, "finish");
    await writeBlobResponse(res, { body, contentType: "application/octet-stream", contentLength: Buffer.byteLength(body) });
    await finished;
    assert.deepEqual(Buffer.concat(chunks), Buffer.from(body));
    assert.equal(res.status, 200);
    assert.deepEqual(res.headers, { "content-type": "application/octet-stream", "content-length": String(Buffer.byteLength(body)) });
  });
}

test("streamed downloads preserve binary data and MIME fallback without a known length", async () => {
  const chunks = [], expected = Buffer.from([0, 255, 17, 128, 10, 0]);
  const res = response({ write(chunk, encoding, done) { chunks.push(chunk); done(); } });
  await writeBlobResponse(res, { body: Readable.from([expected.subarray(0, 2), expected.subarray(2)]) }, "image/png");
  assert.deepEqual(Buffer.concat(chunks), expected);
  assert.deepEqual(res.headers, { "content-type": "image/png" });
  assert.equal(res.writableFinished, true);
});

test("an empty download stream finishes normally", async () => {
  const res = response({ write(chunk, encoding, done) { assert.fail("empty stream must not write bytes"); } });
  await writeBlobResponse(res, { body: Readable.from([]), contentLength: 0 });
  assert.equal(res.headers["content-length"], "0");
  assert.equal(res.writableFinished, true);
});

for (const count of [1, 8]) {
  test(`${count} slow download(s) apply backpressure independently`, { timeout: 5000 }, async (t) => {
    const transfers = Array.from({ length: count }, () => {
      const input = source();
      let release, firstWrite;
      const started = new Promise((resolve) => { firstWrite = resolve; });
      const resume = () => { const done = release; release = null; done?.(); };
      let received = 0;
      const res = response({ highWaterMark: CHUNK_BYTES, write(chunk, encoding, done) {
        received += chunk.length;
        if (firstWrite) { release = done; firstWrite(); firstWrite = null; }
        else done();
      } });
      const sending = writeBlobResponse(res, { body: input.body });
      t.after(() => { resume(); input.body.destroy(); res.destroy(); });
      return { ...input, res, started, sending, release: resume, received: () => received };
    });
    await Promise.all(transfers.map((transfer) => transfer.started));
    await yieldToEventLoop();
    for (const transfer of transfers) {
      assert.ok(transfer.produced() <= 4, `source read ${transfer.produced()} chunks while its receiver was blocked`);
      assert.ok(transfer.res.writableLength <= CHUNK_BYTES * 2, "queued output must stay bounded");
      transfer.release();
    }
    await Promise.all(transfers.map((transfer) => transfer.sending));
    for (const transfer of transfers) assert.equal(transfer.received(), 128 * CHUNK_BYTES);
  });
}

for (const started of [false, true]) {
  test(`a source error ${started ? "during" : "before"} a download destroys both streams`, async () => {
    const error = new Error("file source failed");
    const body = Readable.from((async function* () {
      if (started) { yield Buffer.from("prefix"); await yieldToEventLoop(); }
      throw error;
    })());
    const res = response({ write(chunk, encoding, done) { done(); } });
    await assert.rejects(writeBlobResponse(res, { body }), (actual) => actual === error);
    assert.equal(body.destroyed, true);
    assert.equal(res.destroyed, true);
    assert.equal(res.writableFinished, false);
  });
}

test("a failed receiver cancels the source", async () => {
  const error = new Error("receiver failed"), input = source();
  const res = response({ write(chunk, encoding, done) { done(error); } });
  await assert.rejects(writeBlobResponse(res, { body: input.body }), (actual) => actual === error);
  assert.equal(input.body.destroyed, true);
  assert.ok(input.produced() < 128);
});

test("closing a blocked receiver cancels the source without waiting for drain", { timeout: 5000 }, async () => {
  const input = source();
  let firstWrite;
  const started = new Promise((resolve) => { firstWrite = resolve; });
  const res = response({ highWaterMark: CHUNK_BYTES, write() { firstWrite(); } });
  const rejected = assert.rejects(writeBlobResponse(res, { body: input.body }), { code: "ERR_STREAM_PREMATURE_CLOSE" });
  await started;
  res.destroy();
  await rejected;
  assert.equal(input.body.destroyed, true);
});

async function fixture(t, getBlob) {
  const files = new FileService({ storage: { getBlob } });
  const states = await startTestServers([{ node: new CRDTNode({ id: "file-download" }), files,
    auth: false, clusterSecret: "file-download", bootstrapLogger: null, replicationHints: { enabled: false } }]);
  t.after(() => closeTestServers(states));
  const state = states[0];
  state.node.insert("app", "docs", { _id: "file", _file: files.metadata("app", "docs", "file", "image/png") });
  return { ...state, path: `${state.url}/api/app/docs/object/file/blob` };
}

test("the public download endpoint streams exact bytes with unchanged headers", async (t) => {
  const bytes = Buffer.from([0, 255, 1, 0, 128]);
  const state = await fixture(t, async () => ({ body: Readable.from([bytes]), contentLength: bytes.length }));
  const result = await fetch(state.path);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("content-type"), "image/png");
  assert.equal(result.headers.get("content-length"), String(bytes.length));
  assert.equal(result.headers.get("content-disposition"), null);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
});

test("missing file data remains a JSON 404 before streaming", async (t) => {
  const state = await fixture(t, async () => null);
  const result = await fetch(state.path);
  assert.equal(result.status, 404);
  assert.deepEqual(await result.json(), { error: "file not found" });
});

test("storage lookup errors retain the pre-stream JSON error response", async (t) => {
  const state = await fixture(t, async () => { throw Object.assign(new Error("storage unavailable"), { status: 503 }); });
  const result = await fetch(state.path);
  assert.equal(result.status, 503);
  assert.deepEqual(await result.json(), { error: "storage unavailable" });
});

test("HTTP source failures end the download without attempting a second response", { timeout: 5000 }, async (t) => {
  let release;
  const failure = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const body = Readable.from((async function* () {
    yield Buffer.from("prefix");
    await failure;
    throw new Error("file source failed");
  })());
  const state = await fixture(t, async () => ({ body }));
  const statuses = [];
  state.server.prependListener("request", (req, res) => {
    const writeHead = res.writeHead;
    res.writeHead = function (status, ...args) { statuses.push(status); return writeHead.call(this, status, ...args); };
  });
  const result = await fetch(state.path);
  const reader = result.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "prefix");
  release();
  await assert.rejects(reader.read());
  assert.deepEqual(statuses, [200]);
  assert.equal(body.destroyed, true);
  const health = await fetch(`${state.url}/health`);
  assert.equal(health.status, 200);
  await health.json();
});

test("HTTP client cancellation closes the source while the server remains usable", { timeout: 5000 }, async (t) => {
  const input = source(4096);
  const closed = new Promise((resolve) => input.body.once("close", resolve));
  const state = await fixture(t, async () => ({ body: input.body }));
  const result = await fetch(state.path);
  const reader = result.body.getReader();
  await reader.read();
  await reader.cancel();
  await closed;
  assert.equal(input.body.destroyed, true);
  assert.ok(input.produced() < 4096, "cancelled HTTP downloads must not consume the entire source");
  const health = await fetch(`${state.url}/health`);
  assert.equal(health.status, 200);
  await health.json();
});
