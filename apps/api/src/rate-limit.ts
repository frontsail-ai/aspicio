// Per-client rate limiting for a runtime with no shared limiter service
// (AGT-4). State lives in the function instance's memory, so the limit is
// counted per instance: with N instances warm, one client can reach N times
// the stated rate. The platform's own throttle in front of the API caps the
// total. Good enough to keep one noisy caller from starving the rest, and it
// costs nothing to run.

export interface RateLimiter {
  /** Count one request for `key`; false once the key is over its limit. */
  allow(key: string): boolean;
}

export interface RateLimitOptions {
  /** Requests allowed per key in each window. */
  limit: number;
  windowMs: number;
  /** Injected so tests own the clock. */
  now?: () => number;
}

/**
 * A fixed-window counter per key. Each key's window starts at its first
 * request and lasts `windowMs`; the request after that starts a fresh one.
 *
 * Expired keys are swept once per window, so the map holds at most the keys
 * seen in the last two windows — it cannot grow without bound however many
 * distinct clients pass through.
 */
export function createRateLimiter({
  limit,
  windowMs,
  now = Date.now,
}: RateLimitOptions): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  let lastSweep = now();

  return {
    allow(key) {
      const time = now();
      if (time - lastSweep >= windowMs) {
        for (const [seen, window] of windows)
          if (time - window.start >= windowMs) windows.delete(seen);
        lastSweep = time;
      }
      const window = windows.get(key);
      if (!window || time - window.start >= windowMs) {
        windows.set(key, { start: time, count: 1 });
        return true;
      }
      window.count += 1;
      return window.count <= limit;
    },
  };
}
