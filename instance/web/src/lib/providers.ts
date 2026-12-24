/**
 * The storage providers: how to make the smallest key that works at each, and
 * what Igloo has to ask for. The names of buttons and permissions were checked
 * against each provider's documentation in December 2026.
 */
import type { ConnectionInput, Provider } from "@igloo/api";
import { otherAddress, readAddress, type Found } from "./paste.ts";

export type Form = {
  /** R2: the account's ID. */
  account: string;
  /** R2: "" or the jurisdiction the bucket was made in. */
  jurisdiction: string;
  region: string;
  endpoint: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
};
export const emptyForm = (): Form => ({
  account: "",
  jurisdiction: "",
  region: "",
  endpoint: "",
  bucket: "",
  prefix: "",
  accessKeyId: "",
  secretAccessKey: "",
});

export type Ask = "account" | "region" | "endpoint";
export type ProviderInfo = {
  id: Provider;
  name: string;
  /** Where the key is made. */
  link?: { label: string; href: string };
  /** What to do there. *Stars* are around what the provider's page says. */
  steps: string[];
  /** The steps ask to paste this policy. */
  policy?: boolean;
  asks: Ask[];
  /** What the provider calls the two halves of a key, when it has its own words. */
  keyLabel?: string;
  secretLabel?: string;
  regionHint?: string;
  endpointHint?: string;
  endpointExample?: string;
  /** Where every bucket of this provider is. */
  endpoint?: string;
  region?: string;
};

export const PROVIDERS: ProviderInfo[] = [
  {
    id: "r2",
    name: "Cloudflare R2",
    link: {
      label: "Open R2 in Cloudflare",
      href: "https://dash.cloudflare.com/?to=/:account/r2/api-tokens",
    },
    steps: [
      "Under *API Tokens*, choose *Create Account API token*.",
      "For the permission, choose *Object Read only*.",
      "Choose *Apply to specific buckets only*, and pick your bucket.",
      "Create it, then copy everything on the page that follows and paste it below.",
    ],
    asks: ["account"],
    region: "auto",
  },
  {
    id: "s3",
    name: "Amazon S3",
    link: {
      label: "Open users in AWS",
      href: "https://console.aws.amazon.com/iam/home#/users",
    },
    steps: [
      "Create a user called igloo. It doesn't need access to the console, or any permissions yet.",
      "Open the user. Under *Permissions*, choose *Add permissions*, then *Create inline policy*. Choose *JSON* and paste the policy below.",
      "Under *Security credentials*, choose *Create access key*, then *Application running outside AWS*.",
      "Copy both keys, or download the CSV file and paste what is in it.",
    ],
    policy: true,
    asks: ["region"],
    regionHint: "It is shown beside the bucket in the S3 console, such as us-east-1.",
  },
  {
    id: "railway",
    name: "Railway",
    link: { label: "Open Railway", href: "https://railway.com/dashboard" },
    steps: [
      "Open the project, then the bucket, then its *Credentials* tab.",
      "Choose *Add read-only credentials*.",
      "Copy the bucket's name, the endpoint, and the *Read-only* access key and secret.",
    ],
    asks: ["endpoint"],
    endpoint: "https://t3.storageapi.dev",
    region: "auto",
    endpointHint: "Change it only if the Credentials tab shows another one.",
  },
  {
    id: "b2",
    name: "Backblaze B2",
    link: { label: "Open Backblaze", href: "https://secure.backblaze.com/app_keys.htm" },
    steps: [
      "Under *Application Keys*, choose *Add a New Application Key*.",
      "Under *Allow access to Bucket(s)*, pick your bucket.",
      "For the type of access, choose *Read Only*, and allow it to list all bucket names.",
      "Choose *Create New Key*, then copy the *keyID* and the *applicationKey*.",
    ],
    asks: ["endpoint"],
    keyLabel: "keyID",
    secretLabel: "applicationKey",
    endpointHint: "It is shown with your bucket, on the Buckets page.",
    endpointExample: "s3.us-west-004.backblazeb2.com",
  },
  {
    id: "tigris",
    name: "Tigris",
    link: { label: "Open Tigris", href: "https://console.storage.dev" },
    steps: [
      "Under *Access Keys*, choose *Create New Access Key*.",
      "Pick your bucket, and give the key the *ReadOnly* role.",
      "Create it, then copy the access key ID and the secret.",
    ],
    asks: [],
    endpoint: "https://t3.storage.dev",
    region: "auto",
  },
  {
    id: "spaces",
    name: "DigitalOcean Spaces",
    link: { label: "Open Spaces", href: "https://cloud.digitalocean.com/spaces" },
    steps: [
      "On the *Access Keys* tab, choose *Create Access Key*.",
      "Choose *Limited access*, tick your bucket, and set its permission to *Read*.",
      "Name it igloo and create it, then copy the access key and the secret.",
    ],
    asks: ["region"],
    regionHint: "It is in the bucket's address, such as nyc3 or fra1.",
  },
  {
    id: "gcs",
    name: "Google Cloud Storage",
    link: {
      label: "Open Cloud Storage settings",
      href: "https://console.cloud.google.com/storage/settings;tab=interoperability",
    },
    steps: [
      "Under IAM, make a service account called igloo, with no roles.",
      "Open your bucket's *Permissions*, choose *Grant access*, and give that account the *Storage Object Viewer* role.",
      "In Cloud Storage's *Settings*, on the *Interoperability* tab, create a key for that service account.",
      "Copy the access key and the secret.",
    ],
    asks: [],
    endpoint: "https://storage.googleapis.com",
    region: "auto",
  },
  {
    id: "minio",
    name: "MinIO",
    steps: [
      "Save the policy below as igloo.json.",
      "Run mc admin accesskey create ALIAS --policy igloo.json, with the name you gave your server in mc.",
      "Copy the access key and the secret it prints.",
    ],
    policy: true,
    asks: ["endpoint"],
    endpointHint:
      "The address of the server's API, as this instance can reach it. Not the console's.",
    endpointExample: "http://nas.local:9000",
  },
  {
    id: "other",
    name: "Another service",
    steps: [
      "It has to speak the S3 protocol. Most object storage does.",
      "Make a key that can read and list one bucket, and nothing else.",
      "Copy the key, its secret and the service's S3 endpoint.",
    ],
    asks: ["endpoint", "region"],
    regionHint: "Leave it empty if your provider doesn't mention one.",
    endpointExample: "https://s3.example.com",
  },
];
export const provider = (id: Provider): ProviderInfo => PROVIDERS.find((p) => p.id === id)!;

