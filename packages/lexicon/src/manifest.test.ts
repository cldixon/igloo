import { describe, expect, test } from "bun:test";
import { createHash } from "crypto";
import { readFileSync } from "fs";
import invalid from "../../../spec/fixtures/manifest.invalid.json";
import lenient from "../../../spec/fixtures/manifest.lenient.json";
import serialize from "../../../spec/fixtures/manifest.serialize.json";
import records from "../../../spec/fixtures/records.json";
import {
  blobKey,
  compareUtf8,
  fileUrl,
  manifestKey,
  manifestSha256,
  manifestUrl,
  outboardKey,
  outboardSize,
  parseManifest,
  serializeManifest,
  summarizeVersion,
  usableOutboard,
  validateManifest,
  type Manifest,
} from "./manifest.ts";

const fixtures = new URL("../../../spec/fixtures/", import.meta.url);
const bytes = new Uint8Array(readFileSync(new URL("manifest.valid.json", fixtures)));
const readme = readFileSync(new URL("README.md", fixtures), "utf8");
const sha256 = /`manifest\.valid\.json`.*?sha256 is `([0-9a-f]{64})`/.exec(readme)![1]!;

function parsed(): Manifest {
  const result = parseManifest(bytes);
  if (!result.ok) throw new Error(result.errors.join());
  return result.value;
}

describe("the valid manifest", () => {
  test("has the hash in the fixtures README", async () => {
    expect(await manifestSha256(bytes)).toBe(sha256);
    expect(bytes.length).toBe(426);
  });

  test("is what serializeManifest writes", () => {
    expect(serializeManifest(parsed())).toEqual(bytes);
  });

  test("describes data/flows.csv", () => {
    const [file] = parsed().files;
    const data = readFileSync(new URL("data/flows.csv", fixtures));
    expect(file!.size).toBe(data.length);
    expect(file!.sha256).toBe(createHash("sha256").update(data).digest("hex"));
    expect(file!.key).toBe(blobKey(file!.sha256));
  });

  test("summarizes to its version record", () => {
    expect(records.version.valid[0]).toMatchObject(summarizeVersion(parsed()));
  });
});

test.each(invalid.map(({ why, manifest }) => [why, manifest] as const))("rejects: %s", (_, m) => {
  expect(validateManifest(m).ok).toBe(false);
  expect(parseManifest(new TextEncoder().encode(JSON.stringify(m))).ok).toBe(false);
});

test.each(lenient.map((c) => [c.why, c] as const))("accepts: %s", (_, c) => {
  const result = validateManifest(c.manifest);
  if (!result.ok) throw new Error(result.errors.join());
  const [file] = result.value.files;
  expect(usableOutboard(file!)).toEqual(
    c.usableOutboard ? { ...file!.outboard!, blake3: file!.blake3! } : null,
  );
});

test("outboardSize", () => {
  const sizes = [0, 1, 65_536, 65_537, 131_072, 131_073].map(outboardSize);
  expect(sizes).toEqual([0, 0, 0, 64, 64, 128]);
});

describe.each(serialize.map((c) => [c.why, c] as const))("writes: %s", (_, expected) => {
  const manifest = expected.manifest as Manifest;
  const written = serializeManifest(manifest);

  test("exact bytes", async () => {
    expect(new TextDecoder().decode(written)).toBe(expected.json);
    expect(written.length).toBe(expected.size);
    expect(await manifestSha256(written)).toBe(expected.sha256);
  });

  test("summary", () => {
    const result = parseManifest(written);
    expect(result.ok && summarizeVersion(result.value)).toEqual(expected.summary as never);
  });
});

describe("limits and malformed input", () => {
  const change = (file: object) => {
    const manifest = parsed();
    return validateManifest({ ...manifest, files: [{ ...manifest.files[0], ...file }] });
  };

  test("keys follow the path rules, so they can't leave the root", () => {
    for (const key of ["../other", "/abs", "a//b", "a\\b"]) {
      const result = change({ key });
      expect(!result.ok && result.errors[0]).toStartWith("files.0.key:");
    }
  });

  test("2000 columns at most", () => {
    const schema = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `c${i}`, type: "BIGINT" }));
    expect(change({ schema: schema(2000) }).ok).toBe(true);
    expect(change({ schema: schema(2001) }).ok).toBe(false);
    const wide = change({ schema: schema(2000) });
    expect(wide.ok && summarizeVersion(wide.value).columns).toEqual(schema(200));
  });

  test("a summary keeps 16 formats, so its record stays valid", () => {
    const manifest = parsed();
    const files = Array.from({ length: 17 }, (_, i) => ({
      ...manifest.files[0]!,
      format: `f${i}`,
    }));
    expect(summarizeVersion({ ...manifest, files }).formats).toHaveLength(16);
  });

  test("100,000 files at most", () => {
    const manifest = parsed();
    const files = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        ...manifest.files[0]!,
        path: String(i).padStart(6, "0"),
      }));
    expect(validateManifest({ ...manifest, files: files(100_000) }).ok).toBe(true);
    expect(validateManifest({ ...manifest, files: files(100_001) }).ok).toBe(false);
  });

  test("a byte order mark, bad UTF-8, truncated JSON and huge input are refused", () => {
    expect(parseManifest(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes])).ok).toBe(false);
    expect(parseManifest(new Uint8Array([0x22, 0xff, 0x22])).ok).toBe(false);
    expect(parseManifest(bytes.slice(0, -1)).ok).toBe(false);
    expect(parseManifest(new Uint8Array(64 * 1024 * 1024 + 1)).ok).toBe(false);
  });

  test("half a surrogate pair is refused", () => {
    expect(change({ path: "a\ud800" }).ok).toBe(false);
    expect(change({ schema: [{ name: "\udc00", type: "BIGINT" }] }).ok).toBe(false);
  });

  test("an invalid manifest is never written", () => {
    const manifest = parsed();
    const twice = { ...manifest, files: [manifest.files[0]!, manifest.files[0]!] };
    expect(() => serializeManifest(twice)).toThrow("duplicate path");
  });
});

test("compareUtf8 agrees with comparing bytes", () => {
  const strings = ["", "a", "ab", "b", "é", "\uFF5E", "\uE000", "🧊", "🧊a", "𐀀", "\uD7FF", "Z"];
  for (const a of strings) {
    for (const b of strings) {
      expect(Math.sign(compareUtf8(a, b))).toBe(Buffer.compare(Buffer.from(a), Buffer.from(b)));
    }
  }
});

test("keys and URLs", () => {
  const hash = "9f2c".padEnd(64, "0");
  expect(manifestKey(hash)).toBe(`igloo/v1/manifests/${hash}.json`);
  expect(blobKey(hash)).toBe(`igloo/v1/blobs/9f/${hash}`);
  expect(outboardKey(hash)).toBe(`igloo/v1/outboards/${hash}.obao`);

  const root = { type: "https", url: "https://pub.example.com/water" } as const;
  expect(manifestUrl(root, hash)).toBe(`${root.url}/igloo/v1/manifests/${hash}.json`);
  expect(fileUrl({ ...root, url: `${root.url}/` }, { key: "d=1/é (1)?#%.csv" })).toBe(
    `${root.url}/d%3D1/%C3%A9%20%281%29%3F%23%25.csv`,
  );
});
