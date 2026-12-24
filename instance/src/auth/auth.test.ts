import { expect, test } from "bun:test";
import { ApiError } from "../errors.ts";
import { clientOf } from "../request.ts";
import { Attempts } from "./attempts.ts";
import { DeviceRequests } from "./device.ts";

const MINUTE = 60_000;
const code = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as ApiError).code;
  }
  return "fine";
};

test("ten wrong tries per address, a hundred in total, for ten minutes", () => {
  let now = 0;
  const attempts = new Attempts(() => now);
  for (let i = 0; i < 10; i++) expect(attempts.take("1.1.1.1")).toBe(0);
  now = 4 * MINUTE;
  expect(attempts.take("1.1.1.1")).toBe(6 * 60);
  expect(attempts.take("2.2.2.2")).toBe(0);
  // Behind a proxy nobody named, addresses can't be told apart, so only the total counts.
  for (let i = 0; i < 89; i++) expect(attempts.take(null)).toBe(0);
  expect(attempts.take("3.3.3.3")).toBeGreaterThan(0);
  now = 10 * MINUTE + 1;
  expect(attempts.take("1.1.1.1")).toBe(0);
});

test("a right one doesn't count", () => {
  const attempts = new Attempts();
  for (let i = 0; i < 50; i++) {
    expect(attempts.take("1.1.1.1")).toBe(0);
    attempts.forgive("1.1.1.1");
  }
});

test("a device request is answered once, collected once, and expires", () => {
  let now = 0;
  const devices = new DeviceRequests(() => now);
  const start = (from = "1.1.1.1") => devices.start("igloo on laptop", "write", from);

  const allowed = start();
  expect(allowed.userCode).toMatch(/^[B-Z]{4}-[2-9]{4}$/);
  expect(devices.collect(allowed.deviceCode)).toBeNull();
  expect(devices.pending(allowed.userCode.toLowerCase().replace("-", " "))).toMatchObject({
    client: "igloo on laptop",
    scope: "write",
  });
  expect(code(() => devices.answer(allowed.userCode, true, "admin"))).toBe("InvalidRequest");
  devices.answer(allowed.userCode, true, "read");
  expect(code(() => devices.answer(allowed.userCode, true))).toBe("NotFound");
  expect(devices.collect(allowed.deviceCode)).toEqual({ name: "igloo on laptop", scope: "read" });
  expect(code(() => devices.collect(allowed.deviceCode))).toBe("Expired");

  const denied = start();
  devices.answer(denied.userCode, false);
  expect(code(() => devices.collect(denied.deviceCode))).toBe("Denied");

  const late = start();
  now += 10 * MINUTE;
  expect(code(() => devices.pending(late.userCode))).toBe("NotFound");
  expect(code(() => devices.collect(late.deviceCode))).toBe("Expired");

  for (let i = 0; i < 10; i++) start();
  expect(code(() => start())).toBe("RateLimited");
  for (let i = 0; i < 90; i++) start(`2.2.2.${i}`);
  expect(code(() => start("3.3.3.3"))).toBe("RateLimited");
});

test("the caller's address comes from the proxy's own entry, or the socket", () => {
  const headers = new Headers({ "x-real-ip": "9.9.9.9, 1.2.3.4" });
  expect(clientOf(headers, "172.17.0.1", "x-real-ip")).toBe("1.2.3.4");
  expect(clientOf(headers, "5.5.5.5", undefined)).toBe("5.5.5.5");
  expect(clientOf(headers, "172.17.0.1", undefined)).toBeNull();
  expect(clientOf(new Headers(), "5.5.5.5", "x-real-ip")).toBeNull();
});