/** For providers that take policies: read and list one bucket, and nothing else. */
export const readOnlyPolicy = (bucket: string) =>
  JSON.stringify(
    {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: ["s3:ListBucket", "s3:GetBucketLocation"],
          Resource: `arn:aws:s3:::${bucket || "YOUR-BUCKET"}`,
        },
        {
          Effect: "Allow",
          Action: "s3:GetObject",
          Resource: `arn:aws:s3:::${bucket || "YOUR-BUCKET"}/*`,
        },
      ],
    },
    null,
    2,
  );

const R2_HOST = /^https:\/\/([0-9a-f]{32})\.(?:(\w+)\.)?r2\.cloudflarestorage\.com$/;

/** What was pasted, as the form's fields. Fields it says nothing about are left out. */
export function toForm(found: Found): Partial<Form> {
  const form: Partial<Form> = {};
  for (const key of ["region", "bucket", "prefix", "accessKeyId", "secretAccessKey"] as const) {
    if (found[key]) form[key] = found[key];
  }
  if (found.endpoint) {
    const r2 = R2_HOST.exec(found.endpoint);
    if (r2) {
      form.account = r2[1]!;
      form.jurisdiction = r2[2] ?? "";
    } else form.endpoint = found.endpoint;
  }
  return form;
}

/** Someone may type or paste a whole address where one part of it belongs. */
export function tidy(form: Form): Form {
  const next = { ...form };
  for (const key of ["account", "endpoint", "bucket"] as const) {
    const text = form[key].trim();
    if (!/[/:.]/.test(text) || (key === "bucket" && !/:\/\/|^arn:/.test(text))) continue;
    const address = readAddress(text) ?? otherAddress(text);
    if (!address) continue;
    if (key !== "endpoint") next[key] = "";
    Object.assign(next, toForm(address));
  }
  return next;
}

