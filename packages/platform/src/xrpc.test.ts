import { describe, expect, test } from "bun:test";
import { getRecord, XrpcError } from "./xrpc.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("getRecord", () => {
  test("returns the record", async () => {
    let url = "";
    const record = { uri: "at://x/y/z", cid: "bafy", value: { a: 1 } };
    const result = await getRecord("https://pds.example.com", "did:plc:x", "a.b.c", "k", {
      fetch: async (input) => ((url = String(input)), json(record)),
    });
    expect(result).toEqual(record);
    expect(url).toBe(
      "https://pds.example.com/xrpc/com.atproto.repo.getRecord?repo=did%3Aplc%3Ax&collection=a.b.c&rkey=k",
    );
  });

  test.each(["RecordNotFound", "RepoNotFound", "RepoDeactivated", "RepoTakendown"])(
    "%s means the record is gone",
    async (error) => {
      const fetch = async () => json({ error, message: "nope" }, 400);
      expect(await getRecord("https://pds.example.com", "d", "c", "k", { fetch })).toBeNull();
    },
  );

  test("other failures throw, so the caller retries", async () => {
    const fetch = async () => json({ error: "InternalServerError" }, 500);
    await expect(
      getRecord("https://pds.example.com", "d", "c", "k", { fetch }),
    ).rejects.toBeInstanceOf(XrpcError);
  });
});

test("what another server says about a failure is kept short, and its name must look like one", async () => {
  const fail = (body: unknown) =>
    getRecord("https://pds.example.com", "d", "c", "k", { fetch: async () => json(body, 500) });
  const long = await fail({ error: "Bad", message: "x".repeat(10_000) }).catch((e) => e);
  expect(long).toBeInstanceOf(XrpcError);
  expect(long.message.length).toBeLessThan(400);
  const odd = await fail({ error: "<b>\n", message: { a: 1 } }).catch((e) => e);
  expect(odd.error).toBeUndefined();
  expect(odd.message).not.toContain("<b>");
  expect(await fail(null).catch((e) => e)).toBeInstanceOf(XrpcError);
});
