/**
 * Make a throwaway account on a test PDS:
 *
 *   node create-account.mjs <pds-url> <handle> <password> [invite-code]
 *   node create-account.mjs https://pds.up.railway.app maya.pds.up.railway.app 'a long password'
 *
 * Prints the account's DID. Its identity is entered in the public PLC directory
 * for good, so use names that say nothing about anyone.
 */
const [pds, handle, password, inviteCode] = process.argv.slice(2);
if (!pds || !handle || !password) {
  console.error("Usage: node create-account.mjs <pds-url> <handle> <password> [invite-code]");
  process.exit(2);
}

async function call(method, body) {
  const url = new URL(`/xrpc/${method}`, pds);
  const res = await fetch(url, {
    ...(body && {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${text}`);
  return JSON.parse(text);
}

try {
  const server = await call("com.atproto.server.describeServer");
  const domains = server.availableUserDomains ?? [];
  if (!domains.some((domain) => handle.endsWith(domain))) {
    throw new Error(`Handles on this server end in ${domains.join(" or ")}`);
  }
  const { did } = await call("com.atproto.server.createAccount", {
    handle,
    password,
    // Required by the server; nothing is ever sent to it.
    email: `${handle.split(".")[0]}@example.com`,
    ...(inviteCode && { inviteCode }),
  });
  console.log(did);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
