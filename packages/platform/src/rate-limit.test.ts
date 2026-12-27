import { expect, test } from "bun:test";
import { clientKey, RateLimiter } from "./rate-limit.ts";

test("allow a burst, then refill evenly", () => {
  let now = 0;
  const limiter = new RateLimiter({ max: 3, perMs: 3000 }, () => now);
  expect([1, 2, 3].map(() => limiter.take("a"))).toEqual([0, 0, 0]);
  expect(limiter.take("a")).toBe(1);
  expect(limiter.take("b")).toBe(0);
  now = 1000;
  expect(limiter.take("a")).toBe(0);
  expect(limiter.take("a")).toBeGreaterThan(0);
});

test("count an IPv6 network as one caller", () => {
  expect(clientKey("2001:db8:1:2:3:4:5:6")).toBe(clientKey("2001:db8:1:2::9"));
  expect(clientKey("2001:db8:1:2::1")).not.toBe(clientKey("2001:db8:1:3::1"));
  expect(clientKey("::ffff:1.2.3.4")).toBe("1.2.3.4");
  expect(clientKey("spoofed\nvalue")).toBe("unknown");
});
