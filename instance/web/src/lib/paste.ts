/**
 * Reads whatever a storage provider gave the owner: `.env` lines, an AWS
 * credentials file or CSV, what `aws configure` shows, an R2 token page, an
 * address with the bucket in it. Pure, and it keeps nothing: what it finds
 * goes into the form, and from there only to the check and save requests.
 */
import type { Provider } from "@igloo/api";

export type Found = {
  provider?: Provider;
  /** Without the bucket: https://<account>.r2.cloudflarestorage.com */
  endpoint?: string;
  region?: string;
  bucket?: string;
  /** "" or ends in "/". */
  prefix?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** The key only works for some hours, together with a session token. */
  temporary?: boolean;
};
type Address = Pick<Found, "provider" | "endpoint" | "region" | "bucket" | "prefix">;

const trim = (s: string) => s.replace(/^\/+|\/+$/g, "");

/** "bucket/folder/x" → its bucket and folder. */
function inside(path: string): Pick<Found, "bucket" | "prefix"> {
  let text = trim(path);
  try {
    text = decodeURIComponent(text);
  } catch {
    // Not percent-encoded after all.
  }
  const [bucket, ...folders] = text.split("/");
  if (!bucket) return {};
  return { bucket, ...(folders.length > 0 && { prefix: `${folders.join("/")}/` }) };
}

const amazon = (region?: string): Address => ({ provider: "s3", ...(region && { region }) });

/** What an address of a bucket or a provider's console says. */
export function readAddress(text: string): Address | null {
  const uri = /^(s3|gs|r2):\/\/([^/\s?#]+)(\/[^\s?#]*)?/i.exec(text);
  if (uri) {
    const provider = { s3: undefined, gs: "gcs", r2: "r2" }[uri[1]!.toLowerCase()] as
      Provider | undefined;
    return { ...(provider && { provider }), ...inside(uri[2]! + (uri[3] ?? "")) };
  }
  const arn = /^arn:aws[\w-]*:s3:::([^/\s*]+)/.exec(text);
  if (arn) return { provider: "s3", bucket: arn[1]! };

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname;
  const path = url.pathname;
  let m: RegExpExecArray | null;

  if (host === "dash.cloudflare.com") {
    m = /^\/([0-9a-f]{32})(?:\/r2\/(\w+)\/buckets\/([^/]+))?/.exec(path);
    if (!m) return null;
    const where = m[2] && m[2] !== "default" ? `${m[2]}.` : "";
    return {
      provider: "r2",
      endpoint: `https://${m[1]}.${where}r2.cloudflarestorage.com`,
      ...(m[3] && { bucket: m[3] }),
    };
  }
  m = /^(?:(.+)\.)?([0-9a-f]{32})\.((?:eu|us|fedramp)\.)?r2\.cloudflarestorage\.com$/.exec(host);
  if (m) {
    return {
      provider: "r2",
      endpoint: `https://${m[2]}.${m[3] ?? ""}r2.cloudflarestorage.com`,
      ...inside(`${m[1] ?? ""}${path}`),
    };
  }
  if (/(^|\.)console\.aws\.amazon\.com$/.test(host)) {
    m = /\/s3\/buckets\/([^/]+)/.exec(path);
    return m ? { ...amazon(url.searchParams.get("region") ?? undefined), ...inside(m[1]!) } : null;
  }
  m =
    /^(?:(.+)\.)?s3(?:[.-](?:dualstack\.)?([a-z]{2}(?:-[a-z]+)+-\d))?\.amazonaws\.com(?:\.cn)?$/.exec(
      host,
    );
  if (m) return { ...amazon(m[2]), ...inside(`${m[1] ?? ""}${path}`) };
  m = /^(?:(.+)\.)?s3\.([a-z]+-[a-z]+-\d+)\.backblazeb2\.com$/.exec(host);
  if (m) {
    return {
      provider: "b2",
      endpoint: `https://s3.${m[2]}.backblazeb2.com`,
      region: m[2]!,
      ...inside(`${m[1] ?? ""}${path}`),
    };
  }
  m = /^(?:(.+)\.)?([a-z]{3}\d)\.(?:cdn\.)?digitaloceanspaces\.com$/.exec(host);
  if (m) {
    return {
      provider: "spaces",
      endpoint: `https://${m[2]}.digitaloceanspaces.com`,
      region: m[2]!,
      ...inside(`${m[1] ?? ""}${path}`),
    };
  }
  for (const [provider, base] of [
    ["tigris", "t3.storage.dev"],
    ["tigris", "fly.storage.tigris.dev"],
    ["railway", "t3.storageapi.dev"],
    ["railway", "storage.railway.app"],
    ["gcs", "storage.googleapis.com"],
  ] as const) {
    if (host !== base && !host.endsWith(`.${base}`)) continue;
    const bucket = host.slice(0, -base.length - 1);
    return {
      provider,
      endpoint: `https://${base}`,
      region: "auto",
      ...inside(`${bucket}${path}`),
    };
  }
  return null;
}

/** An address of storage that isn't one of the providers above, such as MinIO at home. */
export function otherAddress(text: string): Address | null {
  // Without a scheme, storage on the owner's own network is most likely plain http.
  const near =
    /^(localhost|[^./]+|10\.[\d.]+|192\.168\.[\d.]+|172\.(1[6-9]|2\d|3[01])\.[\d.]+|[^/:]+\.local)([:/]|$)/i;
  const scheme = near.test(text) ? "http" : "https";
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `${scheme}://${text}`);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || !url.hostname) return null;
  const minio = /minio/i.test(url.hostname) || url.port === "9000";
  return {
    ...(minio && { provider: "minio" }),
    endpoint: url.origin,
    ...inside(url.pathname),
  };
}

