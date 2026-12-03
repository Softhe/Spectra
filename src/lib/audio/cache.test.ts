import { test } from "node:test";
import assert from "node:assert/strict";
import { CacheHashAborted, cacheKeyForFile, HASH_CHUNK } from "./cache.ts";

test("cache key covers every byte, not sampled regions", async () => {
  // 2 MiB: the old key hashed only first/mid/last 256 KB, so byte 400000 was invisible.
  const bytes = new Uint8Array(2 ** 21);
  const before = await cacheKeyForFile(new Blob([bytes]));
  bytes[400_000] = 233;
  const after = await cacheKeyForFile(new Blob([bytes]));
  assert.ok(before && after);
  assert.notEqual(before, after);
});

test("cache key detects a change in a later chunk and ignores renames", async () => {
  const bytes = new Uint8Array(HASH_CHUNK * 2 + 17);
  const a = await cacheKeyForFile(new File([bytes], "a.wav"));
  const renamed = await cacheKeyForFile(new File([bytes], "b.wav"));
  assert.equal(a, renamed);
  bytes[HASH_CHUNK + 5] = 1;
  assert.notEqual(a, await cacheKeyForFile(new File([bytes], "a.wav")));
});

test("cache key distinguishes sizes, including empty input", async () => {
  const empty = await cacheKeyForFile(new Blob([]));
  const one = await cacheKeyForFile(new Blob([new Uint8Array(1)]));
  assert.ok(empty && one);
  assert.notEqual(empty, one);
});

test("cache hashing stops when cancelled instead of reading the whole file", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    cacheKeyForFile(new Blob([new Uint8Array(HASH_CHUNK * 3)]), controller.signal),
    CacheHashAborted,
  );
});
