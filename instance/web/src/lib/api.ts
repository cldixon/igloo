/** The console API: instance/docs/console-api.md. */
import { invalidate } from "$app/navigation";
import type {
  Account,
  BucketObject,
  Column,
  Dataset,
  DatasetDetail,
  DatasetMeta,
  DraftFile,
  GateLogEntry,
  InstanceDetail,
  InstanceProfile,
  Member,
  Published,
  PublicDataset,
  RebuildResult,
  SelfTestResult,
  Status,
  Terms,
  Token,
  TokenAction,
  UpdateCheck,
  UploadInstruction,
  Version,
} from "@igloo/shared";
import type { ManifestFile } from "@igloo/lexicon";
import { ApiError } from "./errors.ts";

export { ApiError, explain } from "./errors.ts";

export async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  fetcher: typeof fetch = fetch,
): Promise<T> {
  const res = await fetcher(path, {
    method,
    ...(body !== undefined && {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    // The session ended: ask who is signed in again, which shows the sign-in form.
    if (res.status === 401) void invalidate("igloo:session");
    throw new ApiError(
      res.status,
      {
        // A proxy in front of the instance can say this too, in its own words.
        error: res.status === 429 ? "RateLimited" : "Failed",
        message: `The server answered ${res.status}`,
        ...data,
      },
      Number(res.headers.get("retry-after")) || undefined,
    );
  }
  return data as T;
}

const get = <T>(path: string) => request<T>("GET", path);
const post = <T>(path: string, body: unknown = {}) => request<T>("POST", path, body);
const enc = encodeURIComponent;
const at = (slug: string, rest = "") => `/api/datasets/${enc(slug)}${rest}`;

// --- For anyone ---

export const getStatus = (fetcher?: typeof fetch) =>
  request<Status>("GET", "/api/status", undefined, fetcher);
export const login = (handle: string, setupCode?: string) =>
  post<{ url: string }>("/api/auth/login", { handle, setupCode });
export const logout = (everywhere = false) =>
  post(`/api/auth/logout${everywhere ? "?everywhere=1" : ""}`);
export const listPublicDatasets = () => get<{ datasets: PublicDataset[] }>("/api/public/datasets");

export const getTerms = () => get<Terms>("/api/terms");

// --- The instance ---

export const getInstance = () => get<InstanceDetail>("/api/instance");
export const saveProfile = (profile: { name?: string; description?: string }) =>
  request<{ profile: InstanceProfile }>("PUT", "/api/instance", profile);
export const selfTest = () => post<SelfTestResult>("/api/instance/self-test");
export const checkUpdate = () => get<UpdateCheck>("/api/instance/update");
export const rebuild = () => post<RebuildResult>("/api/instance/rebuild");
/** `version` is the one that was on the screen. */
export const acceptTerms = (version: string) =>
  post<{ acceptedAt: string; version: string }>("/api/account/terms", { accept: true, version });
export const gateLog = (query: { dataset?: string; cursor?: string }) => {
  const params = new URLSearchParams(Object.entries(query).filter(([, v]) => v));
  return get<{ entries: GateLogEntry[]; cursor?: string }>(`/api/gate-log?${params}`);
};

// --- Datasets ---

export type MetaChange = { [K in keyof DatasetMeta]?: DatasetMeta[K] | null };

export const listDatasets = () => get<{ datasets: Dataset[] }>("/api/datasets");
export const createDataset = (request: { slug: string; private: boolean; title?: string }) =>
  post<DatasetDetail>("/api/datasets", request);
export const getDataset = (slug: string) => get<DatasetDetail>(at(slug));
export const changeDataset = (slug: string, change: MetaChange & { private?: boolean }) =>
  request<DatasetDetail>("PATCH", at(slug), change);
export const changeLocations = (
  slug: string,
  change: { add?: { type: "https" | "gate"; url: string }[]; remove?: string[] },
) => post<DatasetDetail>(at(slug, "/locations"), change);
export const deleteDataset = (slug: string) => request("DELETE", at(slug));
export const getVersion = (slug: string, version: number) =>
  get<{ version: Version; files: ManifestFile[] }>(at(slug, `/versions/${version}`));
export const publish = (slug: string, body: { private?: boolean; note?: string }) =>
  post<Published>(at(slug, "/publish"), body);
export const unpublish = (slug: string) => post<DatasetDetail>(at(slug, "/unpublish"));
export const aiDraft = (slug: string) =>
  post<{ draft: { description: string; tags: string[]; readme: string } }>(at(slug, "/ai-draft"));

// --- The next version ---

export const startDraft = (slug: string, from: "latest" | "empty") =>
  post<DatasetDetail>(at(slug, "/draft"), { from });
export const discardDraft = (slug: string) => request<DatasetDetail>("DELETE", at(slug, "/draft"));
export const requestUploads = (
  slug: string,
  files: { path: string; size: number; sha256?: string }[],
) => post<{ uploads: UploadInstruction[] }>(at(slug, "/draft/uploads"), { files });
export const completeUpload = (slug: string, id: string, parts?: { n: number; etag: string }[]) =>
  post<{ file: DraftFile }>(at(slug, `/draft/uploads/${enc(id)}/complete`), { parts });
export const listBucket = (prefix: string, cursor?: string) =>
  get<{ objects: BucketObject[]; cursor?: string }>(
    `/api/bucket?${new URLSearchParams({ prefix, ...(cursor && { cursor }) })}`,
  );
export const registerFiles = (slug: string, from: { prefix: string } | { keys: string[] }) =>
  post<{ files: DraftFile[] }>(at(slug, "/draft/register"), from);
export const editFile = (
  slug: string,
  id: string,
  change: { path?: string; profile?: { format?: string; rows?: number; schema?: Column[] } },
) => request<{ file: DraftFile }>("PATCH", at(slug, `/draft/files/${enc(id)}`), change);
export const removeFile = (slug: string, id: string) =>
  request("DELETE", at(slug, `/draft/files/${enc(id)}`));
export const fileLink = (slug: string, id: string) =>
  get<{ url: string; expiresAt: string }>(at(slug, `/draft/files/${enc(id)}/link`));

// --- Members, tokens, accounts ---

export type Members = { members: Member[]; limits: { linkSeconds: number; recordSeconds: number } };
export const getMembers = (slug: string) => get<Members>(at(slug, "/members"));
export const changeMembers = (slug: string, change: { add?: string[]; remove?: string[] }) =>
  post<Members>(at(slug, "/members"), change);

export const listTokens = () => get<{ tokens: Token[] }>("/api/tokens");
export const createToken = (token: {
  name: string;
  datasets: string[];
  actions: TokenAction[];
  expiresAt?: string;
}) => post<{ secret: string; token: Token }>("/api/tokens", token);
export const revokeToken = (id: string) => request("DELETE", `/api/tokens/${enc(id)}`);

export const listAccounts = () => get<{ accounts: Account[] }>("/api/admin/accounts");
export const hideAccount = (did: string, hidden: boolean) =>
  request<{ account: Account }>("PATCH", `/api/admin/accounts/${enc(did)}`, { hidden });
export const deleteAccountFiles = (did: string) =>
  request<{ deleted: number; account: Account }>("DELETE", `/api/admin/accounts/${enc(did)}/files`);
