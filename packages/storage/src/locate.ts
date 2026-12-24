/** Makes sense of the address someone pasted, before anything is sent to it. */
import type { Problem, Provider } from "@igloo/api";
import { isPrivateHost } from "@igloo/platform";

export type Place = {
  provider: Provider;
  endpoint?: string;
  region?: string;
  bucket?: string;
};
/** Where to look: absent `endpoint` is AWS, which has an address per region. */
export type Located = { endpoint?: string; region: string; bucket?: string };

/** Services whose addresses say more than where they are. Groups: bucket, region. */
const KNOWN: { host: RegExp; endpoint: (host: string, region: string) => string | undefined }[] = [
  {
    host: /^(?:(?<bucket>.+)\.)?s3(?:[.-](?:dualstack\.)?(?<region>[a-z]{2}(?:-[a-z]+)+-\d))?\.amazonaws\.com(?:\.cn)?$/,
    endpoint: () => undefined,
  },
  {
    host: /^(?:(?<bucket>.+)\.)?(?<rest>[0-9a-f]{32}(?:\.[a-z]+)?\.r2\.cloudflarestorage\.com)$/,
    endpoint: (rest) => `https://${rest}`,
  },
  {
    host: /^(?:(?<bucket>.+)\.)?s3\.(?<region>[a-z]+-[a-z]+-\d+)\.backblazeb2\.com$/,
    endpoint: (_, region) => `https://s3.${region}.backblazeb2.com`,
  },
  {
    host: /^(?:(?<bucket>.+)\.)?(?<region>[a-z]{3}\d)\.(?:cdn\.)?digitaloceanspaces\.com$/,
    endpoint: (_, region) => `https://${region}.digitaloceanspaces.com`,
  },
  {
    host: /^(?:(?<bucket>.+)\.)?(?<rest>storage\.googleapis\.com)$/,
    endpoint: (rest) => `https://${rest}`,
  },
];

export function locate(place: Place): Located | Problem {
  let bucket = place.bucket?.trim() || undefined;
  let region = place.region?.trim().toLowerCase() || undefined;
  let text = place.endpoint?.trim() || undefined;

  const s3Url = /^s3:\/\/([^/]+)/i.exec(text ?? "");
  if (s3Url) {
    bucket ??= s3Url[1];
    text = undefined;
  }
  if (!text) return withoutAddress(place.provider, region, bucket);
  // An R2 account ID on its own.
  if (/^[0-9a-f]{32}$/i.test(text)) text = `${text.toLowerCase()}.r2.cloudflarestorage.com`;

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const host = /^(\[[^\]]*\]|[^:/?#]*)/.exec(text)![1]!;
    text = `${isPrivateHost(host) ? "http" : "https"}://${text}`;
  }
  const url = URL.canParse(text) ? new URL(text) : null;
  if (!url || !/^https?:$/.test(url.protocol) || !url.hostname) {
    return wrong(
      "The endpoint isn't a web address.",
      "It looks like https://s3.example.com, without a bucket or a key in it.",
    );
  }
  if (/\.r2\.dev$|(^|\.)(dash|console)\.|^s3\.console\./.test(url.hostname)) {
    return wrong(
      `${url.hostname} is a page or a public address, not the storage's S3 endpoint.`,
      url.hostname.endsWith(".r2.dev") || url.hostname.endsWith("cloudflare.com")
        ? "For R2 it is https://<account ID>.r2.cloudflarestorage.com."
        : "Look for “S3 endpoint” or “endpoint URL” in the provider's settings.",
    );
  }

  const path = url.pathname.split("/").filter(Boolean).map(decode);
  for (const { host, endpoint } of KNOWN) {
    const groups = host.exec(url.hostname)?.groups;
    if (!groups) continue;
    region = groups.region ?? region;
    return {
      endpoint: endpoint(groups.rest ?? "", region ?? ""),
      region: region ?? defaultRegion(place.provider, url.hostname),
      bucket: bucket ?? groups.bucket ?? path[0],
    };
  }
  // Some services answer under a path of their own, so only take the bucket's name off it.
  if (path.length === 1 && !bucket) bucket = path.pop();
  else if (bucket && path.at(-1) === bucket) path.pop();
  const root = path.length ? `/${path.map(encodeURIComponent).join("/")}` : "";
  return {
    endpoint: url.origin + root,
    region: region ?? defaultRegion(place.provider, url.hostname),
    bucket,
  };
}

function withoutAddress(
  provider: Provider,
  region: string | undefined,
  bucket: string | undefined,
): Located | Problem {
  switch (provider) {
    case "s3":
      return { region: region ?? "us-east-1", bucket };
    case "gcs":
      return { endpoint: "https://storage.googleapis.com", region: region ?? "auto", bucket };
    case "tigris":
      return { endpoint: "https://t3.storage.dev", region: region ?? "auto", bucket };
    case "b2":
      if (region) return { endpoint: `https://s3.${region}.backblazeb2.com`, region, bucket };
      return wrong(
        "Backblaze has an address for each region, and none was given.",
        "Copy the endpoint shown beside the bucket, such as s3.us-west-004.backblazeb2.com.",
      );
    case "spaces":
      if (region) return { endpoint: `https://${region}.digitaloceanspaces.com`, region, bucket };
      return wrong(
        "Spaces has an address for each region, and none was given.",
        "Enter the region, such as nyc3, or the endpoint from the Space's settings.",
      );
    case "r2":
      return wrong(
        "R2 needs your account's endpoint.",
        "Enter the account ID, or https://<account ID>.r2.cloudflarestorage.com.",
      );
    default:
      return wrong("The storage's address is missing.", "Enter its S3 endpoint URL.");
  }
}

function defaultRegion(provider: Provider, host: string): string {
  if (host.endsWith(".amazonaws.com")) return "us-east-1";
  return provider === "minio" || provider === "other" ? "us-east-1" : "auto";
}

const decode = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

const wrong = (message: string, hint: string): Problem => ({
  code: "WrongEndpoint",
  message,
  hint,
});

const PROVIDER_HOSTS: [RegExp, Provider][] = [
  [/\.amazonaws\.com(\.cn)?$/, "s3"],
  [/\.r2\.cloudflarestorage\.com$/, "r2"],
  [/\.backblazeb2\.com$/, "b2"],
  [/\.digitaloceanspaces\.com$/, "spaces"],
  [/^storage\.googleapis\.com$/, "gcs"],
  [/\.railway\.app$|\.storageapi\.dev$/, "railway"],
  [/\.storage\.dev$|\.tigris\.dev$/, "tigris"],
];

/** Whose address this is, when nobody said. */
export function providerOf(endpoint: string | undefined): Provider {
  if (!endpoint) return "s3";
  const host = /^(?:[a-z0-9+.-]+:\/\/)?([^/:?#]+)/i.exec(endpoint.trim())?.[1]?.toLowerCase() ?? "";
  return PROVIDER_HOSTS.find(([pattern]) => pattern.test(host))?.[1] ?? "other";
}
