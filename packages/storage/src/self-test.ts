import { ReadOnlyError, StorageError } from "./errors.ts";
import type { ObjectStore } from "./objects.ts";

export type SelfTestCheck = {
  name:
    | "put"
    | "head"
    | "ranged-get"
    | "signed-get"
    | "signature-covers-key"
    | "unsigned-get-refused"
    | "delete"
    | "write-refused";
  status: "pass" | "fail" | "skip";
  /** Why it failed or was skipped. Safe to show and log. */
  detail?: string;
};

export type SelfTestOptions = {
  /** An object to read on a read-only connection, where the test can't make its own. */
  existingKey?: string;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
};

/**
 * Check a connection end to end: write, read and delete a file, read part of
 * one, and refuse a stranger. Leaves nothing behind. Never throws; every
 * check is in the answer. "write-refused" is only there for read-only
 * connections, and confirms that igloo refuses. It doesn't try the bucket key
 * itself, because if that could write, the attempt would leave a file.
 */
export async function selfTest(
  store: ObjectStore,
  { existingKey, fetch: doFetch = fetch }: SelfTestOptions = {},
): Promise<SelfTestCheck[]> {
  const { readOnly, publicUrl } = store.connection;
  const checks: SelfTestCheck[] = [];
  const check = async (name: SelfTestCheck["name"], run: () => Promise<string | void>) => {
    try {
      const problem = await run();
      checks.push(problem ? { name, status: "fail", detail: problem } : { name, status: "pass" });
    } catch (error) {
      checks.push({ name, status: "fail", detail: describe(error) });
    }
    return checks.at(-1)!.status === "pass";
  };
  const skip = (detail: string, ...names: SelfTestCheck["name"][]) =>
    checks.push(...names.map((name) => ({ name, status: "skip" as const, detail })));
  const request = (url: string, init?: RequestInit) =>
    doFetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(15_000) });

  const id = crypto.randomUUID();
  const written = `igloo/v1/self-test/${id}/file`;
  const neighbour = `igloo/v1/self-test/${id}/other`;
  const content = new TextEncoder().encode(`igloo self-test ${id}`);

  let key: string | undefined;
  if (readOnly) {
    skip("this connection is read-only", "put");
    key = existingKey;
  } else {
    const ok = await check("put", async () => {
      await store.put(written, content, { contentType: "text/plain" });
      await store.put(neighbour, content, { contentType: "text/plain" });
    });
    if (ok) key = written;
  }

  if (key === undefined) {
    skip(
      readOnly ? "no existing file was named to read" : "there is no test file to read",
      "head",
      "ranged-get",
      "signed-get",
      "signature-covers-key",
      "unsigned-get-refused",
    );
  } else {
    await readChecks(key, readOnly ? `${key}.self-test` : neighbour);
  }

  if (readOnly) {
    skip("this connection is read-only", "delete");
    await check("write-refused", async () => {
      for (const write of [() => store.put(written, content), () => store.delete(written)]) {
        const refused = await write().then(
          () => false,
          (error) => error instanceof ReadOnlyError,
        );
        if (!refused) return "a write was not refused";
      }
    });
  } else {
    await check("delete", async () => {
      await Promise.all([store.delete(written), store.delete(neighbour)]);
      if (await store.exists(written)) return "the file is still there after deleting it";
    });
  }
  return checks;

  async function readChecks(key: string, otherKey: string) {
    let size = 0;
    await check("head", async () => {
      size = (await store.head(key)).size;
      if (!readOnly && size !== content.length) return "the size is not what was written";
    });
    if (size < 2) {
      skip("needs a file of at least 2 bytes", "ranged-get");
    } else {
      await check("ranged-get", async () => {
        const part = await (await store.get(key, { range: { offset: 1, length: 1 } })).bytes();
        if (part.length !== 1) return "the bucket did not return just the part asked for";
        if (!readOnly && part[0] !== content[1]) return "the bucket returned the wrong part";
      });
    }

    let signed: URL | undefined;
    await check("signed-get", async () => {
      signed = new URL(await store.signGet(key, { expiresIn: 60 }));
      const res = await request(signed.href);
      const body = readOnly ? undefined : await res.text();
      if (readOnly) await res.body?.cancel();
      if (res.status !== 200) return `a signed link answered ${res.status}`;
      if (!readOnly && body !== new TextDecoder().decode(content)) {
        return "a signed link returned the wrong content";
      }
    });

    if (!signed) {
      skip("no link could be signed", "signature-covers-key", "unsigned-get-refused");
      return;
    }
    const link = signed;
    await check("signature-covers-key", async () => {
      // The real path for the other key, with the first key's signature.
      const swapped = new URL(await store.signGet(otherKey, { expiresIn: 60 }));
      swapped.search = link.search;
      return expectRefused(await request(swapped.href), "a link for one file, changed to another,");
    });
    if (publicUrl) {
      skip("this bucket is public", "unsigned-get-refused");
    } else {
      await check("unsigned-get-refused", async () => {
        const unsigned = new URL(link);
        unsigned.search = "";
        return expectRefused(await request(unsigned.href), "a request with no signature");
      });
    }
  }
}

async function expectRefused(res: Response, what: string): Promise<string | void> {
  await res.body?.cancel();
  if (res.status < 400 || res.status >= 500) return `${what} answered ${res.status}, not a refusal`;
}

/** Only our own messages: fetch errors can quote the signed URL. */
function describe(error: unknown): string {
  if (error instanceof StorageError) return error.message;
  const name = error instanceof Error ? error.name : "";
  return name === "TimeoutError"
    ? "the bucket took too long to answer"
    : "couldn't reach the bucket";
}