const PATTERNS = {
  account: /^[0-9a-f]{32}$/i,
  region: /^[a-z0-9-]+$/i,
};

/** What still has to be filled in, by field. */
export function problems(p: ProviderInfo, form: Form): Partial<Record<keyof Form, string>> {
  const out: Partial<Record<keyof Form, string>> = {};
  const account = form.account.trim();
  if (p.asks.includes("account")) {
    if (!account) out.account = "Enter your account ID.";
    else if (!PATTERNS.account.test(account)) {
      out.account = "An account ID is 32 letters and digits.";
    }
  }
  const region = form.region.trim();
  if (p.asks.includes("region")) {
    if (region && !PATTERNS.region.test(region)) out.region = "This doesn't look like a region.";
    else if (!region && p.id === "spaces") out.region = "Enter the region your bucket is in.";
  }
  if (p.asks.includes("endpoint")) {
    const endpoint = form.endpoint.trim() || p.endpoint;
    if (!endpoint) out.endpoint = "Enter the address of the service.";
    else if (!otherAddress(endpoint)) out.endpoint = "This doesn't look like an address.";
  }
  if (!form.accessKeyId.trim()) out.accessKeyId = "Enter the first half of the key.";
  if (!form.secretAccessKey.trim()) out.secretAccessKey = "Enter the second half of the key.";
  return out;
}

/** The form as the API takes it. Always read-only. */
export function toConnection(p: ProviderInfo, form: Form): ConnectionInput {
  const region = form.region.trim();
  let endpoint: string | undefined;
  if (p.id === "r2") {
    const where = form.jurisdiction ? `${form.jurisdiction}.` : "";
    endpoint = `https://${form.account.trim().toLowerCase()}.${where}r2.cloudflarestorage.com`;
  } else if (p.id === "spaces") {
    endpoint = `https://${region}.digitaloceanspaces.com`;
  } else if (p.id !== "s3") {
    const typed = form.endpoint.trim() || p.endpoint!;
    endpoint = (readAddress(typed) ?? otherAddress(typed))?.endpoint ?? typed;
  }
  const inEndpoint = endpoint && readAddress(endpoint)?.region;
  const where =
    p.region ?? (p.asks.includes("region") ? region : undefined) ?? inEndpoint ?? undefined;
  const folder = form.prefix.trim().replace(/^\/+|\/+$/g, "");
  return {
    provider: p.id,
    ...(endpoint && { endpoint }),
    ...(where && { region: where }),
    ...(form.bucket.trim() && { bucket: form.bucket.trim() }),
    ...(folder && { prefix: `${folder}/` }),
    accessKeyId: form.accessKeyId.trim(),
    secretAccessKey: form.secretAccessKey.trim(),
    access: "read",
  };
}

/** Which provider's form to show once something was pasted. */
export function choose(current: Provider | null, found: Found): Provider | null {
  if (!found.provider) return current;
  if (!current) return found.provider;
  // Railway's keys look like Tigris's, and a home server's can look like anyone's.
  if (!found.endpoint && ["railway", "minio", "other"].includes(current)) return current;
  if (found.provider === "other" && current === "minio") return current;
  return found.provider;
}

/** "the key, its secret and the bucket": what a paste filled in. */
export function describeFound(found: Found): string {
  const parts = [
    found.accessKeyId && "the key",
    found.secretAccessKey && "its secret",
    found.endpoint && "the address",
    found.region && found.region !== "auto" && "the region",
    found.bucket && "the bucket",
  ].filter((part): part is string => !!part);
  const last = parts.pop();
  if (!last) return "";
  return parts.length > 0 ? `${parts.join(", ")} and ${last}` : last;
}

/** What the paste box says after a paste. */
export type PasteAnswer = { found: string; temporary?: boolean } | "nothing" | null;