type Field = "accessKeyId" | "secretAccessKey" | "bucket" | "endpoint" | "region" | "accountId";

/** Which field a label or a variable's name means: AWS_ACCESS_KEY_ID, "Secret Access Key", keyID… */
function fieldOf(label: string): Field | "session" | null {
  const name = label.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (name.length > 48) return null;
  if (/sessiontoken$/.test(name)) return "session";
  if (
    /(secretaccesskey|secretkey|applicationkey|appkey|accesskeysecret|rootpassword)$/.test(name)
  ) {
    return "secretAccessKey";
  }
  if (/(accesskeyid|accesskey|applicationkeyid|appkeyid|keyid|accessid|rootuser)$/.test(name)) {
    return "accessKeyId";
  }
  if (/^(your)?secret$/.test(name) || /(s3|aws|clientsecret|spaces|r2)secret$/.test(name)) {
    return "secretAccessKey";
  }
  if (/(bucket|bucketname)$/.test(name)) return "bucket";
  if (/(endpoint|endpointurl|endpointurls3|s3api|s3url|endpointhost)$/.test(name))
    return "endpoint";
  if (/(region|regionname|regioncode)$/.test(name)) return "region";
  if (/accountid$/.test(name)) return "accountId";
  return null;
}

/** An example or a reference to a value, not a value. */
const placeholder = (value: string) =>
  /^[<[{$]|^\*+|\*{4,}|^your[-_ ]|^x{3,}|^\.{3}|^(none|null|undefined|changeme)$/i.test(value);

function unquote(text: string): string {
  let value = text.trim().replace(/[,;]$/, "").trim();
  const quoted = /^(["'`])(.*?)\1/.exec(value);
  if (quoted) return quoted[2]!.trim();
  // A comment after a value in an .env file.
  value = value.replace(/\s+#.*$/, "");
  return value;
}

const SHAPES: { is: RegExp; field: "accessKeyId" | "secretAccessKey"; provider: Provider }[] = [
  { is: /^(AKIA|ASIA)[A-Z0-9]{12,}$/, field: "accessKeyId", provider: "s3" },
  { is: /^GOOG[A-Z0-9]{16,}$/, field: "accessKeyId", provider: "gcs" },
  { is: /^tid_\w{8,}$/, field: "accessKeyId", provider: "tigris" },
  { is: /^tsec_[\w+/=-]{8,}$/, field: "secretAccessKey", provider: "tigris" },
  { is: /^DO[A-Z0-9]{18}$/, field: "accessKeyId", provider: "spaces" },
  { is: /^00[0-9a-f]{23}$/, field: "accessKeyId", provider: "b2" },
  { is: /^K00[\w+/]{28}$/, field: "secretAccessKey", provider: "b2" },
  { is: /^[0-9a-f]{32}$/, field: "accessKeyId", provider: "r2" },
  { is: /^[0-9a-f]{64}$/, field: "secretAccessKey", provider: "r2" },
];

/** More than any page of keys. */
const MAX_LENGTH = 20_000;

export function readPaste(text: string): Found {
  const got: Partial<Record<Field, string>> = {};
  const strength: Partial<Record<Field, number>> = {};
  let session = false;
  let minio = false;

  /** A read-only key wins over one that can write; else the first one stands. */
  const take = (label: string, raw: string): boolean => {
    const field = fieldOf(label);
    const value = unquote(raw);
    if (!field || !value || placeholder(value)) return !!field;
    // Addresses have spaces around them in some pages, and keys never have any inside.
    if (/\s/.test(value)) return false;
    if (field === "session") {
      session = true;
      return true;
    }
    if (field.endsWith("Key") || field.endsWith("KeyId")) minio ||= /minio/i.test(label);
    const weight = /read[-_ ]?only/i.test(label) ? 2 : 1;
    if (weight > (strength[field] ?? 0)) {
      got[field] = value;
      strength[field] = weight;
    }
    return true;
  };

  const lines = text
    .slice(0, MAX_LENGTH)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^(#|\/\/)/.test(line))
    // What the buttons beside a value on a page say.
    .filter((line) => !/^(click to )?copy( to clipboard)?$|^copied!?$|^(show|hide)$/i.test(line));

  const loose: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // The CSV that AWS offers: a row of names, then a row of values.
    if (line.includes(",") && !/[=:]/.test(line)) {
      const names = line.replace(/^\ufeff/, "").split(",");
      const values = lines[i + 1]?.split(",") ?? [];
      if (names.filter((n) => fieldOf(n)).length >= 2 && values.length === names.length) {
        names.forEach((name, n) => take(name, values[n]!));
        i++;
        continue;
      }
    }
    // NAME=value, name: value, "name": "value", export NAME=value, and what `aws configure` shows:
    // AWS Access Key ID [None]: AKIA…
    const pairs = [
      ...line.matchAll(
        /(?:^|[\s,{])(?:export\s+|set\s+|-e\s+|\$env:)?["']?([A-Za-z][\w. -]{0,47}?)["']?\s*(?:\[[^\]]*\]\s*)?(?:=|:(?!\/\/))\s*("[^"]*"|'[^']*'|[^\s,}]+)/g,
      ),
    ].filter((pair) => take(pair[1]!, pair[2]!));
    if (pairs.length > 0) continue;
    // A page's label, with its value on the next line.
    const next = lines[i + 1];
    if (next && fieldOf(line.replace(/[:*]$/, "")) && !fieldOf(next.replace(/[:*]$/, ""))) {
      if (take(line, next)) {
        i++;
        continue;
      }
    }
    // A token's own value looks like nothing the bucket takes, and isn't wanted.
    if (/^token value/i.test(line)) {
      i++;
      continue;
    }
    loose.push(line);
  }

  // Addresses: the endpoint someone named, then any other that is a bucket's.
  const addresses: Address[] = [];
  if (got.endpoint) {
    const named = readAddress(got.endpoint) ?? otherAddress(got.endpoint);
    if (named) addresses.push(named);
  }
  const words = loose.flatMap((line) => line.split(/[\s"'<>,;()]+/)).filter(Boolean);
  for (const word of [...words, ...Object.values(got)]) {
    // https://key:secret@host/bucket
    const user = /^(https?:\/\/)([^:@/\s]+):([^@/\s]+)@(.+)$/i.exec(word);
    if (user) {
      got.accessKeyId ??= decodeURIComponent(user[2]!);
      got.secretAccessKey ??= decodeURIComponent(user[3]!);
    }
    const plain = user ? user[1]! + user[4]! : word;
    if (!/[./:]/.test(plain)) continue;
    const known = readAddress(plain);
    if (known) addresses.push(known);
    else if (/^https?:\/\//i.test(plain) && lines.length <= 3 && !/\.r2\.dev(\/|$)/.test(plain)) {
      const other = otherAddress(plain);
      if (other) addresses.push(other);
    }
  }

  // Keys on their own, by how they look.
  let provider: Provider | undefined;
  for (const word of [...words, got.accessKeyId, got.secretAccessKey]) {
    const shape = word && SHAPES.find(({ is }) => is.test(word));
    if (!shape) continue;
    if (shape.field === "accessKeyId" && word === got.accountId) continue;
    got[shape.field] ??= word;
    if (got[shape.field] === word) provider ??= shape.provider;
  }
  // Two lines, the key's ID and then a secret that looks like nothing in particular.
  if (got.accessKeyId && !got.secretAccessKey) {
    got.secretAccessKey = words.find(
      (word) => word !== got.accessKeyId && /^[A-Za-z0-9+/=_-]{28,128}$/.test(word),
    );
  }

  // The first address that says something about a field decides it.
  const found: Found = {};
  for (const address of addresses) {
    if (found.provider && address.provider && found.provider !== address.provider) continue;
    for (const [key, value] of Object.entries(address)) {
      (found as Record<string, string>)[key] ??= value;
    }
  }
  if (got.accountId && /^[0-9a-f]{32}$/.test(got.accountId) && !found.endpoint) {
    found.provider ??= "r2";
    found.endpoint = `https://${got.accountId}.r2.cloudflarestorage.com`;
  }
  if (!found.provider && !found.endpoint && provider) found.provider = provider;
  // An address nobody here knows: MinIO when the settings say so, else something compatible.
  if (!found.provider && found.endpoint) found.provider = minio ? "minio" : "other";
  if (got.region) found.region = got.region;
  // A bucket's name is a name, but some settings hold its address.
  if (got.bucket && !got.bucket.includes("://")) Object.assign(found, inside(got.bucket));
  if (got.accessKeyId) found.accessKeyId = got.accessKeyId;
  if (got.secretAccessKey) found.secretAccessKey = got.secretAccessKey;
  if (session || got.accessKeyId?.startsWith("ASIA")) found.temporary = true;
  return found;
}
