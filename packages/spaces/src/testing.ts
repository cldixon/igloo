/**
 * A local network of two real PDSes, for tests: the owner on one server and
 * the readers on the other.
 *
 * The PDS needs Node, so it runs in a `node` process of its own and tests talk
 * to it over HTTP. That lets tests run under Bun (or anything else).
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { kemKeyOf } from "./reader.ts";
import { passwordFetch, pdsCall, type PdsCall } from "./xrpc.ts";

export type NetworkAccount = {
  did: string;
  handle: string;
  pds: string;
  password: string;
  /** A signed-in session's token, good for two hours. */
  accessJwt: string;
  refreshJwt: string;
};

/** What `scripts/dev-network.ts` prints. */
export type NetworkInfo = {
  /** Resolves DIDs, in place of https://plc.directory. */
  plcUrl: string;
  /** Either PDS resolves every handle here, with `com.atproto.identity.resolveHandle`. */
  handleResolver: string;
  /** New accounts on a PDS need a handle in its domain. */
  pdses: [NetworkPds, NetworkPds];
  accounts: { owner: NetworkAccount; member: NetworkAccount; stranger: NetworkAccount };
};
export type NetworkPds = { url: string; handleDomain: string };

/** An account, with a way to call its PDS signed in. */
export type TestAccount = NetworkAccount & { call: PdsCall };

export type ResolvedDid = {
  did: string;
  handle?: string;
  pds: string;
  /** did:key of `#atproto`, which signs the account's tokens and repo. */
  signingKey: string;
  /** did:key of `#atproto_kem`, needed to read the account's Space records as a member. */
  kemKey?: string;
};

export type TestNetwork = Omit<NetworkInfo, "accounts"> & {
  /** maya.test, on the first PDS. */
  owner: TestAccount;
  /** sam.test2, on the second PDS. A member of nothing until a test adds them. */
  member: TestAccount;
  /** lee.test2, on the second PDS. */
  stranger: TestAccount;
  /** Create another account. `name` is the handle without its domain. */
  createAccount(name: string, pds?: NetworkPds): Promise<TestAccount>;
  resolveDid(did: string): Promise<ResolvedDid>;
  resolveHandle(handle: string): Promise<string>;
  stop(): Promise<void>;
};

const SCRIPT = fileURLToPath(new URL("../scripts/dev-network.ts", import.meta.url));

/** Start the network. Takes a few seconds. `IGLOO_TEST_NODE` picks another `node` binary. */
export async function startTestNetwork(): Promise<TestNetwork> {
  const child = spawn(process.env.IGLOO_TEST_NODE ?? "node", [SCRIPT, "--stop-with-stdin"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = new Promise<void>((done) => child.once("close", () => done()));
  const stop = async () => {
    child.stdin.end();
    const force = setTimeout(() => child.kill("SIGKILL"), 8000);
    await exited;
    clearTimeout(force);
  };

  let info: NetworkInfo;
  try {
    info = await new Promise<NetworkInfo>((resolve, reject) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => reject(new Error("The test network took over 60 s")), 60_000);
      const fail = (error: Error) => {
        clearTimeout(timer);
        reject(error);
      };
      child.once("error", (cause) =>
        fail(new Error("The test network needs `node` 22.22.3 or newer on PATH", { cause })),
      );
      child.once("close", (code) =>
        fail(new Error(`The test network exited (${code}):\n${err.slice(-4000)}`)),
      );
      child.stderr.on("data", (chunk) => (err = (err + chunk).slice(-8000)));
      child.stdout.on("data", (chunk) => {
        out += chunk;
        const end = out.indexOf("\n");
        if (end < 0) return;
        clearTimeout(timer);
        try {
          resolve(JSON.parse(out.slice(0, end)));
        } catch {
          fail(new Error(`The test network printed something unexpected: ${out.slice(0, 500)}`));
        }
        out = "";
      });
    });
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }

  const { accounts, ...urls } = info;
  return {
    ...urls,
    owner: signedIn(accounts.owner),
    member: signedIn(accounts.member),
    stranger: signedIn(accounts.stranger),
    async createAccount(name, pds = info.pdses[0]) {
      const handle = `${name}${pds.handleDomain}`;
      const password = accounts.owner.password;
      const session = await json(`${pds.url}/xrpc/com.atproto.server.createAccount`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ handle, email: `${handle}@example.com`, password }),
      });
      const { did, accessJwt, refreshJwt } = session;
      return signedIn({ did, handle, pds: pds.url, password, accessJwt, refreshJwt });
    },
    resolveDid: (did) => resolveDid(info.plcUrl, did),
    async resolveHandle(handle) {
      const query = new URLSearchParams({ handle });
      return (await json(`${info.handleResolver}/xrpc/com.atproto.identity.resolveHandle?${query}`))
        .did;
    },
    stop,
  };
}

