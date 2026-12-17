import test from "node:test";
import assert from "node:assert/strict";
import { applyPatchToObject } from "../src/patch.js";

test("applies Mongo-like $set and $unset dot paths", () => {
  const current = {
    _id: "a",
    name: "Ada",
    age: 36,
    profile: { city: "Berlin", legacy: true },
    tags: ["math"],
  };

  const next = applyPatchToObject(current, {
    $set: {
      "profile.city": "Hamburg",
      status: "active",
    },
    $unset: ["age", "profile.legacy"],
  });

  assert.deepEqual(next, {
    name: "Ada",
    profile: { city: "Hamburg" },
    tags: ["math"],
    status: "active",
  });
  assert.deepEqual(current.profile, { city: "Berlin", legacy: true });
});

test("supports object-form $unset and rejects non-operator keys", () => {
  assert.deepEqual(
    applyPatchToObject({ _id: "a", a: 1, b: 2 }, { $unset: { a: true } }),
    { b: 2 },
  );

  assert.throws(
    () => applyPatchToObject({ _id: "a", a: 1 }, { a: 2 }),
    /unsupported patch key "a"/,
  );
});

test("rejects protected ids and invalid paths", () => {
  assert.throws(
    () => applyPatchToObject({ _id: "a" }, { $set: { _id: "b" } }),
    /_id cannot be changed/,
  );
  assert.throws(
    () => applyPatchToObject({ _id: "a" }, { $unset: ["a..b"] }),
    /valid dot-notation path/,
  );
});

test("read-only patch previews share untouched data and preserve normal detached writes", () => {
  const history = Object.freeze([{ value: 1 }]);
  const current = Object.freeze({ _id: "item", history, settings: Object.freeze({ active: false, old: true }),
    rows: Object.freeze([Object.freeze({ value: 1 }), Object.freeze({ value: 2 })]) });
  const patch = { $set: { "settings.active": true, "rows.1.value": 3, reference: { value: "owner" } },
    $unset: ["settings.old", "rows.0"] };
  const preview = applyPatchToObject(current, patch, { preview: true });
  const detached = applyPatchToObject(current, patch);
  assert.deepEqual(preview, detached);
  assert.equal(preview.history, history);
  assert.notEqual(detached.history, history);
  assert.notEqual(preview.settings, current.settings);
  assert.deepEqual(current.settings, { active: false, old: true });
  assert.deepEqual(current.rows, [{ value: 1 }, { value: 2 }]);
  detached.reference.value = "changed";
  assert.equal(patch.$set.reference.value, "owner");
  for (const invalid of [{ $set: { _id: "new" } }, { $unset: ["__proto__.value"] }, { value: 1 }]) {
    assert.throws(() => applyPatchToObject(current, invalid, { preview: true }));
  }
});

test("read-only patch previews match detached results across dynamic object shapes", () => {
  let state = 12345;
  const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const value = (depth) => {
    const type = Math.floor(random() * (depth ? 5 : 3));
    if (type === 0) return null;
    if (type === 1) return Math.floor(random() * 100);
    if (type === 2) return `value-${Math.floor(random() * 20)}`;
    if (type === 3) return { x: value(depth - 1), y: value(depth - 1) };
    return [value(depth - 1), value(depth - 1)];
  };
  for (let i = 0; i < 2000; i++) {
    const current = { _id: "item", a: value(2), b: value(2), c: value(2) };
    const before = structuredClone(current);
    const root = ["a", "b", "c"][Math.floor(random() * 3)];
    const path = random() < 0.5 ? root : `${root}.${Array.isArray(current[root]) ? "0" : "x"}`;
    const patch = random() < 0.5 ? { $set: { [path]: value(2) } } : { $unset: [path] };
    assert.deepEqual(applyPatchToObject(current, patch, { preview: true }), applyPatchToObject(current, patch));
    assert.deepEqual(current, before);
  }
});
