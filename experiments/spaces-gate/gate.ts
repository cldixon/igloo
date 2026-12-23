/**
 * A minimal gate: it turns proof that someone may read a Space into short
 * signed links for the files of one dataset.
 *
 * Rules it keeps:
 * - it holds one connection per Space, and accepts permission only from the
 *   owner of that Space
 * - it serves only files named in the published manifest, after checking the
 *   manifest against its published hash
 * - it never lists files, and gives one answer for every refusal
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { P256Keypair } from "@atproto/crypto";
import { verifyCredentialSig, verifySpaceToken } from "@atproto/space";

/** One dataset the gate may serve: whose it is, and where its files are. */
export interface Connection {
  owner: string;
  space: string;
  s3: S3Client;
  bucket: string;
  /** Key of the manifest. Its files sit beside it. */
  manifestKey: string;
  manifestSha256: string;
}

export interface Manifest {
  files: { path: string; key: string; size: number; sha256: string }[];
}

export interface GateOptions {
  connections: Connection[];
  /** Current signing key and PDS of a DID. */
  resolve(did: string, forceRefresh: boolean): Promise<{ signingKey: string; pds: string }>;
  linkSeconds?: number;
}

/** Why a request was refused. Kept in the gate's log, never sent to the caller. */
class Refused extends Error {}

export class Gate {
  readonly refusals: string[] = [];
  readonly readers: string[] = [];
  did = "";
  url = "";
  #server?: Server;
  #options: GateOptions;

  constructor(options: GateOptions) {
    this.#options = options;
  }

  async start() {
    this.#server = createServer((req, res) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(body));
      };
      this.#handle(req).then(
        (body) => send(200, body),
        (err: Error) => {
          this.refusals.push(err.message);
          // The same answer whether the dataset, the file or the permission is
          // missing, so a refusal says nothing about what exists.
          send(404, { error: "NotFound" });
        },
      );
    });
    await new Promise<void>((done) => this.#server!.listen(0, "127.0.0.1", done));
    const { port } = this.#server.address() as { port: number };
    this.url = `http://127.0.0.1:${port}`;
    this.did = `did:web:127.0.0.1%3A${port}`;
  }

  async stop() {
    this.#server?.closeAllConnections();
    await new Promise((done) => this.#server?.close(done));
  }

  async #handle(req: IncomingMessage) {
    const { space, path, delegationToken } = await readJson(req);
    const connection = this.#options.connections.find((c) => c.space === space);
    if (!connection) throw new Refused("no connection for this space");

    if (req.url === "/links/credential") {
      await this.#checkCredential(req, connection);
    } else if (req.url === "/links/delegation") {
      this.readers.push(await this.#checkDelegation(delegationToken, connection));
    } else {
      throw new Refused("unknown route");
    }
    return this.#link(connection, path);
  }

  /**
   * Option 1: the reader already holds a Space credential. The gate checks it
   * without contacting anyone, so it stays good until it expires.
   */
  async #checkCredential(req: IncomingMessage, connection: Connection) {
    const [scheme, token] = (req.headers.authorization ?? "").split(" ");
    if (scheme?.toLowerCase() !== "atproto-space-credential" || !token) {
      throw new Refused("no space credential");
    }
    const { payload } = await verifySpaceToken("credential", token, {
      sub: connection.space,
      getSigningKey: async (iss, forceRefresh) => {
        // Only the owner of this connection can grant access to it.
        if (iss !== connection.owner) throw new Refused("credential from another owner");
        return (await this.#options.resolve(iss, forceRefresh)).signingKey;
      },
    });
    // The signature covers the credential and its audience, not the URL or the
    // time. Without this check a request seen by a PDS would work here too.
    if (req.headers["atproto-space-audience"] !== this.did) {
      throw new Refused("request made for another service");
    }
    await verifyCredentialSig(req.headers, payload.cnf.kid);
  }

  /**
   * Option 2: the reader sends a one-time delegation token, and the gate asks
   * the owner's PDS about it now. Removal then applies to the next request, and
   * the gate learns who is reading.
   */
  async #checkDelegation(token: unknown, connection: Connection): Promise<string> {
    if (typeof token !== "string") throw new Refused("no delegation token");
    const { pds } = await this.#options.resolve(connection.owner, false);
    const key = await P256Keypair.create();
    const res = await fetch(`${pds}/xrpc/com.atproto.space.authorizeSpaceSync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: connection.space,
        credentialKey: key.did(),
        delegationToken: token,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Refused(`owner's PDS said no: ${((await res.json()) as any).error}`);
    // The PDS has verified the token, so its issuer is the reader. The
    // credential it returned is dropped here; the gate has no use for it.
    return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).iss;
  }

  async #link(connection: Connection, path: unknown) {
    const { s3, bucket, manifestKey, manifestSha256 } = connection;
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: manifestKey }));
    const bytes = await object.Body!.transformToByteArray();
    if (sha256(bytes) !== manifestSha256) throw new Refused("manifest does not match its record");
    const manifest = JSON.parse(Buffer.from(bytes).toString()) as Manifest;
    const file = manifest.files.find((f) => f.path === path);
    if (!file) throw new Refused("not in the manifest");
    const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: file.key }), {
      expiresIn: this.#options.linkSeconds ?? 300,
    });
    return { url, size: file.size, sha256: file.sha256 };
  }
}

export const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) throw new Refused("request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
