/** The Space calls with a real OAuth session, as the instance and clients use them. */
import { JoseKey } from "@atproto/jwk-jose";
import { OAuthClient } from "@atproto/oauth-client";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  addMembers,
  checkDelegation,
  createDatasetSpace,
  DATASET_NSID,
  deleteDatasetSpace,
  deleteSpaceRecord,
  getDelegationToken,
  getSpaceCredential,
  getSpaceRecord,
  listMembers,
  listSpaceRecords,
  type PdsCall,
  pdsCall,
  putSpaceRecord,
  removeMembers,
  SPACE_OWNER_SCOPE,
  SPACE_READER_SCOPE,
  SPACE_TYPE,
  spaceUri,
  VERSION_NSID,
} from "./index.ts";
import {
  approveSignIn,
  type NetworkAccount,
  startTestNetwork,
  type TestNetwork,
} from "./testing.ts";

let network: TestNetwork;
beforeAll(async () => {
  network = await startTestNetwork();
}, 90_000);
afterAll(() => network?.stop(), 15_000);

/** A loopback OAuth client that keeps everything in memory. */
function oauthClient(scope: string) {
  const store = <T>() => {
    const map = new Map<string, T>();
    return {
      get: async (key: string) => map.get(key),
      set: async (key: string, value: T) => void map.set(key, value),
      del: async (key: string) => void map.delete(key),
    };
  };
  const redirect = "http://127.0.0.1:9999/oauth/callback" as const;
  return new OAuthClient({
    responseMode: "query",
    allowHttp: true,
    plcDirectoryUrl: network.plcUrl,
    handleResolver: network.handleResolver,
    stateStore: store(),
    sessionStore: store(),
    clientMetadata: {
      client_id: `http://localhost?${new URLSearchParams({ redirect_uri: redirect, scope })}`,
      redirect_uris: [redirect],
      scope,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "native",
      dpop_bound_access_tokens: true,
    },
    runtimeImplementation: {
      createKey: (algs) => JoseKey.generate(algs),
      getRandomValues: (length) => crypto.getRandomValues(new Uint8Array(length)),
      digest: async (bytes, { name }) =>
        new Uint8Array(
          await crypto.subtle.digest(name.replace("sha", "SHA-"), bytes as Uint8Array<ArrayBuffer>),
        ),
    },
  });
}

async function signIn(account: NetworkAccount, spaceScope: string): Promise<PdsCall> {
  const scope = `atproto ${spaceScope}`;
  const client = oauthClient(scope);
  const callback = await approveSignIn(await client.authorize(account.handle, { scope }), account);
  const { session } = await client.callback(callback.searchParams);
  return pdsCall((path, init) => session.fetchHandler(path, init));
}

const outcome = (p: Promise<unknown>) =>
  p.then(
    () => "allowed",
    (e) => e.error ?? String(e),
  );

test("the owner and reader permissions are enough, and no more than enough", async () => {
  const { owner, member } = network;
  const asOwner = await signIn(owner, SPACE_OWNER_SCOPE);
  const asMember = await signIn(member, SPACE_READER_SCOPE);

  const space = await createDatasetSpace(asOwner, owner.did, "usbr");
  expect(await createDatasetSpace(asOwner, owner.did, "usbr")).toBe(space);
  await putSpaceRecord(asOwner, space, VERSION_NSID, "usbr:1", { version: 1 });
  await putSpaceRecord(asOwner, space, DATASET_NSID, "usbr", { name: "usbr" });
  await putSpaceRecord(asOwner, space, DATASET_NSID, "usbr", { name: "usbr", title: "Water" });
  expect((await getSpaceRecord(asOwner, space, DATASET_NSID, "usbr"))?.value.title).toBe("Water");
  expect(await listSpaceRecords(asOwner, space)).toHaveLength(2);
  await addMembers(asOwner, space, [member.did]);
  expect(await listMembers(asOwner, space)).toHaveLength(1);

  const check = async (call: PdsCall) =>
    checkDelegation({
      ownerDid: owner.did,
      ownerPds: owner.pds,
      space,
      delegationToken: await getDelegationToken(call, space),
    });
  expect(await check(asMember)).toEqual({ ok: true, reader: member.did });
  expect(await check(asOwner)).toEqual({ ok: true, reader: owner.did });
  await getSpaceCredential({ call: asMember, space, ownerPds: owner.pds });

  // Outside what they were given.
  const refused = "ScopeMissingError";
  expect(await outcome(createDatasetSpace(asMember, member.did, "mine"))).toBe(refused);
  expect(await outcome(getDelegationToken(asOwner, spaceUri(member.did, "x")))).toBe(refused);
  expect(await outcome(putSpaceRecord(asOwner, space, "com.example.other", "x", {}))).toBe(refused);

  await removeMembers(asOwner, space, [member.did]);
  expect(await check(asMember)).toMatchObject({ ok: false, code: "SpaceNotFound" });
  await deleteSpaceRecord(asOwner, space, VERSION_NSID, "usbr:1");
  await deleteDatasetSpace(asOwner, space);
});

test("a permission that names no collection fails while the Space type has no published lexicon", async () => {
  const bare = SPACE_READER_SCOPE.replace(`&collection=${DATASET_NSID}`, "");
  expect(bare).toBe(`space:${SPACE_TYPE}?authority=*&action=read`);
  await expect(signIn(network.member, bare)).rejects.toThrow(
    "Unable to retrieve space declarations",
  );
});
