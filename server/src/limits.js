export class HttpError extends Error {
  constructor(message, { status = 500, code = null, details = null } = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function abortError() {
  const error = new Error("Generation request aborted");
  error.name = "AbortError";
  error.status = 499;
  return error;
}

export class GenerationLimiter {
  constructor({ maxActive, maxQueue, maxPerUser }) {
    this.maxActive = maxActive;
    this.maxQueue = maxQueue;
    this.maxPerUser = maxPerUser;
    this.active = 0;
    this.queue = [];
    this.userCounts = new Map();
  }

  userCount(userId) {
    return this.userCounts.get(userId) || 0;
  }

  changeUserCount(userId, delta) {
    const next = this.userCount(userId) + delta;
    if (next > 0) this.userCounts.set(userId, next);
    else this.userCounts.delete(userId);
  }

  async acquire(userId, signal) {
    if (signal?.aborted) throw abortError();
    if (this.userCount(userId) >= this.maxPerUser) {
      throw new HttpError("Too many generation requests for this account", {
        status: 429,
        code: "GENERATION_USER_LIMIT",
      });
    }

    this.changeUserCount(userId, 1);
    if (this.active < this.maxActive) {
      this.active += 1;
      return;
    }
    if (this.queue.length >= this.maxQueue) {
      this.changeUserCount(userId, -1);
      throw new HttpError("Generation queue is full", {
        status: 429,
        code: "GENERATION_QUEUE_FULL",
      });
    }

    await new Promise((resolve, reject) => {
      const entry = { userId, signal, resolve, reject, onAbort: null };
      entry.onAbort = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) this.queue.splice(index, 1);
        this.changeUserCount(userId, -1);
        reject(abortError());
      };
      signal?.addEventListener("abort", entry.onAbort, { once: true });
      this.queue.push(entry);
    });
  }

  release(userId) {
    this.active = Math.max(0, this.active - 1);
    this.changeUserCount(userId, -1);

    while (this.queue.length) {
      const entry = this.queue.shift();
      entry.signal?.removeEventListener("abort", entry.onAbort);
      if (entry.signal?.aborted) {
        this.changeUserCount(entry.userId, -1);
        entry.reject(abortError());
        continue;
      }
      this.active += 1;
      entry.resolve();
      break;
    }
  }
}

export class FixedWindowRateLimiter {
  constructor({ windowMs, now = () => Date.now(), maxEntries = 10000 }) {
    this.windowMs = windowMs;
    this.now = now;
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  consumeMany(limits) {
    const now = this.now();
    const checks = limits.map(({ key, limit }) => {
      const previous = this.entries.get(key);
      const entry = !previous || previous.resetAt <= now
        ? { count: 0, resetAt: now + this.windowMs }
        : previous;
      return { key, limit, entry };
    });
    const blocked = checks.find(({ limit, entry }) => entry.count >= limit);
    if (blocked) {
      return { allowed: false, retryAfterMs: Math.max(1, blocked.entry.resetAt - now) };
    }

    for (const { key, entry } of checks) {
      entry.count += 1;
      this.entries.set(key, entry);
    }
    if (this.entries.size > this.maxEntries) this.prune(now);
    return { allowed: true, retryAfterMs: 0 };
  }

  prune(now = this.now()) {
    for (const [key, entry] of this.entries) {
      if (entry.resetAt <= now) this.entries.delete(key);
    }
  }
}
