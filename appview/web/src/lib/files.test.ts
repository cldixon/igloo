import { describe, expect, test } from "bun:test";
import { serializeManifest, type Location, type Manifest } from "@igloo/lexicon";
import {
  fileUrl,
  loadManifest,
  manifestUrl,
  usableLocations,
  type VersionTarget,
} from "./files.ts";

const DID = "did:plc:aliceaaaaaaaaaaaaaaaaaaa";
const manifest: Manifest = {
  igloo: 1,
  owner: DID,
  dataset: "usbr",
  version: 3,
  createdAt: "2026-12-23T18:12:00Z",
  files: [{ path: "2026/a b#.csv", key: "raw/a b#.csv", size: 3, sha256: "b".repeat(64) }],
};
const bytes = new Uint8Array(serializeManifest(manifest));
const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const gate: Location = { type: "gate", url: "https://data.alice.test" };
const https: Location = { type: "https", url: "https://pub.alice.test/water/" };
const target: VersionTarget = {
  did: DID,
  slug: "usbr",
  version: 3,
  manifest: { sha256, size: bytes.length },
  locations: [https, gate],
};
const serve =
  (answers: Record<string, Uint8Array<ArrayBuffer> | number>) => async (url: string) => {
    const answer = answers[new URL(url).host] ?? 404;
    return typeof answer === "number" ? new Response("", { status: answer }) : new Response(answer);
  };

describe("where files are", () => {
  test("addresses follow the spec", () => {
    const [file] = manifest.files;
    expect(manifestUrl(https, target)).toBe(
      `https://pub.alice.test/water/igloo/v1/manifests/${sha256}.json`,
    );
    expect(fileUrl(https, target, file!)).toBe("https://pub.alice.test/water/raw/a%20b%23.csv");
    expect(manifestUrl(gate, target)).toBe(
      `https://data.alice.test/igloo/v1/manifests/${DID}/usbr/sha256:${sha256}`,
    );
    expect(fileUrl(gate, target, file!)).toBe(
      `https://data.alice.test/igloo/v1/files/${DID}/usbr/sha256:${sha256}/2026/a%20b%23.csv?stream=1`,
    );
  });

  test("a record can't point a visitor's browser at their own machine", () => {
    const local: Location = { type: "gate", url: "http://127.0.0.1:9000" };
    expect(usableLocations([local, gate], "https://igloo.test/")).toEqual([gate]);
    expect(usableLocations([local, gate], "http://127.0.0.1:8080/")).toEqual([local, gate]);
  });
});

describe("the manifest", () => {
  test("comes from the first location that has the right one", async () => {
    const wrong = bytes.slice();
    wrong[wrong.length - 2]! ^= 1;
    for (const first of [500, wrong, bytes.slice(1), new Uint8Array(bytes.length + 1)]) {
      const loaded = await loadManifest(
        target,
        target.locations,
        serve({ "pub.alice.test": first, "data.alice.test": bytes }),
      );
      expect(loaded.location).toEqual(gate);
      expect(loaded.manifest.files).toHaveLength(1);
    }
  });

  test("for another dataset is refused, and the reasons are given", async () => {
    await expect(
      loadManifest({ ...target, slug: "other" }, [gate], serve({ "data.alice.test": bytes })),
    ).rejects.toThrow("data.alice.test: the file list is for another dataset");
    await expect(loadManifest(target, [])).rejects.toThrow("no location");
  });
});
