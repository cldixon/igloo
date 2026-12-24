/** The server's API, /api/v1 (docs/spec.md, section 4), as functions. */
import { invalidate } from "$app/navigation";
import type {
  ApiErrorBody,
  AuthState,
  Bucket,
  BucketObjects,
  CheckResult,
  ConnectionInput,
  CreateBucket,
  CreateDataset,
  CreatedShare,
  CreatedToken,
  Dataset,
  DatasetDetail,
  DevicePending,
  FileList,
  InstanceInfo,
  Preview,
  Scope,
  Share,
  Suggestions,
  Token,
  UpdateDataset,
  UploadsResponse,
  UploadTarget,
} from "@igloo/api";
import { ApiError } from "./errors.ts";

type Fetch = typeof fetch;

async function request<T>(method: string, path: string, body?: unknown, fetcher: Fetch = fetch) {
  const res = await fetcher(`/api/v1${path}`, {
    method,
    ...(body !== undefined && {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const error: ApiErrorBody = data?.message
      ? data
      : { error: "Failed", message: `The server answered ${res.status}.` };
    // The session ended. Asking again who is signed in leads to the sign-in page.
    if (error.error === "SignInNeeded") void invalidate("igloo:session");
    throw new ApiError(res.status, error);
  }
  return data as T;
}
const get = <T>(path: string, fetcher?: Fetch) => request<T>("GET", path, undefined, fetcher);
const post = <T>(path: string, body: unknown = {}) => request<T>("POST", path, body);
const patch = (path: string, body: unknown) => request<unknown>("PATCH", path, body);
const del = (path: string) => request<unknown>("DELETE", path);

const enc = encodeURIComponent;
const query = (values: Record<string, string | number | undefined>) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.size ? `?${params}` : "";
};

// --- The instance and signing in ---

export const getInstance = (fetcher?: Fetch) => get<InstanceInfo>("", fetcher);
export const saveInstance = (change: { name?: string; description?: string | null }) =>
  patch("", change);
export const getAuth = (fetcher?: Fetch) => get<AuthState>("/auth", fetcher);
export const setUp = (code: string, password: string) => post("/auth/setup", { code, password });
export const login = (password: string) => post("/auth/login", { password });
export const logout = () => post("/auth/logout");
export const changePassword = (current: string, password: string) =>
  post("/auth/password", { current, password });
export const getDevice = (code: string) => get<DevicePending>(`/auth/device${query({ code })}`);
export const answerDevice = (code: string, allow: boolean, scope?: Scope) =>
  post("/auth/device/answer", { code, allow, scope });

// --- Reading a dataset, by its name or through a share link ---

/** Where a dataset's API answers and where its pages and files are. */
export type Place = { api: string; path: string };
export const datasetPlace = (slug: string): Place => ({
  api: `/datasets/${enc(slug)}`,
  path: `/${enc(slug)}`,
});
export const sharePlace = (share: string): Place => ({
  api: `/shares/${enc(share)}`,
  path: `/s/${enc(share)}`,
});

export const getDetail = (at: Place, fetcher?: Fetch) => get<DatasetDetail>(at.api, fetcher);
export const listFiles = (
  at: Place,
  options: { folder?: string; cursor?: string; limit?: number } = {},
) => get<FileList>(`${at.api}/files${query(options)}`);
export const getPreview = (at: Place, path: string, rows = 20) =>
  get<Preview>(`${at.api}/preview${query({ path, rows })}`);

// --- Datasets ---

export const listDatasets = () => get<{ datasets: Dataset[] }>("/datasets");
export const createDataset = (dataset: CreateDataset) => post("/datasets", dataset);
export const updateDataset = (slug: string, change: UpdateDataset) =>
  patch(`/datasets/${enc(slug)}`, change);
export const forgetDataset = (slug: string) => del(`/datasets/${enc(slug)}`);
export const refreshDataset = (slug: string) => post(`/datasets/${enc(slug)}/refresh`);
export const requestUploads = (
  slug: string,
  files: { path: string; size: number }[],
  overwrite: boolean,
) => post<UploadsResponse>(`/datasets/${enc(slug)}/uploads`, { files, overwrite });
export const completeUpload = (
  slug: string,
  target: UploadTarget,
  parts: { n: number; etag: string }[],
) =>
  post(`/datasets/${enc(slug)}/uploads/complete`, {
    path: target.path,
    id: target.multipart!.id,
    parts,
  });

export const listShares = (slug: string) =>
  get<{ shares: Share[] }>(`/datasets/${enc(slug)}/shares`);
export const createShare = (slug: string, share: { name?: string; path?: string; days: number }) =>
  post<CreatedShare>(`/datasets/${enc(slug)}/shares`, share);
export const revokeShare = (id: string) => del(`/shares/${enc(id)}`);

// --- Buckets ---

export const listBuckets = () => get<{ buckets: Bucket[] }>("/buckets");
export const checkConnection = (connection: ConnectionInput) =>
  post<CheckResult>("/buckets/check", connection);
export const createBucket = (bucket: CreateBucket) => post("/buckets", bucket);
export const updateBucket = (
  name: string,
  change: Partial<
    Pick<Bucket, "name" | "access" | "delivery"> & { accessKeyId: string; secretAccessKey: string }
  >,
) => patch(`/buckets/${enc(name)}`, change);
export const checkBucket = (name: string) => post<CheckResult>(`/buckets/${enc(name)}/check`);
export const forgetBucket = (name: string, datasets: boolean) =>
  del(`/buckets/${enc(name)}${datasets ? "?datasets=forget" : ""}`);
export const browseBucket = (name: string, options: { folder?: string; cursor?: string }) =>
  get<BucketObjects>(`/buckets/${enc(name)}/objects${query(options)}`);
export const suggestFolders = (name: string) =>
  get<Suggestions>(`/buckets/${enc(name)}/suggestions`);

// --- Tokens ---

export const listTokens = () => get<{ tokens: Token[] }>("/tokens");
export const createToken = (token: {
  name: string;
  scope: Scope;
  datasets: string[];
  expiresAt?: string;
}) => post<CreatedToken>("/tokens", token);
export const revokeToken = (id: string) => del(`/tokens/${enc(id)}`);
