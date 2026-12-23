import assert from "node:assert/strict";
import test from "node:test";
import { BrowserTimeout, expect, retry } from "../src/index";

test("poll retries partial matches and compares complete results by value", async () => {
  let reads = 0;
  const current = await expect
    .poll(async () => ({ job: { id: 7, ready: ++reads === 2 } }))
    .toMatchObject({ job: { ready: true } });
  assert.equal(reads, 2);
  expect(current).toEqual({ job: expect.objectContaining({ id: expect.any(Number) }) });
  await expect.poll(() => current).toEqual({ job: { id: 7, ready: true } });
  await assert.rejects(
    expect.poll(() => current, { timeout: 30 }).toEqual({ job: { id: 7 } }),
    BrowserTimeout,
  );
});

test("poll distinguishes strict numeric bounds and handles stateful patterns", async () => {
  let value = 0;
  await expect.poll(() => ++value).toBeGreaterThan(1);
  assert.equal(value, 2);
  await expect.poll(() => value).toBeGreaterThanOrEqual(2);
  await expect.poll(() => value).toBeLessThanOrEqual(2);
  await expect.poll(() => --value).toBeLessThan(1);
  assert.equal(value, 0);
  await expect.poll(() => Number.NaN).toBe(Number.NaN);

  const pattern = /^done/g;
  pattern.lastIndex = 2;
  await expect.poll(() => "done!").toMatch(pattern);
  assert.equal(pattern.lastIndex, 2);
  await expect.poll(() => "done!").toContain("one");
  await expect.poll(() => ["done", "pending"]).toContain("done");
  await assert.rejects(
    expect.poll(() => ["done"], { timeout: 30 }).toContain("one"),
    BrowserTimeout,
  );
});

test("poll propagates read errors while retry repeats the whole assertion", async () => {
  const failure = Error("fixture failed");
  await assert.rejects(expect.poll(() => Promise.reject(failure)).toBe(true), failure);
  let attempts = 0;
  await retry(async () => {
    assert.equal(++attempts, 2);
  });
  assert.equal(attempts, 2);
  await assert.rejects(
    retry(
      async () => {
        throw failure;
      },
      { timeout: 0 },
    ),
    (error) => error === failure,
  );
  const start = performance.now();
  await assert.rejects(
    retry(
      async () => {
        throw failure;
      },
      { timeout: 25 },
    ),
    (error) => error === failure,
  );
  assert.ok(performance.now() - start < 90);
});
