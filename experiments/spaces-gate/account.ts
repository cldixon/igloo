/** An account on a local PDS, and the Space calls its client makes. */
import { P256Keypair } from "@atproto/crypto";
import {
  createSpaceSigHeaders,
  encapsulate,
  formatMacRequest,
  parseSpaceToken,
  RECORD_MAC_PROFILE,
} from "@atproto/space";

export interface Credential {
  token: string;
  key: P256Keypair;
  expiresAt: number;
}

export class XrpcFailure extends Error {
  status: number;
  code: string;
  constructor(method: string, status: number, body: { error?: string; message?: string }) {
    super(`${method}: ${status} ${body.error} ${body.message}`);
    this.status = status;
    this.code = body.error ?? "";
  }
}

export async function xrpc(
  pds: string,
  method: string,
  options: {
    query?: Record<string, string>;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<any> {
  const query = options.query ? `?${new URLSearchParams(options.query)}` : "";
  const res = await fetch(`${pds}/xrpc/${method}${query}`, {
    method: options.body ? "POST" : "GET",
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) throw new XrpcFailure(method, res.status, body);
  return body;
}

export class Account {
  did: string;
  handle: string;
  pds: string;
  #jwt: string;

  private constructor(pds: string, session: { did: string; handle: string; accessJwt: string }) {
    this.pds = pds;
    this.did = session.did;
    this.handle = session.handle;
    this.#jwt = session.accessJwt;
  }

  static async create(pds: string, handle: string) {
    const session = await xrpc(pds, "com.atproto.server.createAccount", {
      body: { handle, email: `${handle}@example.com`, password: "local-only-password" },
    });
    return new Account(pds, session);
  }

  /** Call this account's own PDS, signed in. */
  call(method: string, options: { query?: Record<string, string>; body?: unknown } = {}) {
    return xrpc(this.pds, method, {
      ...options,
      headers: { authorization: `Bearer ${this.#jwt}` },
    });
  }

  delegationToken(space: string): Promise<string> {
    return this.call("com.atproto.space.getDelegationToken", { query: { space } }).then(
      (r) => r.token,
    );
  }

  /** Exchange a delegation token for a credential, at the Space owner's PDS. */
  async credential(space: string, ownerPds: string): Promise<Credential> {
    const key = await P256Keypair.create();
    const { credential } = await xrpc(ownerPds, "com.atproto.space.authorizeSpaceSync", {
      body: { space, credentialKey: key.did(), delegationToken: await this.delegationToken(space) },
    });
    return {
      token: credential,
      key,
      expiresAt: parseSpaceToken("credential", credential).payload.exp,
    };
  }
}

export async function credentialHeaders(
  credential: Credential,
  audience: string,
  key = credential.key,
) {
  const { headers } = await createSpaceSigHeaders({
    authorization: `Atproto-Space-Credential ${credential.token}`,
    audience: audience as `did:${string}:${string}`,
    keypair: key,
  });
  return headers;
}

/** Read one of the owner's records in a Space, using a credential. */
export async function readRecord(
  owner: { did: string; pds: string; kemKey: string },
  credential: Credential,
  query: { space: string; collection: string; rkey: string },
) {
  const { keyShare } = await encapsulate(owner.kemKey as `did:${string}:${string}`);
  const { value } = await xrpc(owner.pds, "com.atproto.space.getRecord", {
    query: { ...query, repo: owner.did },
    headers: {
      ...(await credentialHeaders(credential, owner.did)),
      "accept-signature": formatMacRequest(RECORD_MAC_PROFILE, keyShare),
    },
  });
  return value;
}
