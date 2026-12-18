import { expect, test } from "vite-plus/test";
import { createRateLimiter } from "../src/rate-limit.ts";

/** A limiter on a clock the test moves by hand. */
function limiterAt(limit: number, windowMs: number) {
  let time = 1_000_000;
  const limiter = createRateLimiter({ limit, windowMs, now: () => time });
  return { limiter, advance: (ms: number) => (time += ms) };
}

test("a key gets `limit` requests per window, then is refused (AGT-4)", () => {
  const { limiter } = limiterAt(3, 60_000);
  expect([1, 2, 3].map(() => limiter.allow("a"))).toEqual([true, true, true]);
  expect(limiter.allow("a")).toBe(false);
  // Refusals do not reopen the window: still refused on the next try.
  expect(limiter.allow("a")).toBe(false);
});

test("each key has its own budget", () => {
  const { limiter } = limiterAt(1, 60_000);
  expect(limiter.allow("a")).toBe(true);
  expect(limiter.allow("a")).toBe(false);
  // A noisy caller does not spend anyone else's requests.
  expect(limiter.allow("b")).toBe(true);
});

test("the budget returns once the window has passed", () => {
  const { limiter, advance } = limiterAt(2, 60_000);
  limiter.allow("a");
  limiter.allow("a");
  expect(limiter.allow("a")).toBe(false);
  advance(59_999);
  expect(limiter.allow("a")).toBe(false);
  advance(1);
  expect(limiter.allow("a")).toBe(true);
  expect(limiter.allow("a")).toBe(true);
  expect(limiter.allow("a")).toBe(false);
});

test("a sweep forgets expired keys without touching live ones", () => {
  const { limiter, advance } = limiterAt(1, 60_000);
  limiter.allow("old");
  advance(30_000);
  limiter.allow("live");
  expect(limiter.allow("live")).toBe(false);
  // 60 s after the start: the sweep runs. "old" has expired; "live" is 30 s
  // into its window and must still be over its limit afterwards.
  advance(30_000);
  expect(limiter.allow("old")).toBe(true);
  expect(limiter.allow("live")).toBe(false);
});

test("many distinct keys do not accumulate past their window", () => {
  // Behavioural proxy for "the map is bounded": after every key has expired
  // and a sweep has run, each one starts from a full budget again.
  const { limiter, advance } = limiterAt(1, 1_000);
  for (let i = 0; i < 5_000; i++) limiter.allow(`client-${i}`);
  advance(1_000);
  for (let i = 0; i < 5_000; i++) expect(limiter.allow(`client-${i}`)).toBe(true);
});
