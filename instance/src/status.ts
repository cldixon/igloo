/** What the console shows about the instance itself: its state, warnings and self-test. */
import { instanceRkey, manifestKey } from "@igloo/lexicon";
import { GATE_NOT_FOUND } from "@igloo/lexicon/api";
import { supportsSpaces } from "@igloo/spaces";
import { selfTest } from "@igloo/storage";
import { getAccount, getOwner } from "./auth/accounts.ts";
import { listDatasets, listVersions } from "./db/datasets.ts";
import { SOFTWARE, type Instance } from "./instance.ts";
import { acceptedTerms, isLimited, requireUploads, usedBytes } from "./limits.ts";
import { locationsFor, sameLocation } from "./publish/locations.ts";
import type {
  InstanceDetail,
  InstanceProfile,
  SelfTestResult,
  Status,
  Warning,
} from "./shared/types.ts";
import { connectionFor, mayUpload } from "./storage.ts";
import { sleep } from "./util.ts";

export async function getStatus(inst: Instance, signedIn: string | null): Promise<Status> {
  const { settings, db } = inst;
  const owner = settings.mode === "single" ? await getOwner(db) : null;
  const main = owner && (await getAccount(db, owner));
  const account = signedIn && (await getAccount(db, signedIn));
  const name = (did: string) => inst.identity.handleOf(did);
  const [ownerHandle, handle] = await Promise.all([
    owner ? name(owner) : undefined,
    signedIn ? name(signedIn) : undefined,
  ]);
  return {
    software: SOFTWARE,
    url: settings.publicUrl,
    mode: settings.mode,
    claimed: settings.mode === "multi" || owner !== null,
    uploads: settings.uploads && !settings.bucket.readOnly,
    ...(main && main.instance_name && { name: main.instance_name }),
    ...(main && main.instance_description && { description: main.instance_description }),
    ...(owner && { owner: { did: owner, ...(ownerHandle && { handle: ownerHandle }) } }),
    ...(settings.mainSite && { mainSite: settings.mainSite }),
    ...(account && {
      account: {
        did: account.did,
        ...(handle && { handle }),
        admin: settings.mode === "single" || settings.adminDids.has(account.did),
        uploads: mayUpload(settings, account.did),
        readOnly: settings.bucket.readOnly,
        ai: !!inst.askModel && mayUpload(settings, account.did),
        termsNeeded: settings.mode === "multi" && !acceptedTerms(account),
      },
    }),
  };
}

export async function getProfile(inst: Instance, owner: string): Promise<InstanceProfile> {
  const account = await getAccount(inst.db, owner);
  return {
    url: inst.settings.publicUrl,
    ...(account?.instance_name && { name: account.instance_name }),
    ...(account?.instance_description && { description: account.instance_description }),
    ...(account?.instance_uri && { uri: account.instance_uri }),
    ...(account?.instance_created_at && { createdAt: account.instance_created_at }),
  };
}

export async function getInstanceDetail(inst: Instance, owner: string): Promise<InstanceDetail> {
  const { settings } = inst;
  const { provider, endpoint, region, bucket, prefix, publicUrl, readOnly } = connectionFor(
    settings,
    owner,
  );
  const rebuild = inst.rebuilds.get(owner)?.result;
  return {
    software: SOFTWARE,
    profile: await getProfile(inst, owner),
    storage: {
      ...(provider && { provider }),
      ...(endpoint && { endpoint }),
      region,
      bucket,
      ...(prefix && { prefix }),
      ...(publicUrl && { publicUrl }),
      readOnly,
    },
    linkSeconds: settings.linkSeconds,
    ...(isLimited(inst, owner) && {
      limits: {
        quotaBytes: settings.quotaBytes,
        usedBytes: await usedBytes(inst, owner),
        maxFileBytes: settings.maxFileBytes,
      },
    }),
    warnings: await warnings(inst, owner),
    ...(rebuild && { rebuild }),
  };
}

/** True when every download is billed by Amazon. */
export function isAmazon(endpoint: string | undefined): boolean {
  return !endpoint || /(^|\.)amazonaws\.com(\.cn)?$/.test(new URL(endpoint).hostname);
}

/** Datasets whose record says they are somewhere this instance no longer is. */
export async function staleLocations(inst: Instance, owner: string): Promise<string[]> {
  return (await listDatasets(inst.db, owner)).flatMap((row) => {
    if (row.state !== "published" || !row.record) return [];
    const { locations } = JSON.parse(row.record) as { locations: { type: string; url: string }[] };
    const wanted = locationsFor(inst, owner, row.private !== 0);
    return wanted.every((w) => locations.some((l) => sameLocation(l, w))) ? [] : [row.slug];
  });
}

