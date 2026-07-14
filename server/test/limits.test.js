import test from "node:test";
import assert from "node:assert/strict";
import { FixedWindowRateLimiter, GenerationLimiter } from "../src/limits.js";

test("generation limiter enforces per-user concurrency", async () => {
  const limiter = new GenerationLimiter({ maxActive: 2, maxQueue: 2, maxPerUser: 1 });
  await limiter.acquire("user-a");
  await assert.rejects(limiter.acquire("user-a"), (error) => error.status === 429 && error.code === "GENERATION_USER_LIMIT");
  limiter.release("user-a");
  assert.equal(limiter.active, 0);
});

test("generation limiter bounds the queue and promotes the next request", async () => {
  const limiter = new GenerationLimiter({ maxActive: 1, maxQueue: 1, maxPerUser: 1 });
  await limiter.acquire("user-a");
  const queued = limiter.acquire("user-b");
  assert.equal(limiter.queue.length, 1);
  await assert.rejects(limiter.acquire("user-c"), (error) => error.status === 429 && error.code === "GENERATION_QUEUE_FULL");
  limiter.release("user-a");
  await queued;
  assert.equal(limiter.active, 1);
  limiter.release("user-b");
  assert.equal(limiter.active, 0);
});

test("aborted queued requests are removed without leaking user counts", async () => {
  const limiter = new GenerationLimiter({ maxActive: 1, maxQueue: 2, maxPerUser: 1 });
  const controller = new AbortController();
  await limiter.acquire("user-a");
  const queued = limiter.acquire("user-b", controller.signal);
  controller.abort();
  await assert.rejects(queued, (error) => error.name === "AbortError");
  assert.equal(limiter.queue.length, 0);
  assert.equal(limiter.userCount("user-b"), 0);
  limiter.release("user-a");
});

test("fixed-window limiter checks all keys atomically", () => {
  let now = 1000;
  const limiter = new FixedWindowRateLimiter({ windowMs: 60_000, now: () => now });
  assert.equal(limiter.consumeMany([{ key: "user:a", limit: 1 }, { key: "ip:x", limit: 2 }]).allowed, true);
  const blocked = limiter.consumeMany([{ key: "user:a", limit: 1 }, { key: "ip:x", limit: 2 }]);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterMs, 60_000);
  now += 60_001;
  assert.equal(limiter.consumeMany([{ key: "user:a", limit: 1 }, { key: "ip:x", limit: 2 }]).allowed, true);
});
