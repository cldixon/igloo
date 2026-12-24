import { expect, test } from "bun:test";
import { isPrivateAddress, isPrivateHost } from "./net.ts";

test("private addresses and hosts", () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "172.17.0.1", "192.168.1.9", "::1", "fd00::1"]) {
    expect(isPrivateAddress(address)).toBe(true);
    expect(isPrivateHost(address)).toBe(true);
  }
  for (const address of ["1.1.1.1", "172.32.0.1", "2606:4700::1", "::ffff:8.8.8.8"]) {
    expect(isPrivateAddress(address)).toBe(false);
  }
  for (const host of ["localhost", "minio", "[::1]", "minio.railway.internal", "nas.local"]) {
    expect(isPrivateHost(host)).toBe(true);
  }
  expect(isPrivateHost("abc.r2.cloudflarestorage.com")).toBe(false);
});