async function warnings(inst: Instance, owner: string): Promise<Warning[]> {
  const { settings } = inst;
  const { provider, endpoint, publicUrl } = connectionFor(settings, owner);
  const list: Warning[] = [];
  const oauth = await inst.oauth();
  if (
    !(await oauth.restore(owner, false).then(
      () => true,
      () => false,
    ))
  ) {
    list.push({
      code: "signed-out",
      message:
        "The instance can no longer write to your account, so nothing can be published. Sign out and in again.",
    });
  }
  if (!provider && isAmazon(endpoint) && !publicUrl) {
    list.push({
      code: "s3-egress",
      message:
        "Your files are on Amazon S3, which charges you for every download. Consider a bucket without download fees, such as Cloudflare R2.",
    });
  }
  if (publicUrl) {
    const exposed = (await listDatasets(inst.db, owner)).filter(
      (row) => row.private && row.state !== "draft",
    ).length;
    list.push({
      code: "public-bucket",
      message:
        exposed > 0
          ? `Your bucket is public (IGLOO_S3_PUBLIC_URL), and files of ${exposed} private ${exposed === 1 ? "dataset are" : "datasets are"} in it. Anyone who learns a file's address can read it. Move them to a private bucket.`
          : "Your bucket is public, so you can't publish private datasets from this instance.",
    });
  } else {
    const { pds } = await inst.identity.resolve(owner).catch(() => ({ pds: null }));
    // Only a definite no: a server that doesn't answer isn't one without Spaces.
    if (
      pds &&
      !(await supportsSpaces(pds, { timeoutMs: 3000, fetch: inst.fetch }).catch(() => true))
    ) {
      list.push({
        code: "no-spaces",
        message: "Your account's server doesn't have Spaces yet, which private datasets need.",
      });
    }
  }
  const { uri } = await getProfile(inst, owner);
  if (!uri?.endsWith(`/${instanceRkey(settings.publicUrl)}`)) {
    list.push({
      code: "no-instance-record",
      message:
        "Your account doesn't point to this instance yet, so nobody can find it from your handle. Save the instance's settings to fix that.",
    });
  }
  const stale = await staleLocations(inst, owner);
  if (stale.length > 0) {
    list.push({
      code: "stale-locations",
      message: `${stale.length} of your datasets point to an old address. Save the instance's settings to update them.`,
    });
  }
  return list;
}

/** Check the bucket, and that the gate refuses a stranger. */
export async function runSelfTest(inst: Instance, owner: string): Promise<SelfTestResult> {
  requireUploads(inst, owner);
  const checks: SelfTestResult["checks"] = [];
  const store = await inst.storage.forOwner(owner);
  const rows = await listDatasets(inst.db, owner);
  if (store) {
    let existingKey: string | undefined;
    if (store.connection.readOnly) {
      for (const { slug } of rows) {
        const [latest] = await listVersions(inst.db, owner, slug);
        if (latest) existingKey ??= manifestKey(latest.manifest_sha256);
      }
      const lister = await inst.storage.listerForOwner(owner);
      existingKey ??= (await lister?.list("", undefined, 10).catch(() => null))?.objects.find(
        ({ size }) => size > 1,
      )?.key;
    }
    checks.push(...(await selfTest(store, { existingKey })));
    checks.push(await checkBrowserUploads(inst, owner));
  }
  checks.push(
    await checkGate(inst, owner, rows.find((r) => r.private && r.state === "published")?.slug),
  );
  checks.push(await checkAddress(inst));
  return { ok: checks.every(({ status }) => status !== "fail"), checks };
}

type Check = SelfTestResult["checks"][0];

/** Ask our own gate for a private dataset, or one that isn't there, with no permission. */
async function checkGate(inst: Instance, owner: string, dataset = "self-test"): Promise<Check> {
  const name = "gate-refuses-strangers";
  const res = await inst.gate.request("/igloo/v1/links", {
    method: "POST",
    body: JSON.stringify({ owner, dataset, files: "*" }),
  });
  const refused = res.status === 404 && (await res.text()) === JSON.stringify(GATE_NOT_FOUND);
  return refused
    ? { name, status: "pass" }
    : { name, status: "fail", detail: `the gate answered ${res.status} without permission` };
}

/** Whether IGLOO_PUBLIC_URL really leads here. */
async function checkAddress(inst: Instance): Promise<Check> {
  const name = "public-address";
  const expected = await (await inst.gate.request("/igloo/v1/info")).text();
  const found = await fetch(`${inst.settings.publicUrl}/igloo/v1/info`, {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  }).then(
    (res) => res.text(),
    () => null,
  );
  return found === expected
    ? { name, status: "pass" }
    : {
        name,
        status: "fail",
        detail: `${inst.settings.publicUrl} ${found === null ? "didn't answer" : "isn't this instance"}`,
      };
}

/**
 * Whether the bucket lets the console's pages upload to it. Tools don't need
 * this, so without it only uploading from a browser fails.
 */
async function checkBrowserUploads(inst: Instance, owner: string): Promise<Check> {
  const name = "browser-uploads";
  const store = await inst.storage.forOwner(owner);
  if (!store || store.connection.readOnly) {
    return { name, status: "skip", detail: "this connection is read-only" };
  }
  const allowed = async (): Promise<boolean> => {
    try {
      const { url } = await store.signPut("igloo/v1/self-test/cors", { expiresIn: 60, size: 1 });
      const res = await fetch(url, {
        method: "OPTIONS",
        headers: {
          origin: inst.settings.publicUrl,
          "access-control-request-method": "PUT",
          "access-control-request-headers": "x-amz-checksum-sha256",
        },
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel();
      const origin = res.headers.get("access-control-allow-origin");
      return res.ok && (origin === "*" || origin === inst.settings.publicUrl);
    } catch {
      return false;
    }
  };
  if (await allowed()) return { name, status: "pass" };
  // A bucket with no rule of its own gets ours, so that the owner needn't know what CORS is.
  if (await store.allowBrowser(inst.settings.publicUrl)) {
    for (const wait of [0, 1000, 3000]) {
      await sleep(wait);
      if (await allowed()) return { name, status: "pass" };
    }
  }
  return {
    name,
    status: "fail",
    detail: `add a CORS rule to the bucket that allows PUT and GET from ${inst.settings.publicUrl}, with any header, and exposes ETag`,
  };
}