function signedIn(account: NetworkAccount): TestAccount {
  return { ...account, call: pdsCall(passwordFetch(account.pds, account.accessJwt)) };
}

/**
 * Do what a person does in the browser during OAuth sign-in: open the page at
 * `authorizeUrl` (which an OAuth client's `authorize()` returns), sign in, and
 * approve everything it asks for. Returns the URL the browser is then sent to:
 * the client's callback, with a code, or with an error.
 */
export async function approveSignIn(
  authorizeUrl: string | URL,
  account: Pick<NetworkAccount, "did" | "handle" | "password">,
): Promise<URL> {
  const page = new URL(authorizeUrl);
  const cookies = new Map<string, string>();
  const send = async (url: URL, headers: Record<string, string>, body?: unknown) => {
    const res = await fetch(url, {
      method: body ? "POST" : "GET",
      redirect: "manual",
      headers: {
        ...headers,
        cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const cookie of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
      cookies.set(name!, value!);
    }
    return res;
  };
  const open = (url: URL, referer?: string) =>
    send(url, {
      ...(referer ? { referer } : {}),
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
      "sec-fetch-site": "same-origin",
    });
  const submit = async (action: string, body: unknown) => {
    const res = await send(
      new URL(`/@atproto/oauth-provider/~api/${action}`, page),
      {
        "content-type": "application/json",
        "sec-fetch-mode": "same-origin",
        "sec-fetch-site": "same-origin",
        origin: page.origin,
        referer: page.href,
        "x-csrf-token": cookies.get("csrf-token") ?? "",
      },
      body,
    );
    if (!res.ok) throw new Error(`Sign-in page, ${action}: ${res.status} ${await res.text()}`);
    return (await res.json()) as { url: string };
  };

  const opened = await open(page);
  const location = opened.headers.get("location");
  if (location) return new URL(location); // Refused before asking the person anything.
  if (!opened.ok) throw new Error(`Sign-in page: ${opened.status} ${await opened.text()}`);
  await submit("sign-in", {
    locale: "en",
    identifier: account.handle,
    password: account.password,
    remember: true,
  });
  const { url } = await submit("consent", { did: account.did });
  const done = await open(new URL(url), page.href);
  const callback = done.headers.get("location");
  if (!callback) throw new Error(`Sign-in page: ${done.status} ${await done.text()}`);
  return new URL(callback);
}

async function resolveDid(plcUrl: string, did: string): Promise<ResolvedDid> {
  const document = await json(`${plcUrl}/${did}`);
  const signing = document.verificationMethod.find((m: { id: string }) =>
    m.id.endsWith("#atproto"),
  );
  const service = document.service.find((s: { id: string }) => s.id.endsWith("#atproto_pds"));
  return {
    did,
    handle: document.alsoKnownAs?.[0]?.replace("at://", ""),
    pds: service.serviceEndpoint,
    signingKey: `did:key:${signing.publicKeyMultibase}`,
    kemKey: kemKeyOf(document),
  };
}

async function json(url: string, init?: RequestInit): Promise<any> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}
